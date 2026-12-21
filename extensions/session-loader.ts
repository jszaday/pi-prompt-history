/**
 * Reads pi's session files into a PromptHistoryStore. No pi imports; the
 * extractor that turns a session entry into a prompt is passed in.
 */

import { open, readFile as fsReadFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  type CacheEntry,
  type FileStat,
  type CachedLine,
  classifyFile,
  HEAD_BYTES,
  hashHead,
  newSalt,
  readCache,
  writeCache,
} from "./history-cache.ts";
import type { PromptArchive } from "./history-archive.ts";
import { MAX_HISTORY, type PromptHistoryStore } from "./history-store.ts";
import { userMessageLines, userMessageSpans } from "./session-prompts.ts";

/** A session file's bytes; a string is accepted so tests can serve text. */
export type ReadSessionFile = (file: string, signal?: AbortSignal) => Promise<string | Uint8Array>;

/** One read of a session file; `head` is the hash check, `line` a cached prompt read in place. */
export interface ReadEvent {
  kind: "full" | "head" | "tail" | "line";
  file: string;
  from: number;
  to: number;
}

export interface CacheOptions {
  /** Where the offset-only cache lives (see history-cache.ts). */
  path: string;
  /** Called at most once per cache path and process when the cache cannot be written; names the cause and the action. */
  onProblem?: (message: string) => void;
}

export interface LoadOptions {
  /** Stops the load, between files and inside a file read. */
  signal?: AbortSignal;
  /** Replaces the file reader (tests). */
  readFile?: ReadSessionFile;
  /** Replaces the stat of a session file in the cache path (tests). */
  stat?: (file: string) => Promise<FileStat>;
  /** Turns the offset-only cache on. Without it the loader reads every file, as before the cache. */
  cache?: CacheOptions;
  /** Observes each read of a session file (tests and measurements). */
  onRead?: (event: ReadEvent) => void;
  /**
   * Turns the search archive on: opens it (lazily, once), and after the store is filled starts
   * bringing it up to date from the same walk. The load does not wait for that fill, so Up/Down
   * never does; it stops with the load's signal.
   */
  archive?: () => Promise<PromptArchive | undefined>;
  /** Receives the opened archive once its fill has been started, so `settled()` covers that fill. */
  onArchiveFill?: (archive: PromptArchive) => void;
}

/** A path that is gone (a deleted session, a dangling symlink) is not a failure. */
function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

const defaultReadFile: ReadSessionFile = (file, signal) => fsReadFile(file, { signal });

export type PromptExtractor = (entry: unknown) => { text: string; timestamp: number } | undefined;

export interface WalkOptions {
  /** Called once per directory or link that could not be read (not for paths that are gone). */
  onSkip?: () => void;
  /** Stops the walk. */
  signal?: AbortSignal;
}

/**
 * Every `*.jsonl` file under `dir`, found with async fs calls so a large tree
 * never blocks the event loop. Symlinked directories are followed; the visited
 * set prevents loops.
 */
export async function collectSessionFiles(
  dir: string,
  { onSkip = () => {}, signal }: WalkOptions = {},
  seen: Set<string> = new Set(),
): Promise<string[]> {
  const out: string[] = [];
  let entries;
  if (signal?.aborted) return out;
  try {
    const real = await realpath(dir);
    if (seen.has(real)) return out;
    seen.add(real);
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) onSkip();
    return out;
  }
  for (const entry of entries) {
    if (signal?.aborted) return out;
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = await stat(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch (error) {
        if (!isMissing(error)) onSkip();
        continue;
      }
    }
    if (isDir) {
      // A loop, not push(...spread): one directory can hold more files than the argument limit.
      for (const file of await collectSessionFiles(full, { onSkip, signal }, seen)) out.push(file);
    } else if (isFile && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

/** Longest stretch the cached prompts are added to the store without yielding to the event loop. */
const REPLAY_SLICE_MS = 8;

/** Cache paths already reported as unwritable, so the notice appears once per process. */
const reportedUnwritable = new Set<string>();

/** Fills `dest` from `fh` starting at `position`; returns the bytes read, which is short only at end of file. */
async function readFully(fh: { read: (b: Buffer, o: number, l: number, p: number) => Promise<{ bytesRead: number }> }, dest: Buffer, position: number): Promise<number> {
  let got = 0;
  while (got < dest.length) {
    const { bytesRead } = await fh.read(dest, got, dest.length - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got;
}

interface Scan {
  /** Complete prompt lines, as file offsets. */
  lines: CachedLine[];
  /** A prompt on an unterminated last line: shown now, never cached, because the line may still grow. */
  partial: CachedLine | undefined;
  /** Bytes of `buf` through its last newline. */
  complete: number;
}

/** Positions of the prompts in `buf`, which starts at file offset `base`. */
function scanPrompts(buf: Buffer, base: number, extractUserPrompt: PromptExtractor): Scan {
  const lines: CachedLine[] = [];
  let partial: CachedLine | undefined;
  for (const span of userMessageSpans(buf)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString("utf8", span.start, span.end));
    } catch {
      continue;
    }
    const prompt = extractUserPrompt(parsed);
    if (!prompt) continue;
    const line: CachedLine = [base + span.start, base + span.end, prompt.timestamp];
    if (span.end < buf.length) lines.push(line);
    else partial = line;
  }
  return { lines, partial, complete: buf.lastIndexOf(0x0a) + 1 };
}

interface Refreshed {
  entry: CacheEntry;
  partial: CachedLine | undefined;
  /** Whether the entry differs from the cached one, so the cache needs rewriting. */
  changed: boolean;
}

/** A prompt read back from a cached line; `arrival` is the line's place in a full read's order. */
interface ReadLine {
  arrival: number;
  text: string;
  timestamp: number;
}

/**
 * Loads the history through the offset-only cache: stat every file, read again only what
 * changed, then read the newest cached prompt lines in place until the history is full.
 * Every cached line is checked when it is read (a newline before and after it, a prompt that
 * parses, the cached timestamp), and a file with a line that fails is read in full again, so
 * a stale cache costs time and never prompts.
 */
async function loadWithCache(
  sessionDir: string,
  files: string[],
  store: PromptHistoryStore,
  extractUserPrompt: PromptExtractor,
  cache: CacheOptions,
  { signal, readFile = defaultReadFile, onRead, stat: statFile = stat }: LoadOptions,
): Promise<void> {
  const prior = await readCache(cache.path, sessionDir);
  const salt = prior?.salt ?? newSalt();
  const next = new Map<string, CacheEntry>();
  const partials = new Map<string, CachedLine>();
  let dirty = !prior;

  /** Reads the bytes after the cached offset (and, for an append, checks the head first); undefined means "read the whole file". */
  const readTail = async (file: string, entry: CacheEntry, st: { mtimeMs: number; scannedAt: number }, appended: boolean): Promise<Refreshed | undefined> => {
    const fh = await open(file, "r");
    try {
      const end = appended ? (await fh.stat()).size : entry.size;
      if (appended) {
        const head = Buffer.alloc(entry.headLen);
        onRead?.({ kind: "head", file, from: 0, to: entry.headLen });
        if ((await readFully(fh, head, 0)) !== entry.headLen || hashHead(head, salt) !== entry.head) return undefined;
      }
      const buf = Buffer.alloc(Math.max(0, end - entry.offset));
      onRead?.({ kind: "tail", file, from: entry.offset, to: end });
      const got = await readFully(fh, buf, entry.offset);
      const scan = scanPrompts(buf.subarray(0, got), entry.offset, extractUserPrompt);
      const grown: CacheEntry = {
        ...entry,
        size: entry.offset + got,
        mtimeMs: st.mtimeMs,
        scannedAt: st.scannedAt,
        offset: entry.offset + scan.complete,
        lines: scan.lines.length ? [...entry.lines, ...scan.lines] : entry.lines,
      };
      return { entry: grown, partial: scan.partial, changed: appended };
    } finally {
      await fh.close();
    }
  };

  const readWhole = async (file: string, st: { ino: number; mtimeMs: number; scannedAt: number }): Promise<Refreshed> => {
    const content = await readFile(file, signal);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    onRead?.({ kind: "full", file, from: 0, to: bytes.length });
    const scan = scanPrompts(bytes, 0, extractUserPrompt);
    const headLen = Math.min(bytes.length, HEAD_BYTES);
    const entry: CacheEntry = {
      ino: st.ino,
      size: bytes.length,
      mtimeMs: st.mtimeMs,
      scannedAt: st.scannedAt,
      offset: scan.complete,
      headLen,
      head: hashHead(bytes.subarray(0, headLen), salt),
      lines: scan.lines,
    };
    return { entry, partial: scan.partial, changed: true };
  };

  for (const file of files) {
    if (signal?.aborted) return;
    try {
      // Taken before the stat so the racy window never starts later than the stat it guards.
      const scannedAt = Date.now();
      const st = { ...(await statFile(file)), scannedAt };
      const before = prior?.files.get(file);
      const change = classifyFile(before, st);
      let refreshed: Refreshed | undefined;
      if (before && change === "unchanged") {
        // Nothing to read unless the last scan ended inside an unterminated line.
        refreshed = before.size > before.offset ? await readTail(file, before, before, false) : { entry: before, partial: undefined, changed: false };
      } else if (before && change === "append") {
        refreshed = await readTail(file, before, st, true);
      }
      refreshed ??= await readWhole(file, st);
      dirty ||= refreshed.changed;
      next.set(file, refreshed.entry);
      if (refreshed.partial) partials.set(file, refreshed.partial);
    } catch (error) {
      // A file that vanished is dropped from the cache (the prior-entry sweep below marks it dirty); one that could not be read is counted, as without a cache.
      if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
    }
    await yieldToEventLoop();
  }
  if (signal?.aborted) return;
  if (prior) for (const file of prior.files.keys()) if (!next.has(file)) dirty = true;

  /** Files already read in full during the selection passes; a second failure drops the entry instead of looping. */
  const rescanned = new Set<string>();
  const repair = async (file: string): Promise<void> => {
    const scannedAt = Date.now();
    dirty = true;
    if (rescanned.has(file)) {
      // Still inconsistent after a full read: the file is changing under us. The next load reads it again.
      next.delete(file);
      return;
    }
    rescanned.add(file);
    try {
      const refreshed = await readWhole(file, { ...(await statFile(file)), scannedAt });
      next.set(file, refreshed.entry);
      if (refreshed.partial) partials.set(file, refreshed.partial);
      else partials.delete(file);
    } catch (error) {
      next.delete(file);
      if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
    }
  };

  const CHUNK = 256;
  /**
   * Reads the newest cached lines, newest time first, until MAX_HISTORY unique prompts are found.
   * Returns the lines that failed their check (by file) instead of using them.
   */
  const select = async (): Promise<{ read: ReadLine[]; unique: Set<string>; bad: Set<string> } | undefined> => {
    const candidates: { file: string; line: CachedLine; arrival: number }[] = [];
    for (const [file, entry] of next) {
      for (const line of entry.lines) candidates.push({ file, line, arrival: candidates.length });
      const partial = partials.get(file);
      if (partial) candidates.push({ file, line: partial, arrival: candidates.length });
    }
    const order = [...candidates].sort((a, b) => b.line[2] - a.line[2] || b.arrival - a.arrival);
    const read: ReadLine[] = [];
    const unique = new Set<string>();
    const bad = new Set<string>();
    // A chunk never asks for more lines than the history still needs (each yields at most one new prompt).
    for (let at = 0; at < order.length && unique.size < MAX_HISTORY && bad.size === 0; ) {
      if (signal?.aborted) return undefined;
      const chunk = order.slice(at, at + Math.min(CHUNK, MAX_HISTORY - unique.size));
      at += chunk.length;
      const got = new Map<(typeof chunk)[number], { text: string; timestamp: number }>();
      const byFile = new Map<string, typeof chunk>();
      for (const c of chunk) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
      for (const [file, group] of byFile) {
        let fh;
        try {
          fh = await open(file, "r");
        } catch (error) {
          if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
          next.delete(file);
          partials.delete(file);
          dirty = true;
          continue;
        }
        try {
          for (const c of group) {
            const [start, end, timestamp] = c.line;
            const lead = start > 0 ? 1 : 0;
            const bodyEnd = lead + (end - start);
            const buf = Buffer.alloc(bodyEnd + 1);
            onRead?.({ kind: "line", file, from: start, to: end });
            const n = await readFully(fh, buf, start - lead);
            let prompt: { text: string; timestamp: number } | undefined;
            // A newline must precede the line and follow it (or the file must end there). A short read
            // leaves the buffer zero-filled, which neither matches a newline nor parses as JSON.
            if ((lead === 0 || buf[0] === 0x0a) && (n === bodyEnd || buf[bodyEnd] === 0x0a)) {
              try {
                prompt = extractUserPrompt(JSON.parse(buf.toString("utf8", lead, bodyEnd)));
              } catch {
                prompt = undefined;
              }
            }
            if (prompt && prompt.timestamp === timestamp) got.set(c, prompt);
            else bad.add(file);
          }
        } catch (error) {
          if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
          bad.add(file);
        } finally {
          await fh.close().catch(() => {});
        }
      }
      for (const c of chunk) {
        const prompt = got.get(c);
        if (!prompt) continue;
        read.push({ arrival: c.arrival, text: prompt.text, timestamp: prompt.timestamp });
        unique.add(prompt.text);
      }
      await yieldToEventLoop();
    }
    return { read, unique, bad };
  };

  let picked: NonNullable<Awaited<ReturnType<typeof select>>>;
  for (;;) {
    const pass = await select();
    if (!pass) return;
    if (pass.bad.size > 0) {
      for (const file of pass.bad) await repair(file);
      continue;
    }
    if (pass.unique.size < MAX_HISTORY) {
      // The kept lines did not fill the history: older lines of pruned files may be needed.
      const pruned = [...next].filter(([, entry]) => entry.pruned).map(([file]) => file);
      if (pruned.length > 0) {
        for (const file of pruned) await repair(file);
        continue;
      }
    }
    picked = pass;
    break;
  }
  // Replay what a full read would have added, in its order, so ties and duplicates land as they would.
  picked.read.sort((a, b) => a.arrival - b.arrival);
  // Adding folds each prompt's case, about 5 ms per 10 million characters, so the 10,000 adds are sliced to keep Up/Down and typing responsive (#29).
  let sliceStart = performance.now();
  for (const line of picked.read) {
    store.add(line.text, line.timestamp);
    if (performance.now() - sliceStart >= REPLAY_SLICE_MS) {
      await yieldToEventLoop();
      // An abort here only cuts the in-memory replay short: every file has been scanned, so the cache is complete and still worth saving (a cold build is minutes of work).
      if (signal?.aborted) break;
      sliceStart = performance.now();
    }
  }

  if (!dirty || (next.size === 0 && !prior)) return;
  try {
    await writeCache(cache.path, sessionDir, salt, next);
  } catch (error) {
    if (reportedUnwritable.has(cache.path)) return;
    reportedUnwritable.add(cache.path);
    const cause = error instanceof Error ? error.message : String(error);
    cache.onProblem?.(`prompt-history: cannot write its position cache at ${cache.path} (${cause}). History still works, but every start re-reads all session files. Make that directory writable to speed up loading.`);
  }
}

export async function loadSessionPrompts(
  sessionDir: string,
  store: PromptHistoryStore,
  extractUserPrompt: PromptExtractor,
  options: LoadOptions = {},
): Promise<void> {
  const { signal, readFile = defaultReadFile } = options;
  const loadFile = async (file: string): Promise<void> => {
    try {
      const content = await readFile(file, signal);
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      // The store spans every project, so only lines that may be user messages are decoded and parsed.
      for (const line of userMessageLines(bytes)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const prompt = extractUserPrompt(parsed);
        if (prompt) store.add(prompt.text, prompt.timestamp);
      }
    } catch (error) {
      // Skip the file, and count it unless it was deleted mid-load or the load was aborted.
      if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
    }
  };
  let walkComplete = true;
  const files = await collectSessionFiles(sessionDir, {
    onSkip: () => {
      walkComplete = false;
      store.noteSkippedFile();
    },
    signal,
  });
  // Opened while the store fills; it is only written to after.
  const archive = options.archive && !signal?.aborted ? options.archive() : undefined;
  if (options.cache) {
    await loadWithCache(sessionDir, files, store, extractUserPrompt, options.cache, options);
  } else {
    // One file at a time, in walk order: deterministic for equal timestamps, and each
    // file's synchronous parse is the longest stall, so overlapping reads would only add to it.
    for (const file of files) {
      if (signal?.aborted) break;
      await loadFile(file);
      // Let input and rendering run between files.
      await yieldToEventLoop();
    }
  }
  if (archive) {
    void archive.then((opened) => {
      if (!opened || signal?.aborted) return;
      void opened.fill(sessionDir, files, { signal, walkComplete });
      options.onArchiveFill?.(opened);
    });
  }
}
