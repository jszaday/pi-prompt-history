/**
 * The opt-in search archive: an SQLite FTS5 trigram index of every prompt in
 * pi's session files, so Ctrl+R can reach prompts older than the newest
 * MAX_HISTORY. Off unless PI_PROMPT_HISTORY_ARCHIVE is set; then it is the one
 * place this extension writes prompt text to disk (design-search-index.md,
 * decision D3). It is derived data: deleting it loses nothing, the next load
 * rebuilds it from the session files.
 *
 * Each session file has a record modelled on the offset cache's entry (inode,
 * size, mtime, offset past the last archived line, salted head hash), written
 * in the same transaction as that file's rows, so an aborted fill resumes
 * mid-file with no duplicate and no gap. node:sqlite is synchronous, so writes
 * run in short slices with a yield between them. No pi imports.
 */

import { existsSync, statSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { archiveFiles, causeOf, createPrivate, fileList, importSqliteQuietly, isBusy, isCorrupt, isGone, prepareSchema, recoverCorrupt, type Sqlite } from "./archive-sqlite.ts";
import { type FileRecord, type Gap, readGap, sameRecord } from "./archive-gap.ts";
import { dedupeKey } from "./history-store.ts";
import type { PromptExtractor } from "./session-loader.ts";
import { userMessageSpans } from "./session-prompts.ts";

/** Environment variable that turns the archive on when set to 1, true, on or yes. */
export const ARCHIVE_ENV = "PI_PROMPT_HISTORY_ARCHIVE";
export { ARCHIVE_SCHEMA_VERSION, archiveFiles } from "./archive-sqlite.ts";
export const ARCHIVE_FILE_NAME = "prompt-history.archive.sqlite";
/** Shortest query, in characters after trimming, the archive answers: a trigram index cannot match fewer than three. */
export const ARCHIVE_MIN_QUERY = 3;
/** Most archive results listed after the capped ones per keystroke; more than a screen, few enough to stay fast. */
export const ARCHIVE_RESULT_LIMIT = 200;

/** Rows fetched per search page (keyset paging on time, then row id). */
const PAGE_ROWS = 100;
/** Most pages one search reads, so a prompt repeated hundreds of times cannot make one keystroke loop long. */
const PAGE_CAP = 20;
/** A write slice commits once it has run this long: half a 60 Hz frame, so input and rendering keep up. */
const SLICE_BUDGET_MS = 8;
/** ...or once it has inserted this many prompts, so one huge file is spread over many slices. */
const SLICE_MAX_ROWS = 500;
/** ...or this many bytes of prompt lines. */
const SLICE_MAX_BYTES = 1 << 20;

export interface ArchiveHit {
  text: string;
  timestamp: number;
}

export interface OpenOptions {
  /** Called once per kind of problem per archive, naming the cause and the action. */
  onProblem?: (message: string) => void;
  /** Replaces the node:sqlite import (tests). */
  importSqlite?: () => Promise<Sqlite>;
}

export interface FillOptions {
  /** Stops the fill between slices. */
  signal?: AbortSignal;
  /** False when the walk could not read some directory: nothing is pruned then. */
  walkComplete?: boolean;
  /** Observes each committed slice with the prompts it inserted (tests and measurements). */
  onSlice?: (rows: number) => void;
}

/** Whether the archive is enabled: off unless the environment variable says yes. */
export function archiveEnabled(env: Record<string, string | undefined>): boolean {
  const value = env[ARCHIVE_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

/** Beside the offset cache, outside the sessions tree the loader walks. */
export function defaultArchivePath(sessionsRoot: string): string {
  return join(dirname(sessionsRoot), ARCHIVE_FILE_NAME);
}

/** The notice for an archive left on disk while the setting is off, or undefined when there is none. */
export function archiveOffNotice(path: string): string | undefined {
  if (!archiveFiles(path).some((f) => existsSync(f))) return undefined;
  return "prompt-history: " + ARCHIVE_ENV + " is off, so the search archive " + fileList(path) + " is no longer used or updated, but it still holds the text of your older prompts, including those of sessions deleted since. Delete those three files to remove it, or set " + ARCHIVE_ENV + "=1 to keep it current.";
}

/**
 * Opens (creating, owner-only) the archive at path, or returns undefined with one notice when
 * node:sqlite is missing or the file cannot be opened. A corrupt file is deleted with its -wal and
 * -shm files and recreated empty, since it is rebuilt from the session files. Never rejects.
 */
export async function openArchive(path: string, options: OpenOptions = {}): Promise<PromptArchive | undefined> {
  const say = (message: string) => {
    try {
      options.onProblem?.(message);
    } catch {
      // A broken notice must not break the load.
    }
  };
  let sqlite: Sqlite;
  try {
    sqlite = await (options.importSqlite ?? importSqliteQuietly)();
  } catch (error) {
    say("prompt-history: the search archive is unavailable because node:sqlite could not be loaded (" + causeOf(error) + "). Search covers the newest prompts only. Run pi on Node.js 22.19 or newer built with SQLite, or unset " + ARCHIVE_ENV + ".");
    return undefined;
  }
  const attempt = (): DatabaseSync | "busy" => {
    createPrivate(path);
    const db = new sqlite.DatabaseSync(path);
    try {
      if (!prepareSchema(db)) {
        db.close();
        return "busy";
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    let db: DatabaseSync | "busy";
    try {
      db = attempt();
    } catch (error) {
      if (!isCorrupt(error)) throw error;
      recoverCorrupt(path, error, say);
      db = attempt();
    }
    if (db === "busy") {
      say("prompt-history: the search archive " + fileList(path) + " is being set up by another process, so this session searches the newest prompts only. The next session uses it.");
      return undefined;
    }
    return new PromptArchive(db, path, say);
  } catch (error) {
    say("prompt-history: cannot open the search archive at " + path + " (" + causeOf(error) + "). Search covers the newest prompts only. Make that directory writable, or unset " + ARCHIVE_ENV + ".");
    return undefined;
  }
}

export class PromptArchive {
  private db: DatabaseSync | undefined;
  private readonly path: string;
  private readonly say: (message: string) => void;
  private readonly ino: number;
  private pending: Promise<void> = Promise.resolve();
  private readonly reported = new Set<string>();
  private readonly statements = new Map<string, StatementSync>();

  constructor(db: DatabaseSync, path: string, say: (message: string) => void) {
    this.db = db;
    this.path = path;
    this.say = say;
    this.ino = statSync(path).ino;
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db!.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  private once(kind: string, message: string): void {
    if (this.reported.has(kind)) return;
    this.reported.add(kind);
    this.say(message);
  }

  /** Archived prompt lines (tests and measurements). */
  count(): number {
    if (!this.db) return 0;
    return Number((this.sql("SELECT count(*) AS n FROM rows").get() as { n: number }).n);
  }

  /** Ends the archive's use; a running fill stops at its next slice. Idempotent. */
  close(): void {
    const db = this.db;
    this.db = undefined;
    this.statements.clear();
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }

  /** Resolves when every fill started so far has ended. */
  settled(): Promise<void> {
    return this.pending;
  }

  /** Handles an error from a statement: a corrupt archive is deleted, anything else is reported once. */
  private fault(error: unknown, during: string): void {
    if (isCorrupt(error)) {
      this.close();
      try {
        recoverCorrupt(this.path, error, this.say, this.ino);
      } catch {
        // Could not delete it; the next open finds it corrupt again and retries.
      }
      return;
    }
    this.once(during, "prompt-history: the search archive at " + this.path + " failed while " + during + " (" + causeOf(error) + "). Search still covers the newest prompts; the next session retries the archive.");
  }

  /**
   * Prompts containing `query` (case-insensitive, at least ARCHIVE_MIN_QUERY characters), newest
   * first, each text once (by the store's dedupe key), skipping those `isKnown` says are listed
   * already. Empty when the archive is closed or busy: that keystroke shows capped results only.
   * `notAfter` skips rows newer than that time: a fully loaded store holds every prompt newer than
   * its oldest entry, so paging starts there instead of reading through rows it would skip.
   */
  search(query: string, limit: number, isKnown: (text: string) => boolean, notAfter?: number): ArchiveHit[] {
    const q = query.trim();
    if (!this.db || [...q].length < ARCHIVE_MIN_QUERY || limit <= 0) return [];
    const match = '"' + q.replaceAll('"', '""') + '"';
    const out: ArchiveHit[] = [];
    const seen = new Set<string>();
    try {
      let cursor: { ts: number; id: number } | undefined = notAfter === undefined ? undefined : { ts: notAfter, id: Number.MAX_SAFE_INTEGER };
      for (let page = 0; page < PAGE_CAP && out.length < limit; page++) {
        const rows = (
          cursor
            ? this.sql(
                "SELECT r.id AS id, r.ts AS ts, p.text AS text FROM prompts p JOIN rows r ON r.id = p.rowid WHERE prompts MATCH ? AND (r.ts < ? OR (r.ts = ? AND r.id < ?)) ORDER BY r.ts DESC, r.id DESC LIMIT ?",
              ).all(match, cursor.ts, cursor.ts, cursor.id, PAGE_ROWS)
            : this.sql("SELECT r.id AS id, r.ts AS ts, p.text AS text FROM prompts p JOIN rows r ON r.id = p.rowid WHERE prompts MATCH ? ORDER BY r.ts DESC, r.id DESC LIMIT ?").all(
                match,
                PAGE_ROWS,
              )
        ) as unknown as { id: number; ts: number; text: string }[];
        for (const row of rows) {
          const key = dedupeKey(row.text);
          if (seen.has(key)) continue;
          seen.add(key);
          if (isKnown(row.text)) continue;
          out.push({ text: row.text, timestamp: row.ts });
          if (out.length >= limit) break;
        }
        if (rows.length < PAGE_ROWS) break;
        const last = rows[rows.length - 1]!;
        cursor = { ts: last.ts, id: last.id };
      }
    } catch (error) {
      if (!isBusy(error)) this.fault(error, "searching");
      return [];
    }
    return out;
  }

  /**
   * Brings the archive up to date with `files` (the loader's walk of `root`): archives what each
   * file gained since its record, re-archives a replaced file, and prunes records of files that
   * are gone. Never rejects. Fills run one after another.
   */
  fill(root: string, files: string[], extract: PromptExtractor, options: FillOptions = {}): Promise<void> {
    const run = this.pending.then(() => this.runFill(root, files, extract, options)).catch((error) => this.fault(error, "updating"));
    this.pending = run;
    return run;
  }

  private stopped(signal: AbortSignal | undefined): boolean {
    return !this.db || !!signal?.aborted;
  }

  private record(path: string): FileRecord | undefined {
    return this.sql("SELECT * FROM files WHERE path = ?").get(path) as FileRecord | undefined;
  }

  /** Begins a write; false when another process holds the lock (this load's fill is then skipped). */
  private begin(): boolean {
    try {
      this.db!.exec("BEGIN IMMEDIATE");
      return true;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    }
  }

  private inTransaction<T>(work: () => T): T {
    try {
      const result = work();
      this.db!.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db?.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async runFill(root: string, files: string[], extract: PromptExtractor, { signal, walkComplete = true, onSlice }: FillOptions): Promise<void> {
    if (this.stopped(signal)) return;
    const salt = (this.sql("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value;
    const storedRoot = (this.sql("SELECT value FROM meta WHERE key = 'root'").get() as { value: string } | undefined)?.value;
    const records = new Map<string, FileRecord>();
    for (const row of this.sql("SELECT * FROM files").all() as unknown as FileRecord[]) records.set(row.path, row);

    for (const file of files) {
      if (this.stopped(signal)) return;
      let gap: Gap | undefined;
      try {
        gap = await readGap(file, records.get(file), salt);
      } catch (error) {
        // Gone or unreadable now: the loader already counted it; a gone one is pruned below.
        if (!isGone(error)) continue;
      }
      if (!gap) continue;
      const done = await this.archiveGap(gap, records.get(file), extract, signal, onSlice);
      if (done === "busy") return;
      await yieldToEventLoop();
    }
    if (this.stopped(signal)) return;

    const rootExists = await stat(root).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (walkComplete && rootExists && storedRoot === root) {
      const walked = new Set(files);
      let pruned = 0;
      for (const [path, record] of records) {
        if (walked.has(path)) continue;
        const gone = await lstat(path).then(
          () => false,
          (error) => isGone(error),
        );
        if (!gone || this.stopped(signal)) continue;
        if (!this.begin()) return;
        this.inTransaction(() => {
          this.sql("DELETE FROM prompts WHERE rowid IN (SELECT id FROM rows WHERE file = ?)").run(record.id);
          this.sql("DELETE FROM rows WHERE file = ?").run(record.id);
          this.sql("DELETE FROM files WHERE id = ?").run(record.id);
        });
        pruned++;
        await yieldToEventLoop();
      }
      // Moves the pruned pages out of the WAL and empties it, so the deleted text is in no file.
      if (pruned > 0 && this.db) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    if (storedRoot !== root && rootExists && this.db && this.begin()) {
      this.inTransaction(() => this.sql("INSERT INTO meta(key, value) VALUES('root', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(root));
    }
  }

  /**
   * Archives a gap in slices. Each slice is one transaction that first checks the file's record
   * still equals the one this fill read (another pi may have advanced it), then inserts prompts
   * and moves the record's offset past the last line it consumed.
   */
  private async archiveGap(gap: Gap, record: FileRecord | undefined, extract: PromptExtractor, signal: AbortSignal | undefined, onSlice: ((rows: number) => void) | undefined): Promise<"done" | "busy" | "stopped"> {
    const { bytes, base } = gap;
    const spans = userMessageSpans(bytes);
    const complete = bytes.lastIndexOf(0x0a) + 1;
    let expected = record;
    let reset = gap.reset;
    let finished = false;
    while (!finished) {
      if (this.stopped(signal)) return "stopped";
      if (!this.begin()) return "busy";
      const outcome = this.inTransaction((): number | "raced" => {
        const current = this.record(gap.path);
        if (!sameRecord(current, expected)) return "raced";
        let id = current?.id;
        if (reset && id !== undefined) {
          this.sql("DELETE FROM prompts WHERE rowid IN (SELECT id FROM rows WHERE file = ?)").run(id);
          this.sql("DELETE FROM rows WHERE file = ?").run(id);
        }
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
          if (prompt) {
            const row = Number(this.sql("INSERT INTO rows(file, ts) VALUES(?, ?)").run(id, prompt.timestamp).lastInsertRowid);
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
          Date.now(),
          id,
        );
        expected = this.record(gap.path);
        reset = false;
        return rows;
      });
      // Another process advanced this file's record since it was read: it is that process's to finish.
      if (outcome === "raced") return "done";
      onSlice?.(outcome);
      if (!finished) await yieldToEventLoop();
    }
    return "done";
  }
}

