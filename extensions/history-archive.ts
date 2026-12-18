/**
 * The opt-in search archive: an SQLite FTS5 trigram index of every prompt in
 * pi's session files, so Ctrl+R can reach prompts older than the newest
 * MAX_HISTORY. Off unless PI_PROMPT_HISTORY_ARCHIVE is set; then it is the one
 * place this extension writes prompt text to disk (design-search-index.md,
 * decision D3). It is derived data: deleting it loses nothing, the next load
 * rebuilds it from the session files.
 *
 * The main thread holds only a read connection, for search. Every write (fill,
 * prune, checkpoint) runs in a worker thread with its own connection
 * (archive-worker.ts, archive-writer.ts); WAL mode lets the two run at once.
 * No pi imports.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ToMain, ToWorker } from "./archive-protocol.ts";
import { ARCHIVE_ENV, archiveFiles, causeOf, fileList, importSqliteQuietly, isBusy, isCorrupt, recoverCorrupt, type Sqlite, unavailableNotice } from "./archive-sqlite.ts";
import { rowidBase, SLOTS_PER_MS } from "./archive-writer.ts";
import { dedupeKey } from "./history-store.ts";

export { ARCHIVE_ENV, ARCHIVE_SCHEMA_VERSION, archiveFiles } from "./archive-sqlite.ts";
export const ARCHIVE_FILE_NAME = "prompt-history.archive.sqlite";
/** Shortest query, in characters after trimming, the archive answers: a trigram index cannot match fewer than three. */
export const ARCHIVE_MIN_QUERY = 3;
/** Most archive results listed after the capped ones per keystroke; more than a screen, few enough to stay fast. */
export const ARCHIVE_RESULT_LIMIT = 200;
/** Most matching rows one search reads, so a prompt repeated thousands of times cannot make one keystroke loop long. */
const SEARCH_MAX_ROWS = 2000;
/** One search call returns what it has after this long, so a keystroke never waits much past a frame. */
export const SEARCH_BUDGET_MS = 8;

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
  /** Stops the fill: the worker finishes its current slice and stops there. */
  signal?: AbortSignal;
  /** False when the walk could not read some directory: nothing is pruned then. */
  walkComplete?: boolean;
  /**
   * Observes each committed slice with the prompts it inserted (tests and measurements). While an
   * observer is set, the worker waits for it to return before its next slice, so an observer can act
   * between two slices.
   */
  onSlice?: (rows: number) => void;
  /** Observes each committed slice of a pruned or replaced file's deletion, with the rows it removed; waited for like onSlice. */
  onDelete?: (rows: number) => void;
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
 * Opens (creating, owner-only) the archive at path: starts its worker, which prepares the schema,
 * then opens the read connection. Undefined, after one notice, when node:sqlite is missing or the
 * file cannot be opened. A corrupt file is deleted and recreated empty. Never rejects.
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
    say(unavailableNotice(error));
    return undefined;
  }
  let worker: Worker;
  try {
    // No inherited flags: the parent's (such as --input-type, or a loader) can stop the worker from starting,
    // and the worker needs none, since Node 22.19 strips types by default.
    worker = new Worker(new URL("./archive-worker-entry.mjs", import.meta.url), { workerData: { path }, execArgv: [] });
  } catch (error) {
    say("prompt-history: cannot start the search archive's worker (" + causeOf(error) + "). Search covers the newest prompts only; unset " + ARCHIVE_ENV + " to stop trying.");
    return undefined;
  }
  // The worker must never keep pi running; an unfinished slice is rolled back and redone next time.
  worker.unref();
  const ready = await new Promise<boolean>((resolve) => {
    const onMessage = (message: ToMain) => {
      if (message.type === "problem") say(message.message);
      else if (message.type === "ready" || message.type === "failed") settle(message.type === "ready");
    };
    const onError = (error: unknown) => {
      say("prompt-history: the search archive's worker failed to start (" + causeOf(error) + "). Search covers the newest prompts only; unset " + ARCHIVE_ENV + " to stop trying.");
      settle(false);
    };
    const onExit = () => settle(false);
    const settle = (ok: boolean) => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      resolve(ok);
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
  if (!ready) {
    void worker.terminate();
    return undefined;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 0");
    return new PromptArchive(db, worker, path, say);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    worker.postMessage({ type: "close" } satisfies ToWorker);
    say("prompt-history: cannot read the search archive at " + path + " (" + causeOf(error) + "). Search covers the newest prompts only; delete the archive's files to rebuild it, or unset " + ARCHIVE_ENV + ".");
    return undefined;
  }
}

interface PendingFill {
  resolve: () => void;
  onSlice?: (rows: number) => void;
  onDelete?: (rows: number) => void;
  unlisten: () => void;
}

export class PromptArchive {
  private db: DatabaseSync | undefined;
  private worker: Worker | undefined;
  private readonly path: string;
  private readonly say: (message: string) => void;
  private readonly ino: number;
  private readonly statements = new Map<string, StatementSync>();
  private readonly pending = new Map<number, PendingFill>();
  private nextId = 1;
  private last: Promise<void> = Promise.resolve();
  private readonly exited: Promise<void>;

  constructor(db: DatabaseSync, worker: Worker, path: string, say: (message: string) => void) {
    this.db = db;
    this.worker = worker;
    this.path = path;
    this.say = say;
    this.ino = statSync(path).ino;
    worker.on("message", (message: ToMain) => this.receive(message));
    worker.on("error", (error) => this.say("prompt-history: the search archive's worker failed (" + causeOf(error) + "). Search still covers what the archive holds; the next session retries the update."));
    this.exited = new Promise((resolve) =>
      worker.once("exit", () => {
        this.worker = undefined;
        for (const id of [...this.pending.keys()]) this.finish(id);
        resolve();
      }),
    );
  }

  private receive(message: ToMain): void {
    if (message.type === "problem") {
      this.say(message.message);
    } else if (message.type === "done") {
      this.finish(message.id);
    } else if (message.type === "slice" || message.type === "delete") {
      const fill = this.pending.get(message.id);
      try {
        (message.type === "slice" ? fill?.onSlice : fill?.onDelete)?.(message.rows);
      } finally {
        this.send({ type: "ack" });
      }
    }
  }

  private send(message: ToWorker): void {
    this.worker?.postMessage(message);
  }

  private finish(id: number): void {
    const fill = this.pending.get(id);
    if (!fill) return;
    this.pending.delete(id);
    fill.unlisten();
    fill.resolve();
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db!.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /** Archived prompt lines (tests and measurements). */
  count(): number {
    if (!this.db) return 0;
    return Number((this.sql("SELECT count(*) AS n FROM rows").get() as { n: number }).n);
  }

  /**
   * Ends the archive's use: closes the read connection and asks the worker to stop after its
   * current slice. Resolves when the worker has closed its connection. Idempotent.
   */
  close(): Promise<void> {
    const db = this.db;
    this.db = undefined;
    this.statements.clear();
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    // Whoever awaits the close keeps the process alive until the worker has closed its connection.
    this.worker?.ref();
    this.send({ type: "close" });
    return this.exited;
  }

  /** Resolves when every fill started so far has ended. */
  settled(): Promise<void> {
    return this.last;
  }

  /**
   * Asks the worker to bring the archive up to date with `files` (the loader's walk of `root`):
   * archive what each file gained since its record, re-archive a replaced file, prune records of
   * files that are gone, then checkpoint. Resolves when that fill has ended; never rejects. Fills
   * run one after another.
   */
  fill(root: string, files: string[], options: FillOptions = {}): Promise<void> {
    const { signal, walkComplete = true, onSlice, onDelete } = options;
    if (!this.worker || signal?.aborted) return this.last;
    const id = this.nextId++;
    const stop = () => this.send({ type: "stop", id });
    signal?.addEventListener("abort", stop, { once: true });
    const done = new Promise<void>((resolve) => this.pending.set(id, { resolve, onSlice, onDelete, unlisten: () => signal?.removeEventListener("abort", stop) }));
    this.send({ type: "fill", id, root, files, walkComplete, observe: !!(onSlice || onDelete) });
    this.last = done;
    return done;
  }

  /** Handles an error from the read connection: a corrupt archive is closed and deleted, to be rebuilt next session. */
  private fault(error: unknown): void {
    if (!isCorrupt(error)) return;
    void this.close();
    try {
      recoverCorrupt(this.path, error, this.say, this.ino);
    } catch {
      // Could not delete it; the next open finds it corrupt again and retries.
    }
  }

  /**
   * Prompts containing `query` (case-insensitive, at least ARCHIVE_MIN_QUERY characters), newest
   * first, each text once (by the store's dedupe key), skipping those `isKnown` says are listed
   * already. Bounded by SEARCH_MAX_ROWS rows read and by `budgetMs`, after which it returns what it
   * has. Empty when the archive is closed or busy: that keystroke shows capped results only.
   * `notAfter` skips rows newer than that time: a fully loaded store holds every prompt newer than
   * its oldest entry, so the walk starts there instead of reading through rows it would skip.
   */
  search(query: string, limit: number, isKnown: (text: string) => boolean, notAfter?: number, budgetMs: number = SEARCH_BUDGET_MS): ArchiveHit[] {
    const q = query.trim();
    if (!this.db || [...q].length < ARCHIVE_MIN_QUERY || limit <= 0) return [];
    const match = '"' + q.replaceAll('"', '""') + '"';
    const start = notAfter === undefined ? Number.MAX_SAFE_INTEGER : rowidBase(notAfter) + SLOTS_PER_MS - 1;
    const found: { id: number; text: string }[] = [];
    const seen = new Set<string>();
    const started = performance.now();
    try {
      // The rowid encodes time (archive-writer.ts), so FTS5 streams matches newest first from its index: no join, no sort.
      const rows = this.sql("SELECT rowid AS id, text FROM prompts WHERE prompts MATCH ? AND rowid <= ? ORDER BY rowid DESC").iterate(match, start) as Iterable<{ id: number; text: string }>;
      let read = 0;
      for (const row of rows) {
        if (++read > SEARCH_MAX_ROWS || performance.now() - started >= budgetMs) break;
        const key = dedupeKey(row.text);
        if (seen.has(key)) continue;
        seen.add(key);
        if (isKnown(row.text)) continue;
        found.push(row);
        if (found.length >= limit) break;
      }
      // The exact time is read only for the rows returned.
      return found.map((row) => ({ text: row.text, timestamp: (this.sql("SELECT ts FROM rows WHERE id = ?").get(row.id) as { ts: number } | undefined)?.ts ?? 0 }));
    } catch (error) {
      if (!isBusy(error)) this.fault(error);
      return [];
    }
  }
}
