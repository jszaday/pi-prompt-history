/**
 * Wires the session-file loader and the prompt extractor into a store. No pi
 * imports, so a test can pin that the loader is given the filtering extractor.
 */

import { PromptHistoryStore } from "./history-store.ts";
import { loadSessionPrompts } from "./session-loader.ts";
import { extractUserPrompt } from "./session-prompts.ts";

/** @param cachePath Where the offset-only cache lives; omitted, every start reads every session file. */
export function buildStore(sessionDir: string, onProblem: (message: string) => void, cachePath?: string): PromptHistoryStore {
  const cache = cachePath === undefined ? undefined : { path: cachePath, onProblem };
  return new PromptHistoryStore((store, signal) => loadSessionPrompts(sessionDir, store, extractUserPrompt, { signal, cache }), { onProblem });
}
