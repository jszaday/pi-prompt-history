/**
 * Reads pi's session files into a PromptHistoryStore. No pi imports; the
 * extractor that turns a session entry into a prompt is passed in.
 */

import { readFile as fsReadFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PromptHistoryStore } from "./history-store.ts";

export type ReadSessionFile = (file: string, signal?: AbortSignal) => Promise<string>;

export interface LoadOptions {
  /** Stops the load, between files and inside a file read. */
  signal?: AbortSignal;
  /** Replaces the file reader (tests). */
  readFile?: ReadSessionFile;
}

/**
 * Most session files read at once. Bounds the file buffers held in memory
 * (each can be tens of MB) while still overlapping reads with parsing.
 */
export const READ_CONCURRENCY = 8;

const defaultReadFile: ReadSessionFile = (file, signal) => fsReadFile(file, { encoding: "utf8", signal });

export type PromptExtractor = (entry: unknown) => { text: string; timestamp: number } | undefined;

/**
 * Every `*.jsonl` file under `dir`, found with async fs calls so a large tree
 * never blocks the event loop. Symlinked directories are followed; the visited
 * set prevents loops.
 */
export async function collectSessionFiles(dir: string, seen: Set<string> = new Set()): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    const real = await realpath(dir);
    if (seen.has(real)) return out;
    seen.add(real);
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = await stat(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      out.push(...(await collectSessionFiles(full, seen)));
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
      for (const line of content.split("\n")) {
        // Cheap pre-filter: the store spans every project, so skip parsing non-user lines.
        if (!line.includes('"role":"user"')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const prompt = extractUserPrompt(parsed);
        if (prompt) store.add(prompt.text, prompt.timestamp);
      }
    } catch {
      // Skip unreadable/removed session files.
    }
  };
  const files = await collectSessionFiles(sessionDir);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length && !signal?.aborted) {
      await loadFile(files[next++]!);
      // Parsing a file is synchronous; let input and rendering run between files.
      await yieldToEventLoop();
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
}
