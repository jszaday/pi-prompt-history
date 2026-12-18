/**
 * Wires the session-file loader and the prompt extractor into a store. No pi
 * imports, so a test can pin that the loader is given the filtering extractor.
 */

import { archiveOffNotice, openArchive, type PromptArchive } from "./history-archive.ts";
import { PromptHistoryStore } from "./history-store.ts";
import { loadSessionPrompts } from "./session-loader.ts";
import { extractUserPrompt } from "./session-prompts.ts";

/** The search archive's setting for one store (see history-archive.ts). */
export interface ArchiveSetting {
  path: string;
  /** Off: nothing is created, and an archive already on disk is left alone with one notice per store. */
  enabled: boolean;
  /**
   * Receives the archive once, unless the store was disposed first: after its first fill has started
   * (so `settled()` covers it), or undefined when it could not be opened.
   */
  onOpen?: (archive: PromptArchive | undefined) => void;
}

/**
 * @param cachePath Where the offset-only cache lives; omitted, every start reads every session file.
 * @param archive The search archive's setting; omitted, the archive is neither used nor mentioned.
 */
export function buildStore(sessionDir: string, onProblem: (message: string) => void, cachePath?: string, archive?: ArchiveSetting): PromptHistoryStore {
  const cache = cachePath === undefined ? undefined : { path: cachePath, onProblem };
  const say = (message: string) => {
    try {
      onProblem(message);
    } catch {
      // A broken notice must not fail the load.
    }
  };
  return new PromptHistoryStore(async (store, signal) => {
    // The loader runs once per store, so this notice appears once per session, on first history use.
    if (archive && !archive.enabled) {
      const notice = archiveOffNotice(archive.path);
      if (notice) say(notice);
    }
    const open =
      archive?.enabled === true
        ? async () => {
            const opened = await openArchive(archive.path, { onProblem: say });
            if (signal.aborted) {
              void opened?.close();
              return undefined;
            }
            if (!opened) archive.onOpen?.(undefined);
            return opened;
          }
        : undefined;
    await loadSessionPrompts(sessionDir, store, extractUserPrompt, { signal, cache, archive: open, onArchiveFill: archive?.onOpen });
  }, { onProblem });
}
