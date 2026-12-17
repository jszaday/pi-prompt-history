/**
 * Claude Code's own log of typed prompts, read in place as a search-only
 * source (design D4). Nothing is copied or cached.
 *
 * Format, as far as it is known: Claude Code keeps `history.jsonl` in its
 * config directory (`~/.claude`, or `$CLAUDE_CONFIG_DIR`), one JSON object per
 * line, each with the typed text in `display`, a millisecond epoch
 * `timestamp`, the `project` directory and `pastedContents`. Anthropic does
 * not document this file, so the parser reads only `display` and
 * `timestamp`, skips any line that does not fit, and never throws. Pasted
 * content is not searched; `display` holds the typed text with a placeholder.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPelegateEnvelope } from "./session-prompts.ts";

/** Where imported prompts go. The store implements it. */
export interface ImportSink {
  addImported(text: string, timestamp: number): void;
}

/** Environment variable that turns the import off when set to 0, false, off or no. */
export const CLAUDE_IMPORT_ENV = "PI_PROMPT_HISTORY_CLAUDE";

/** Whether the import is enabled: on unless the environment variable says no. */
export function claudeImportEnabled(env: Record<string, string | undefined>): boolean {
  const value = env[CLAUDE_IMPORT_ENV]?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off" || value === "no");
}

/** The log's path: `$CLAUDE_CONFIG_DIR/history.jsonl`, else `~/.claude/history.jsonl`. */
export function claudeHistoryPath(env: Record<string, string | undefined>, home: string = homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return join(dir ? dir : join(home, ".claude"), "history.jsonl");
}

/**
 * The prompt one log line holds, or undefined for a line that is not valid
 * JSON, has no text, or is a pelegate envelope (an agent's message, excluded
 * as for pi sessions). An unusable timestamp becomes 0, the oldest.
 */
export function parseClaudeHistoryLine(line: string): { text: string; timestamp: number } | undefined {
  if (!line.trim()) return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof entry !== "object" || entry === null) return undefined;
  const { display, timestamp } = entry as { display?: unknown; timestamp?: unknown };
  if (typeof display !== "string") return undefined;
  const text = display.trim();
  if (!text || isPelegateEnvelope(text)) return undefined;
  const ms = typeof timestamp === "number" ? timestamp : typeof timestamp === "string" ? Date.parse(timestamp) : 0;
  return { text, timestamp: Number.isFinite(ms) && ms > 0 ? ms : 0 };
}

/**
 * Reads the log at `path` into the sink. A missing or unreadable file adds
 * nothing and says nothing: Claude Code is optional, so absence is normal.
 */
export async function loadClaudeHistory(path: string, sink: ImportSink, signal?: AbortSignal): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(path, { encoding: "utf8", signal });
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const prompt = parseClaudeHistoryLine(line);
    if (prompt) sink.addImported(prompt.text, prompt.timestamp);
  }
}
