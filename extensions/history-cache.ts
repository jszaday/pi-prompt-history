/**
 * The offset-only append cache. For each session file it remembers where the
 * prompt lines are (byte offsets and timestamps) so a warm start can stat the
 * files, re-read only what was appended, and read the newest prompt lines in
 * place. It holds no prompt text: the README promises that deleting a session
 * deletes its prompts, which a text cache would break (design-search-index.md,
 * decision D2). Pure of pi; the only I/O is the cache file itself.
 *
 * An entry is modelled on a git index entry: inode, size, mtime, plus the
 * offset past the last complete line and a hash of the first 4 KiB. The
 * racy-timestamp rule is git's (https://git-scm.com/docs/racy-git).
 */

import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MAX_HISTORY } from "./history-store.ts";

/** Bumped when the on-disk shape changes; a cache of any other version is ignored and rebuilt. */
export const CACHE_VERSION = 3;
export const CACHE_FILE_NAME = "prompt-history.cache";
/** Bytes of a file's head that are hashed to tell a rewritten file from an appended one (git-index style). */
export const HEAD_BYTES = 4096;
/**
 * An entry whose mtime lies within this window of its own scan cannot be trusted by a
 * matching stat: the file may have been modified again inside the same timestamp tick.
 * Two seconds covers the coarsest common granularity (FAT); git uses the same rule.
 */
export const RACY_WINDOW_MS = 2000;
/** A temporary file of the cache older than this is a leftover of a crashed write, not a live writer's, and is swept. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Most prompt lines the saved cache keeps, newest first across all files. A warm start needs the
 * newest MAX_HISTORY unique prompts; twice that leaves room for duplicates (about 4% of prompts on a
 * real corpus). Older lines are dropped from the file, and the load rescans those files if the kept
 * lines turn out not to hold enough unique prompts. File entries themselves (about 250 bytes each) stay,
 * because a file without one would be read in full on every start.
 */
export const LINE_BUDGET = 2 * MAX_HISTORY;

/** One prompt line: byte offset of its first byte, byte offset just past its last (the newline is not included), prompt timestamp. */
export type CachedLine = [start: number, end: number, timestamp: number];

export interface CacheEntry {
  ino: number;
  /** Bytes scanned when the entry was made. */
  size: number;
  mtimeMs: number;
  /** When the file was stat-ed for this scan (before it was read); the racy rule compares the mtime with this, not with the cache write time. */
  scannedAt: number;
  /** Offset past the last newline scanned; everything before it is complete lines. */
  offset: number;
  /** Length of the hashed head: min(size, HEAD_BYTES) at the time of the full scan. */
  headLen: number;
  head: string;
  lines: CachedLine[];
  /** Some older lines of this file were dropped to stay within LINE_BUDGET; set only in a saved cache. */
  pruned?: boolean;
}

export interface CacheData {
  /** Random per cache; mixed into the head hash so the hash cannot be matched against a table of known first prompts. */
  salt: string;
  writtenAt: number;
  files: Map<string, CacheEntry>;
}

export interface FileStat {
  ino: number;
  size: number;
  mtimeMs: number;
}

export function defaultCachePath(sessionsRoot: string): string {
  return join(dirname(sessionsRoot), CACHE_FILE_NAME);
}

export function newSalt(): string {
  return randomBytes(16).toString("base64");
}

export function hashHead(bytes: Uint8Array, salt: string): string {
  return createHash("sha256").update(salt).update(bytes).digest("base64");
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function parseEntry(value: unknown): CacheEntry | undefined {
  const e = value as Partial<CacheEntry> | null;
  if (!e || typeof e !== "object") return undefined;
  const { ino, size, mtimeMs, scannedAt, offset, headLen, head, lines, pruned } = e;
  if (pruned !== undefined && typeof pruned !== "boolean") return undefined;
  if (!isCount(ino) || !isCount(size) || !isCount(offset) || !isCount(headLen)) return undefined;
  // Number.isFinite is false for anything that is not a finite number, so no separate typeof is needed.
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(scannedAt) || typeof head !== "string" || !Array.isArray(lines)) return undefined;
  if (offset > size || headLen > size) return undefined;
  for (const line of lines) {
    if (!Array.isArray(line) || line.length !== 3) return undefined;
    const [start, end, timestamp] = line as unknown[];
    if (!isCount(start) || !isCount(end) || !Number.isFinite(timestamp)) return undefined;
    // A complete line ends before its newline, which lies before the offset.
    if (start >= end || end >= offset) return undefined;
  }
  return e as CacheEntry;
}

/**
 * The saved cache for `root`, or undefined when there is none worth using: the file is
 * absent, unreadable, corrupt, of another version, or made for another sessions
 * directory. Never throws and says nothing; the caller then scans everything, as it
 * did before the cache existed. An entry with an impossible shape is dropped alone.
 */
export async function readCache(path: string, root: string): Promise<CacheData | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
  const c = parsed as { version?: unknown; root?: unknown; salt?: unknown; writtenAt?: unknown; files?: unknown } | null;
  if (!c || typeof c !== "object" || c.version !== CACHE_VERSION || c.root !== root) return undefined;
  if (typeof c.salt !== "string" || c.salt === "") return undefined;
  if (!Number.isFinite(c.writtenAt)) return undefined; // false for a non-number too
  if (!c.files || typeof c.files !== "object" || Array.isArray(c.files)) return undefined;
  const files = new Map<string, CacheEntry>();
  for (const [file, value] of Object.entries(c.files)) {
    const entry = parseEntry(value);
    if (entry) files.set(file, entry);
  }
  return { salt: c.salt, writtenAt: c.writtenAt as number, files };
}

/**
 * Saves the cache by writing a sibling temporary file and renaming it over `path`, so a
 * reader (another pi session) sees the old file or the new one, never a half-written
 * one. Throws on failure, after removing the temporary file; the caller decides what to say.
 * Temporary files that a crashed write left beside the cache are swept first.
 */
export async function writeCache(path: string, root: string, salt: string, files: Map<string, CacheEntry>, now: number = Date.now()): Promise<void> {
  const body = JSON.stringify({ version: CACHE_VERSION, root, salt, writtenAt: now, files: Object.fromEntries(pruneLines(files)) });
  await sweepStaleTemps(path, now);
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    // Owner-only: the file lists session paths and prompt positions.
    await writeFile(temp, body, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Removes `<cache>.<pid>.<hex>.tmp` files older than STALE_TEMP_MS; a younger one may be another session's write in progress. Best effort and silent. */
async function sweepStaleTemps(path: string, now: number): Promise<void> {
  const prefix = basename(path) + ".";
  const own = /^\d+\.[0-9a-f]{8}\.tmp$/;
  try {
    const dir = dirname(path);
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix) || !own.test(name.slice(prefix.length))) continue;
      const file = join(dir, name);
      const st = await stat(file).catch(() => undefined);
      if (st && now - st.mtimeMs > STALE_TEMP_MS) await rm(file, { force: true });
    }
  } catch {
    // Leftovers cost only disk space; never fail a save over them.
  }
}

/**
 * The entries as they are saved: only the newest LINE_BUDGET lines across all files keep their
 * positions (equal times: later arrival first), and an entry that lost lines is marked `pruned`.
 * Ordering is by the cached timestamp, which is the one the loader reads newest-first by.
 */
export function pruneLines(files: Map<string, CacheEntry>): Map<string, CacheEntry> {
  const all: { line: CachedLine; arrival: number }[] = [];
  let arrival = 0;
  for (const entry of files.values()) for (const line of entry.lines) all.push({ line, arrival: arrival++ });
  if (all.length <= LINE_BUDGET) return files;
  all.sort((a, b) => b.line[2] - a.line[2] || b.arrival - a.arrival);
  const keep = new Set(all.slice(0, LINE_BUDGET).map((x) => x.line));
  const out = new Map<string, CacheEntry>();
  for (const [file, entry] of files) {
    const lines = entry.lines.filter((l) => keep.has(l));
    out.set(file, lines.length === entry.lines.length ? entry : { ...entry, lines, pruned: true });
  }
  return out;
}

/** What a matching stat lets the loader skip: nothing, the already-scanned prefix, or nothing at all. */
export type FileChange = "unchanged" | "append" | "full";

/**
 * Decides from the stat alone how much of a file must be read again. A grown file with the
 * same inode is an append candidate (the caller still checks the head hash); anything else
 * that differs, and a matching entry that is racy (see `scannedAt`), is read in full.
 */
export function classifyFile(entry: CacheEntry | undefined, stat: FileStat): FileChange {
  if (!entry || entry.ino !== stat.ino) return "full";
  if (stat.size < entry.size) return "full";
  if (stat.size > entry.size) return "append";
  if (stat.mtimeMs !== entry.mtimeMs) return "full";
  // Same stat. Git's racy rule: a file modified within the timestamp tick of its scan
  // can change without changing size or mtime, so a recent entry cannot vouch for itself.
  return entry.mtimeMs >= entry.scannedAt - RACY_WINDOW_MS ? "full" : "unchanged";
}
