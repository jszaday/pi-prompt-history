/**
 * Reads pi's session files into a PromptHistoryStore. No pi imports; the
 * extractor that turns a session entry into a prompt is passed in.
 */

import { readdirSync, realpathSync, statSync } from "node:fs";
import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import type { PromptHistoryStore } from "./history-store.ts";

export type ReadSessionFile = (file: string, signal?: AbortSignal) => Promise<string>;

export interface LoadOptions {
  /** Stops the load, between files and inside a file read. */
  signal?: AbortSignal;
  /** Replaces the file reader (tests). */
  readFile?: ReadSessionFile;
}

const defaultReadFile: ReadSessionFile = (file, signal) => fsReadFile(file, { encoding: "utf8", signal });

export type PromptExtractor = (entry: unknown) => { text: string; timestamp: number } | undefined;

export function collectSessionFiles(dir: string, seen: Set<string> = new Set()): string[] {
  const out: string[] = [];
  let real: string;
  let entries;
  try {
    real = realpathSync(dir);
    // Symlinked directories are followed; the visited set prevents loops.
    if (seen.has(real)) return out;
    seen.add(real);
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      out.push(...collectSessionFiles(full, seen));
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
  for (const file of collectSessionFiles(sessionDir)) {
    if (signal?.aborted) return;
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
  }
}
