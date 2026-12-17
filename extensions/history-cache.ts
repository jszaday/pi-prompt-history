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
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Bumped when the on-disk shape changes; a cache of any other version is ignored and rebuilt. */
export const CACHE_VERSION = 1;
export const CACHE_FILE_NAME = "prompt-history.cache";
/** Bytes of a file's head that are hashed to tell a rewritten file from an appended one (git-index style). */
export const HEAD_BYTES = 4096;
/**
 * An entry whose mtime lies within this window of the cache write cannot be trusted by a
 * matching stat: the file may have been modified again inside the same timestamp tick.
 * Two seconds covers the coarsest common granularity (FAT); git uses the same rule.
 */
export const RACY_WINDOW_MS = 2000;

/** One prompt line: byte offset of its first byte, byte offset just past its last (the newline is not included), prompt timestamp. */
export type CachedLine = [start: number, end: number, timestamp: number];

export interface CacheEntry {
  ino: number;
  /** Bytes scanned when the entry was made. */
  size: number;
  mtimeMs: number;
  /** Offset past the last newline scanned; everything before it is complete lines. */
  offset: number;
  /** Length of the hashed head: min(size, HEAD_BYTES) at the time of the full scan. */
  headLen: number;
  head: string;
  lines: CachedLine[];
}

export interface CacheData {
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

export function hashHead(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64");
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function parseEntry(value: unknown): CacheEntry | undefined {
  const e = value as Partial<CacheEntry> | null;
  if (!e || typeof e !== "object") return undefined;
  const { ino, size, mtimeMs, offset, headLen, head, lines } = e;
  if (!isCount(ino) || !isCount(size) || !isCount(offset) || !isCount(headLen)) return undefined;
  if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) || typeof head !== "string" || !Array.isArray(lines)) return undefined;
  if (offset > size || headLen > size) return undefined;
  for (const line of lines) {
    if (!Array.isArray(line) || line.length !== 3) return undefined;
    const [start, end, timestamp] = line as unknown[];
    if (!isCount(start) || !isCount(end) || typeof timestamp !== "number" || !Number.isFinite(timestamp)) return undefined;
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
  const c = parsed as { version?: unknown; root?: unknown; writtenAt?: unknown; files?: unknown } | null;
  if (!c || typeof c !== "object" || c.version !== CACHE_VERSION || c.root !== root) return undefined;
  if (typeof c.writtenAt !== "number" || !Number.isFinite(c.writtenAt)) return undefined;
  if (!c.files || typeof c.files !== "object" || Array.isArray(c.files)) return undefined;
  const files = new Map<string, CacheEntry>();
  for (const [file, value] of Object.entries(c.files)) {
    const entry = parseEntry(value);
    if (entry) files.set(file, entry);
  }
  return { writtenAt: c.writtenAt, files };
}

/**
 * Saves the cache by writing a sibling temporary file and renaming it over `path`, so a
 * reader (another pi session) sees the old file or the new one, never a half-written
 * one. Throws on failure, after removing the temporary file; the caller decides what to say.
 */
export async function writeCache(path: string, root: string, files: Map<string, CacheEntry>, now: number = Date.now()): Promise<void> {
  const body = JSON.stringify({ version: CACHE_VERSION, root, writtenAt: now, files: Object.fromEntries(files) });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, body, { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** What a matching stat lets the loader skip: nothing, the already-scanned prefix, or nothing at all. */
export type FileChange = "unchanged" | "append" | "full";

/**
 * Decides from the stat alone how much of a file must be read again. A grown file with the
 * same inode is an append candidate (the caller still checks the head hash); anything else
 * that differs, and a matching entry that is racy, is read in full.
 */
export function classifyFile(entry: CacheEntry | undefined, stat: FileStat, writtenAt: number): FileChange {
  if (!entry || entry.ino !== stat.ino) return "full";
  if (stat.size < entry.size) return "full";
  if (stat.size > entry.size) return "append";
  if (stat.mtimeMs !== entry.mtimeMs) return "full";
  // Same stat. Git's racy rule: a file modified within the timestamp tick of the cache write
  // can change without changing size or mtime, so a recent entry cannot vouch for itself.
  return entry.mtimeMs >= writtenAt - RACY_WINDOW_MS ? "full" : "unchanged";
}
