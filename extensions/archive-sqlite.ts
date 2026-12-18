/**
 * The SQLite plumbing behind the search archive (history-archive.ts): loading
 * node:sqlite quietly, the schema, owner-only file creation and recovery from a
 * corrupt file. No pi imports.
 */

import { chmodSync, closeSync, existsSync, openSync, statSync, unlinkSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { newSalt } from "./history-cache.ts";

export type Sqlite = typeof import("node:sqlite");

/** Environment variable that turns the archive on when set to 1, true, on or yes. */
export const ARCHIVE_ENV = "PI_PROMPT_HISTORY_ARCHIVE";

/** Bumped when the schema changes; an archive of any other version is dropped and rebuilt. */
export const ARCHIVE_SCHEMA_VERSION = 5;

/**
 * Rowids encode time: a prompt's rowid is its whole second since the epoch times this, plus a slot,
 * so rowid order is time order to the second and FTS5 lists matches newest first straight from its
 * index, with no sort and no pass over older matches. Slots within a second go in arrival order. 64
 * is far beyond typing speed and keeps the gaps between rowids, and so the index, small (milliseconds
 * times 1024 made it 16-37% larger than dense rowids). A second whose slots are all taken spills into
 * the next second's (archive-writer.ts, rowidFor). Part of the file format: changing it needs a schema bump.
 */
export const SLOTS_PER_SECOND = 64;

/**
 * The latest prompt time the archive files (the largest a JavaScript Date holds, about the year
 * 275760). A later one is a corrupt or mis-scaled timestamp, such as nanoseconds in a milliseconds
 * field; its rowid would leave the range SQLite and exact JavaScript integers share, so the writer
 * skips it.
 */
export const MAX_ARCHIVE_TIME_MS = 8.64e15;

/** The whole second a prompt's rowid is filed under (negative and non-finite times file under 0). */
export const secondOf = (timestamp: number) => (Number.isFinite(timestamp) ? Math.floor(Math.max(0, timestamp) / 1000) : 0);

/** SQLite primary result codes the archive reacts to. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** The database and the two files SQLite keeps beside it in WAL mode. */
export function archiveFiles(path: string): [string, string, string] {
  return [path, path + "-wal", path + "-shm"];
}

export const fileList = (path: string) => {
  const [db, wal, shm] = archiveFiles(path);
  return db + " (with " + wal + " and " + shm + ")";
};

export const causeOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown) => {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code & 0xff : undefined;
};
export const isBusy = (error: unknown) => codeOf(error) === SQLITE_BUSY || codeOf(error) === SQLITE_LOCKED;
export const isCorrupt = (error: unknown) => codeOf(error) === SQLITE_CORRUPT || codeOf(error) === SQLITE_NOTADB;
export const isGone = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Imports node:sqlite, dropping only the one ExperimentalWarning that Node 22 and 24 print
 * when it loads: pi does not silence process warnings, so it would land in the TUI.
 * Node emits it through the public process.emitWarning, which is wrapped for this import only.
 */
export async function importSqliteQuietly(): Promise<Sqlite> {
  const original = process.emitWarning;
  process.emitWarning = function (warning: string | Error, ...rest: unknown[]): void {
    const kind = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: unknown } | undefined)?.type;
    const name = warning instanceof Error ? warning.name : kind;
    const message = warning instanceof Error ? warning.message : String(warning);
    if (name === "ExperimentalWarning" && /\bSQLite\b/.test(message)) return;
    (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = original;
  }
}

/**
 * Creates the file owner-only before SQLite opens it (SQLite gives its -wal and -shm files the
 * same mode), and tightens all three when they already exist with a looser mode.
 */
export function createPrivate(path: string): void {
  closeSync(openSync(path, "a", 0o600));
  for (const f of archiveFiles(path)) if (existsSync(f)) chmodSync(f, 0o600);
}

function removeFiles(path: string): void {
  for (const f of archiveFiles(path)) {
    try {
      unlinkSync(f);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
}

const SCHEMA = [
  "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, offset INTEGER NOT NULL, head_len INTEGER NOT NULL, head TEXT NOT NULL, written_at REAL NOT NULL)",
  // Text only; the side table below holds where each row came from and its time, under the same rowid.
  "CREATE VIRTUAL TABLE prompts USING fts5(text, tokenize='trigram')",
  // id is the prompt's time-encoded rowid (SLOTS_PER_SECOND), also its rowid in prompts.
  "CREATE TABLE rows(id INTEGER PRIMARY KEY, file INTEGER NOT NULL, ts REAL NOT NULL)",
  "CREATE INDEX rows_file ON rows(file)",
  // A deleted row's trigrams are removed from the index too, not left in older segments.
  "INSERT INTO prompts(prompts, rank) VALUES('secure-delete', 1)",
];

/** Prepares the schema; returns false when another process holds the write lock. Throws on anything else. */
export function prepareSchema(db: DatabaseSync): boolean {
  db.exec("PRAGMA busy_timeout = 0");
  // Freed pages are zeroed, so a pruned prompt's text does not linger in free pages.
  db.exec("PRAGMA secure_delete = ON");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  try {
    if ((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode !== "wal") db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    if (version === ARCHIVE_SCHEMA_VERSION) return true;
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (isBusy(error)) return false;
    throw error;
  }
  try {
    for (const table of ["prompts", "rows", "files", "meta"]) db.exec("DROP TABLE IF EXISTS " + table);
    for (const statement of SCHEMA) db.exec(statement);
    db.prepare("INSERT INTO meta(key, value) VALUES('salt', ?)").run(newSalt());
    db.exec("PRAGMA user_version = " + ARCHIVE_SCHEMA_VERSION);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return true;
}

/** Deletes a corrupt archive (only if the path still holds the file found corrupt) and says so. */
export function recoverCorrupt(path: string, error: unknown, say: (message: string) => void, ino?: number): void {
  let current: number | undefined;
  try {
    current = statSync(path).ino;
  } catch (statError) {
    if (!isGone(statError)) throw statError;
  }
  if (current !== undefined && (ino === undefined || current === ino)) removeFiles(path);
  say("prompt-history: the search archive " + fileList(path) + " was corrupt (" + causeOf(error) + "), so those files were deleted. Nothing is lost: it is rebuilt from your session files, and until then search reaches fewer old prompts.");
}


/**
 * Opens the archive for writing (creating it owner-only), preparing the schema. A corrupt file is
 * deleted with its -wal and -shm files and recreated empty, since it is rebuilt from the session
 * files. Undefined, after one notice, when it cannot be opened or another process holds it.
 */
export function openWritable(sqlite: Sqlite, path: string, say: (message: string) => void): DatabaseSync | undefined {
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
    if (db !== "busy") return db;
    say("prompt-history: the search archive " + fileList(path) + " is being set up by another process, so this session searches the newest prompts only. The next session uses it.");
  } catch (error) {
    say("prompt-history: cannot open the search archive at " + path + " (" + causeOf(error) + "). Search covers the newest prompts only. Make that directory writable, or unset " + ARCHIVE_ENV + ".");
  }
  return undefined;
}

/** The notice for a Node.js without node:sqlite. */
export function unavailableNotice(error: unknown): string {
  return "prompt-history: the search archive is unavailable because node:sqlite could not be loaded (" + causeOf(error) + "). Search covers the newest prompts only. Run pi on Node.js 22.19 or newer built with SQLite, or unset " + ARCHIVE_ENV + ".";
}
