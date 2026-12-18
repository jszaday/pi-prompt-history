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
import { ARCHIVE_ENV, archiveFiles, causeOf, fileList, importSqliteQuietly, isBusy, isCorrupt, recoverCorrupt, SLOTS_PER_SECOND, secondOf, type Sqlite, unavailableNotice } from "./archive-sqlite.ts";
import { dedupeKey } from "./history-store.ts";

export { ARCHIVE_ENV, ARCHIVE_SCHEMA_VERSION, archiveFiles } from "./archive-sqlite.ts";
export const ARCHIVE_FILE_NAME = "prompt-history.archive.sqlite";
/** Shortest query, in characters after trimming, the archive answers: a trigram index cannot match fewer than three. */
export const ARCHIVE_MIN_QUERY = 3;
/** Most archive results listed after the capped ones per keystroke; more than a screen, few enough to stay fast. */
export const ARCHIVE_RESULT_LIMIT = 200;
/** One search step returns what it has after this long (checked between rows), so a keystroke never waits much past a frame; the overlay continues on later ticks. */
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
    // Read-only: every write goes through the worker. The worker has created the -wal and -shm files by now, which a read-only WAL connection needs.
    db = new sqlite.DatabaseSync(path, { readOnly: true });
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
    // An idle worker must never keep the process running. After the listeners: adding a message listener refs the worker again.
    worker.unref();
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
    if (this.pending.size === 0 && this.db !== undefined) this.worker?.unref();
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
    // A fill in progress keeps the process alive until it ends (pi itself exits through close()); an idle worker never does.
    this.worker.ref();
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
   * Starts a search for prompts containing `query` (case-insensitive, at least ARCHIVE_MIN_QUERY
   * characters): newest first by second, prompts of one second latest-archived first, each text once
   * (by the store's dedupe key), skipping those `isKnown` says are listed already, at most `limit`.
   * `notAfter` skips rows of later seconds than that time's: a fully loaded store holds every prompt newer than its
   * oldest entry. The first step runs now with `budgetMs`; while the result has `next`, call it (on a
   * later tick) for the following rows, which come after these in order. With Infinity the first
   * step is the whole search. Empty and done when the archive is closed or busy.
   */
  search(query: string, limit: number, isKnown: (text: string) => boolean, notAfter?: number, budgetMs: number = SEARCH_BUDGET_MS): ArchiveSearchStep {
    const q = query.trim();
    if (!this.db || [...q].length < ARCHIVE_MIN_QUERY || limit <= 0) return { hits: [], next: undefined, cancel: () => {} };
    const run = new ArchiveSearch(this, '"' + q.replaceAll('"', '""') + '"', limit, isKnown, notAfter, false);
    return run.step(budgetMs);
  }

  /**
   * Like search, but pauses at `limit` instead of ending: the step that fills the limit has no `next`
   * and, unless the matches ran out, a `more(count)` that raises the limit by `count` and resumes
   * where it paused (same order, no row twice). A paused search holds its read snapshot until it
   * completes or is cancelled, so its owner must cancel it.
   */
  page(query: string, limit: number, isKnown: (text: string) => boolean, notAfter?: number, budgetMs: number = SEARCH_BUDGET_MS): ArchiveSearchStep {
    const q = query.trim();
    if (!this.db || [...q].length < ARCHIVE_MIN_QUERY || limit <= 0) return { hits: [], next: undefined, cancel: () => {} };
    const run = new ArchiveSearch(this, '"' + q.replaceAll('"', '""') + '"', limit, isKnown, notAfter, true);
    return run.step(budgetMs);
  }

  /** For ArchiveSearch: the read connection, or undefined once closed. */
  reader(): DatabaseSync | undefined {
    return this.db;
  }

  /** For ArchiveSearch: an error from the read connection (busy is the caller's to ignore). */
  failed(error: unknown): void {
    if (!isBusy(error)) this.fault(error);
  }
}

export interface ArchiveSearchStep {
  /** This step's rows, in order after every earlier step's. */
  hits: ArchiveHit[];
  /** The next step, with its own time budget; undefined when the search is complete. */
  next: ((budgetMs?: number) => ArchiveSearchStep) | undefined;
  /** Ends the search early, releasing its read snapshot; safe to call at any time. */
  cancel: () => void;
  /** Only from PromptArchive.page, on the step that reached the limit with matches left: resumes with the limit raised by `count`. */
  more?: (count: number, budgetMs?: number) => ArchiveSearchStep;
}

/**
 * One resumable search. Rowids encode time (SLOTS_PER_SECOND), so FTS5 streams the matches newest
 * first from its index: each step reads matches until the step's budget runs out (checked between
 * rows, always at least one row) and lists those not known or seen. Nothing older than the last
 * listed match is read. The statement stays open between steps, and with it its read snapshot, so
 * every row a search reads (id, text and time) comes from one state of the archive even while the
 * worker writes. The first FTS5 step (the index lookup before the first match) is not divisible
 * and is not bounded by the budget.
 */
class ArchiveSearch {
  private readonly archive: PromptArchive;
  private limit: number;
  /** Pauses at the limit (PromptArchive.page) instead of ending there. */
  private readonly pausable: boolean;
  private readonly isKnown: (text: string) => boolean;
  private matches: Iterator<{ id: number; text: string }> | undefined;
  private readonly timeOf: StatementSync | undefined;
  private readonly seen = new Set<string>();
  private found = 0;
  private finished = false;

  constructor(archive: PromptArchive, match: string, limit: number, isKnown: (text: string) => boolean, notAfter: number | undefined, pausable: boolean) {
    this.archive = archive;
    this.limit = limit;
    this.pausable = pausable;
    this.isKnown = isKnown;
    const db = archive.reader();
    try {
      if (!db) throw new Error("closed");
      // Its own statements, since a step's iterator stays open across ticks.
      const statement = db.prepare("SELECT rowid AS id, text FROM prompts WHERE prompts MATCH ? AND rowid <= ? ORDER BY rowid DESC");
      this.timeOf = db.prepare("SELECT ts FROM rows WHERE id = ?");
      this.matches = statement.iterate(match, cutoffFor(db, notAfter))[Symbol.iterator]() as Iterator<{ id: number; text: string }>;
    } catch (error) {
      if (db) archive.failed(error);
      this.finished = true;
    }
  }

  cancel(): void {
    this.finished = true;
    try {
      this.matches?.return?.();
    } catch {
      // The archive closed first and finalized the statement: there is no snapshot left to release.
    }
    this.matches = undefined;
  }

  step(budgetMs: number): ArchiveSearchStep {
    const hits: ArchiveHit[] = [];
    const started = performance.now();
    let progressed = false;
    const spent = () => progressed && performance.now() - started >= budgetMs;
    // Closed since the last step: its statements are finalized, so the search ends empty.
    if (!this.archive.reader()) this.cancel();
    try {
      while (!this.finished && this.matches && this.timeOf && this.found < this.limit && !spent()) {
        const next = this.matches.next();
        progressed = true;
        if (next.done) {
          this.matches = undefined;
          break;
        }
        const row = next.value;
        const key = dedupeKey(row.text);
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        if (this.isKnown(row.text)) continue;
        // Read in the iterator's snapshot, so the row is still there.
        const time = this.timeOf.get(row.id) as { ts: number } | undefined;
        hits.push({ text: row.text, timestamp: time?.ts ?? 0 });
        this.found++;
      }
      if (!this.matches || (this.found >= this.limit && !this.pausable)) this.cancel();
    } catch (error) {
      this.cancel();
      this.archive.failed(error);
    }
    const cancel = () => this.cancel();
    if (!this.finished && this.found >= this.limit) {
      return {
        hits,
        next: undefined,
        cancel,
        more: (count, budget = SEARCH_BUDGET_MS) => {
          this.limit += Math.max(0, count);
          return this.step(budget);
        },
      };
    }
    return { hits, next: this.finished ? undefined : (budget = SEARCH_BUDGET_MS) => this.step(budget), cancel };
  }
}

/**
 * The highest rowid a search with `notAfter` reads: the last slot of notAfter's second, or further
 * when that second (and the next, and so on) filled up and spilled rows into later seconds' slots.
 * Rows of that second newer than notAfter are read too and dropped as known, since the store holds them.
 */
function cutoffFor(db: DatabaseSync, notAfter: number | undefined): number {
  if (notAfter === undefined) return Number.MAX_SAFE_INTEGER;
  const second = secondOf(notAfter);
  const end = (second + 1) * 1000;
  let cutoff = (second + 1) * SLOTS_PER_SECOND - 1;
  const taken = db.prepare("SELECT 1 FROM rows WHERE id = ?");
  const spilled = db.prepare("SELECT max(id) AS m FROM rows WHERE id BETWEEN ? AND ? AND ts < ?");
  for (let next = second + 1; taken.get(next * SLOTS_PER_SECOND - 1); next++) {
    const top = (spilled.get(next * SLOTS_PER_SECOND, (next + 1) * SLOTS_PER_SECOND - 1, end) as { m: number | null }).m;
    if (top === null) break;
    cutoff = top;
  }
  return cutoff;
}
