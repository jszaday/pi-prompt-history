/**
 * Reads pi's session files into a PromptHistoryStore. No pi imports; the
 * extractor that turns a session entry into a prompt is passed in.
 */

import { open, readFile as fsReadFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  type CacheEntry,
  type CachedLine,
  classifyFile,
  HEAD_BYTES,
  hashHead,
  readCache,
  writeCache,
} from "./history-cache.ts";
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
  /** Turns the offset-only cache on. Without it the loader reads every file, as before the cache. */
  cache?: CacheOptions;
  /** Observes each read of a session file (tests and measurements). */
  onRead?: (event: ReadEvent) => void;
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

/**
 * Loads the history through the offset-only cache: stat every file, read again only what
 * changed, then read the newest cached prompt lines in place until the history is full.
 */
async function loadWithCache(
  sessionDir: string,
  files: string[],
  store: PromptHistoryStore,
  extractUserPrompt: PromptExtractor,
  cache: CacheOptions,
  { signal, readFile = defaultReadFile, onRead }: LoadOptions,
): Promise<void> {
  const prior = await readCache(cache.path, sessionDir);
  const writtenAt = prior?.writtenAt ?? 0;
  const next = new Map<string, CacheEntry>();
  const partials = new Map<string, CachedLine>();
  let dirty = !prior;

  /** Reads the bytes after the cached offset (and, for an append, checks the head first); undefined means "read the whole file". */
  const readTail = async (file: string, entry: CacheEntry, st: { ino: number; mtimeMs: number }, appended: boolean): Promise<Refreshed | undefined> => {
    const fh = await open(file, "r");
    try {
      const fst = await fh.stat();
      if (fst.ino !== entry.ino) return undefined;
      const end = appended ? fst.size : entry.size;
      if (appended) {
        const head = Buffer.alloc(entry.headLen);
        onRead?.({ kind: "head", file, from: 0, to: entry.headLen });
        if ((await readFully(fh, head, 0)) !== entry.headLen || hashHead(head) !== entry.head) return undefined;
      }
      const buf = Buffer.alloc(Math.max(0, end - entry.offset));
      onRead?.({ kind: "tail", file, from: entry.offset, to: end });
      const got = await readFully(fh, buf, entry.offset);
      const scan = scanPrompts(buf.subarray(0, got), entry.offset, extractUserPrompt);
      const grown: CacheEntry = {
        ...entry,
        size: entry.offset + got,
        mtimeMs: st.mtimeMs,
        offset: entry.offset + scan.complete,
        lines: scan.lines.length ? [...entry.lines, ...scan.lines] : entry.lines,
      };
      return { entry: grown, partial: scan.partial, changed: appended };
    } finally {
      await fh.close();
    }
  };

  const readWhole = async (file: string, st: { ino: number; mtimeMs: number }): Promise<Refreshed> => {
    const content = await readFile(file, signal);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    onRead?.({ kind: "full", file, from: 0, to: bytes.length });
    const scan = scanPrompts(bytes, 0, extractUserPrompt);
    const headLen = Math.min(bytes.length, HEAD_BYTES);
    const entry: CacheEntry = {
      ino: st.ino,
      size: bytes.length,
      mtimeMs: st.mtimeMs,
      offset: scan.complete,
      headLen,
      head: hashHead(bytes.subarray(0, headLen)),
      lines: scan.lines,
    };
    return { entry, partial: scan.partial, changed: true };
  };

  for (const file of files) {
    if (signal?.aborted) return;
    try {
      const st = await stat(file);
      const before = prior?.files.get(file);
      const change = classifyFile(before, st, writtenAt);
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
      // A file that vanished is dropped from the cache; one that could not be read is counted, as without a cache.
      dirty = true;
      if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
    }
    await yieldToEventLoop();
  }
  if (signal?.aborted) return;
  if (prior) for (const file of prior.files.keys()) if (!next.has(file)) dirty = true;

  // Newest first by the cached timestamp, equal times in reverse arrival order.
  const candidates: { file: string; line: CachedLine }[] = [];
  for (const [file, entry] of next) {
    for (const line of entry.lines) candidates.push({ file, line });
    const partial = partials.get(file);
    if (partial) candidates.push({ file, line: partial });
  }
  const arrival = new Map(candidates.map((c, i) => [c, i]));
  candidates.sort((a, b) => b.line[2] - a.line[2] || arrival.get(b)! - arrival.get(a)!);

  const chosen: { text: string; timestamp: number }[] = [];
  const seen = new Set<string>();
  const CHUNK = 256;
  // A chunk never asks for more lines than the history still needs (each yields at most one new prompt).
  for (let at = 0; at < candidates.length && seen.size < MAX_HISTORY; ) {
    if (signal?.aborted) return;
    const chunk = candidates.slice(at, at + Math.min(CHUNK, MAX_HISTORY - seen.size));
    at += chunk.length;
    const texts = new Map<(typeof chunk)[number], { text: string; timestamp: number } | undefined>();
    const byFile = new Map<string, typeof chunk>();
    for (const c of chunk) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
    for (const [file, group] of byFile) {
      let fh;
      try {
        fh = await open(file, "r");
      } catch (error) {
        if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
        continue;
      }
      try {
        for (const c of group) {
          const [start, end] = c.line;
          const buf = Buffer.alloc(end - start);
          onRead?.({ kind: "line", file, from: start, to: end });
          if ((await readFully(fh, buf, start)) !== buf.length) continue;
          try {
            texts.set(c, extractUserPrompt(JSON.parse(buf.toString("utf8"))));
          } catch {
            // The file changed under the cache; the next load re-reads it.
          }
        }
      } catch (error) {
        if (!signal?.aborted && !isMissing(error)) store.noteSkippedFile();
      } finally {
        await fh.close().catch(() => {});
      }
    }
    for (const c of chunk) {
      const prompt = texts.get(c);
      if (!prompt || seen.has(prompt.text)) continue;
      if (seen.size >= MAX_HISTORY) break;
      seen.add(prompt.text);
      chosen.push(prompt);
    }
    await yieldToEventLoop();
  }
  // Oldest first, so equal timestamps keep the arrival order a full read gives them.
  for (let i = chosen.length - 1; i >= 0; i--) store.add(chosen[i]!.text, chosen[i]!.timestamp);

  if (!dirty || (next.size === 0 && !prior)) return;
  try {
    await writeCache(cache.path, sessionDir, next);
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
  const files = await collectSessionFiles(sessionDir, { onSkip: () => store.noteSkippedFile(), signal });
  if (options.cache) return loadWithCache(sessionDir, files, store, extractUserPrompt, options.cache, options);
  // One file at a time, in walk order: deterministic for equal timestamps, and each
  // file's synchronous parse is the longest stall, so overlapping reads would only add to it.
  for (const file of files) {
    if (signal?.aborted) return;
    await loadFile(file);
    // Let input and rendering run between files.
    await yieldToEventLoop();
  }
}
