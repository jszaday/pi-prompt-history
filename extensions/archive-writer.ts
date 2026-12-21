/**
 * The archive's writer (history-archive.ts): brings the database up to date with
 * the session files. It runs in the archive worker (archive-worker.ts), on its
 * own connection, so neither file reads nor SQLite writes stall pi's main
 * thread; it still works in slices, so a stop request and other processes'
 * readers and writers are answered between them.
 *
 * Each session file has a record modelled on the offset cache's entry (inode,
 * size, mtime, offset past the last archived line, salted head hash), written
 * in the same transaction as that file's rows, so an interrupted fill resumes
 * mid-file with no duplicate and no gap. Every write first checks that the
 * record still equals the one this fill read (another pi may have advanced it).
 * No pi imports.
 */

import { lstat, stat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { type FileRecord, type Gap, readGap, sameRecord } from "./archive-gap.ts";
import { isBusy, isGone, MAX_ARCHIVE_TIME_MS, SLOTS_PER_SECOND, secondOf } from "./archive-sqlite.ts";
import type { PromptExtractor } from "./session-loader.ts";
import { extractUserPrompt, userMessageSpans } from "./session-prompts.ts";

/** A write slice commits once it has run this long, so stop requests and other processes get a turn. */
const SLICE_BUDGET_MS = 8;
/** ...or once it has inserted this many prompts, so one huge file is spread over many slices. Deletes are capped at this many rows per slice too. */
const SLICE_MAX_ROWS = 500;
/** ...or this many bytes of prompt lines. */
const SLICE_MAX_BYTES = 1 << 20;
/** Observes a committed slice; the writer waits for a returned promise before going on (lockstep for tests). */
export type Observer = (rows: number) => void | Promise<void>;

export interface WriterFillOptions {
  /** Polled between slices; true stops the fill there. */
  stop: () => boolean;
  /** False when the walk could not read some directory: nothing is pruned then. */
  walkComplete?: boolean;
  onSlice?: Observer;
  onDelete?: Observer;
  /** Called with a file's path for each prompt skipped because its time is past MAX_ARCHIVE_TIME_MS. */
  onBadTime?: (path: string) => void;
}

export class ArchiveWriter {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  /**
   * For a second whose slots were found full, the first later second that had room then. Rows
   * without a time all file under second 0, so without this each would re-check every full second
   * before it (quadratic). Skipping forward is safe: a second that has room again later is merely
   * not reused, and the second chosen is always checked live.
   */
  private readonly spillFrom = new Map<number, number>();
  private onBadTime: ((path: string) => void) | undefined;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  /**
   * Empties the WAL after a delete, so deleted text is in no file. A delete marks the archive dirty in
   * its own transaction, and the mark is cleared only after a checkpoint that completed, so a crash,
   * an abort or a reader that blocked the checkpoint leaves it for a later try (the worker retries on a
   * timer, and every open and fill tries again). Returns false while the mark is still set.
   */
  checkpointIfDirty(): boolean {
    try {
      if (!this.sql("SELECT 1 FROM meta WHERE key = 'dirty'").get()) return true;
      const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
      if (result.busy !== 0 || !this.begin()) return false;
      this.inTransaction(() => this.sql("DELETE FROM meta WHERE key = 'dirty'").run());
      return true;
    } catch (error) {
      if (!isBusy(error)) throw error;
      return false;
    }
  }

  /**
   * The rowid for a prompt at `timestamp`: the slot after the highest one taken in its second. When
   * that second's last slot is taken, the next second's, and so on (spilling forward). Spilled rows
   * list after every earlier row of their second and before every row of the later second that
   * arrives after them, so order holds for prompts archived in time order. The one exception: a
   * later second's rows archived before the spill list below the spilled rows. A rowid freed by a
   * delete can be taken again, but never by a search already running: a search reads each row's id,
   * text and time inside the read snapshot its statement holds until it ends (history-archive.ts).
   */
  private rowidFor(timestamp: number): number {
    const own = secondOf(timestamp);
    for (let second = this.spillFrom.get(own) ?? own; ; second++) {
      const first = second * SLOTS_PER_SECOND;
      const last = first + SLOTS_PER_SECOND - 1;
      const top = (this.sql("SELECT max(id) AS m FROM rows WHERE id BETWEEN ? AND ?").get(first, last) as { m: number | null }).m;
      if (top === null || top < last) {
        if (second !== own) this.spillFrom.set(own, second);
        return top === null ? first : top + 1;
      }
    }
  }

  private markDirty(): void {
    this.sql("INSERT INTO meta(key, value) VALUES('dirty', '1') ON CONFLICT(key) DO NOTHING").run();
  }

  /** Deletes a file's rows in row-capped slices; "done" once none are left. */
  private async deleteFileRows(id: number, stop: () => boolean, onDelete: Observer | undefined): Promise<"done" | "busy" | "stopped"> {
    for (;;) {
      if (stop()) return "stopped";
      if (!this.begin()) return "busy";
      const removed = this.inTransaction(() => {
        this.sql("DELETE FROM prompts WHERE rowid IN (SELECT id FROM rows WHERE file = ? ORDER BY id LIMIT ?)").run(id, SLICE_MAX_ROWS);
        const n = Number(this.sql("DELETE FROM rows WHERE id IN (SELECT id FROM rows WHERE file = ? ORDER BY id LIMIT ?)").run(id, SLICE_MAX_ROWS).changes);
        if (n > 0) this.markDirty();
        return n;
      });
      if (removed > 0) await onDelete?.(removed);
      if (removed < SLICE_MAX_ROWS) return "done";
      await yieldToEventLoop();
    }
  }

  private record(path: string): FileRecord | undefined {
    return this.sql("SELECT * FROM files WHERE path = ?").get(path) as FileRecord | undefined;
  }

  /** Begins a write; false when another process holds the lock (this load's fill is then skipped). */
  private begin(): boolean {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      return true;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    }
  }

  private inTransaction<T>(work: () => T): T {
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async fill(root: string, files: string[], { stop, walkComplete = true, onSlice, onDelete, onBadTime }: WriterFillOptions): Promise<void> {
    const extract = extractUserPrompt;
    this.onBadTime = onBadTime;
    if (stop()) return;
    const salt = (this.sql("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value;
    const storedRoot = (this.sql("SELECT value FROM meta WHERE key = 'root'").get() as { value: string } | undefined)?.value;
    const records = new Map<string, FileRecord>();
    for (const row of this.sql("SELECT * FROM files").all() as unknown as FileRecord[]) records.set(row.path, row);

    for (const file of files) {
      if (stop()) return;
      let gap: Gap | undefined;
      try {
        gap = await readGap(file, records.get(file), salt);
      } catch (error) {
        // Gone or unreadable now: the loader already counted it; a gone one is pruned below.
        if (!isGone(error)) continue;
      }
      if (!gap) continue;
      const done = await this.archiveGap(gap, records.get(file), extract, stop, onSlice, onDelete);
      if (done === "busy") return;
      await yieldToEventLoop();
    }
    if (stop()) return;

    const rootExists = await stat(root).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (walkComplete && rootExists && storedRoot === root) {
      const walked = new Set(files);
      for (const [path, record] of records) {
        if (walked.has(path)) continue;
        const gone = await lstat(path).then(
          () => false,
          (error) => isGone(error),
        );
        if (!gone || stop()) continue;
        // The record goes last, so an interrupted prune is finished by the next fill.
        if ((await this.deleteFileRows(record.id, stop, onDelete)) !== "done" || !this.begin()) return;
        this.inTransaction(() => this.sql("DELETE FROM files WHERE id = ?").run(record.id));
        await yieldToEventLoop();
      }
    }
    if (storedRoot !== root && rootExists && this.begin()) {
      this.inTransaction(() => this.sql("INSERT INTO meta(key, value) VALUES('root', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(root));
    }
  }

  /**
   * Archives a gap in slices. Each slice is one transaction that first checks the file's record
   * still equals the one this fill read (another pi may have advanced it), then inserts prompts
   * and moves the record's offset past the last line it consumed.
   */
  private async archiveGap(gap: Gap, record: FileRecord | undefined, extract: PromptExtractor, stop: () => boolean, onSlice: Observer | undefined,
    onDelete: Observer | undefined,
  ): Promise<"done" | "busy" | "stopped"> {
    const { bytes, base } = gap;
    const spans = userMessageSpans(bytes);
    const complete = bytes.lastIndexOf(0x0a) + 1;
    let expected = record;
    if (gap.reset && record) {
      // Replaced: first blank the record (an inode of 0 never matches, so an interrupted reset is
      // redone by the next fill), then delete the old rows in slices, then archive the file afresh.
      if (!this.begin()) return "busy";
      const blanked = this.inTransaction(() => {
        if (!sameRecord(this.record(gap.path), expected)) return false;
        this.sql("UPDATE files SET ino = 0, size = 0, mtime = 0, offset = 0, head_len = 0, head = '', written_at = ? WHERE id = ?").run(Date.now(), record.id);
        expected = this.record(gap.path);
        return true;
      });
      if (!blanked) return "done";
      const deleted = await this.deleteFileRows(record.id, stop, onDelete);
      if (deleted !== "done") return deleted;
    }
    let finished = false;
    while (!finished) {
      if (stop()) return "stopped";
      if (!this.begin()) return "busy";
      const outcome = this.inTransaction((): number | "raced" => {
        const current = this.record(gap.path);
        if (!sameRecord(current, expected)) return "raced";
        let id = current?.id;
        if (id === undefined) {
          id = Number(this.sql("INSERT INTO files(path, ino, size, mtime, offset, head_len, head, written_at) VALUES(?, 0, 0, 0, 0, 0, '', 0)").run(gap.path).lastInsertRowid);
        }
        const started = performance.now();
        let rows = 0;
        let size = 0;
        let offset = base;
        for (;;) {
          const next = spans.next();
          if (next.done || next.value.end >= bytes.length) {
            // The end, or an unterminated last line that may still grow: archived once it is complete.
            offset = base + complete;
            finished = true;
            break;
          }
          const span = next.value;
          let prompt: { text: string; timestamp: number } | undefined;
          try {
            prompt = extract(JSON.parse(bytes.toString("utf8", span.start, span.end)));
          } catch {
            prompt = undefined;
          }
          if (prompt && !(prompt.timestamp <= MAX_ARCHIVE_TIME_MS)) {
            // Consumed but not archived: the file's record moves past it like any other line.
            this.onBadTime?.(gap.path);
            prompt = undefined;
          }
          if (prompt) {
            const row = this.rowidFor(prompt.timestamp);
            this.sql("INSERT INTO rows(id, file, ts) VALUES(?, ?, ?)").run(row, id, prompt.timestamp);
            this.sql("INSERT INTO prompts(rowid, text) VALUES(?, ?)").run(row, prompt.text);
            rows++;
            size += span.end - span.start;
          }
          offset = base + span.end + 1;
          if (rows >= SLICE_MAX_ROWS || size >= SLICE_MAX_BYTES || performance.now() - started >= SLICE_BUDGET_MS) break;
        }
        this.sql("UPDATE files SET ino = ?, size = ?, mtime = ?, offset = ?, head_len = ?, head = ?, written_at = ? WHERE id = ?").run(
          gap.ino,
          base + bytes.length,
          gap.mtime,
          offset,
          gap.headLen,
          gap.head,
          gap.scannedAt,
          id,
        );
        expected = this.record(gap.path);
        return rows;
      });
      // Another process advanced this file's record since it was read: it is that process's to finish.
      if (outcome === "raced") return "done";
      await onSlice?.(outcome);
      if (!finished) await yieldToEventLoop();
    }
    return "done";
  }
}
