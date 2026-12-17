/**
 * Reads pi's session files into a PromptHistoryStore. No pi imports; the
 * extractor that turns a session entry into a prompt is passed in.
 */

import { readFile as fsReadFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PromptHistoryStore } from "./history-store.ts";
import { userMessageLines } from "./session-prompts.ts";

/** A session file's bytes; a string is accepted so tests can serve text. */
export type ReadSessionFile = (file: string, signal?: AbortSignal) => Promise<string | Uint8Array>;

export interface LoadOptions {
  /** Stops the load, between files and inside a file read. */
  signal?: AbortSignal;
  /** Replaces the file reader (tests). */
  readFile?: ReadSessionFile;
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

export async function loadSessionPrompts(
  sessionDir: string,
  store: PromptHistoryStore,
  extractUserPrompt: PromptExtractor,
  { signal, readFile = defaultReadFile }: LoadOptions = {},
): Promise<void> {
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
  // One file at a time, in walk order: deterministic for equal timestamps, and each
  // file's synchronous parse is the longest stall, so overlapping reads would only add to it.
  for (const file of files) {
    if (signal?.aborted) return;
    await loadFile(file);
    // Let input and rendering run between files.
    await yieldToEventLoop();
  }
}
