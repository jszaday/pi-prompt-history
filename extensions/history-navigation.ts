/**
 * Up/Down history navigation and search-selection rules, without pi imports so
 * they can be tested with a fake store and host.
 */

import type { HistoryEntry, PromptHistoryStore } from "./history-store.ts";

/** What the navigator needs from the editor it drives. */
export interface NavigationHost {
  /** The text with pasted blocks expanded, saved as the draft. */
  getDraftText(): string;
  setText(text: string): void;
  requestRender(): void;
}

export class HistoryNavigator {
  // -1 = not browsing; 0 = newest entry, 1 = older, and so on.
  private index = -1;
  private draft = "";
  private queued: ("previous" | "next")[] = [];

  private readonly store: PromptHistoryStore;
  private readonly host: NavigationHost;

  constructor(store: PromptHistoryStore, host: NavigationHost) {
    this.store = store;
    this.host = host;
  }

  /**
   * Whether Down on the last line should step through history rather than move
   * the cursor: only when it would navigate, that is while browsing or behind a
   * queued Up (so Up, Up, Down replays in order). A first Down does neither, and
   * must not start the lazy load or swallow the cursor move.
   */
  shouldNavigateDown(onLastLine: boolean): boolean {
    return onLastLine && (this.index > -1 || this.queued.length > 0);
  }

  /** Leave history browsing, e.g. after any other key or an accepted search result. */
  reset(): void {
    // Queued presses belong to the keys before this one; replaying them would overwrite what was typed since.
    this.queued = [];
    this.index = -1;
    this.draft = "";
  }

  /** Drop presses queued during the load, keeping the browsing position and draft (search opened over them). */
  clearQueued(): void {
    this.queued = [];
  }

  navigate(direction: "previous" | "next"): void {
    if (!this.store.loaded) {
      // Navigating needs the complete, stable list (indices shift as entries
      // arrive), so wait for the load and then replay the queued presses.
      this.queued.push(direction);
      if (this.queued.length === 1) {
        void this.store
          .load()
          .then(() => {
            const queued = this.queued;
            this.queued = [];
            for (const d of queued) this.navigate(d);
          })
          .catch(() => {
            // The host failed while applying a press; drop the rest rather than leave an unhandled rejection.
            this.queued = [];
          });
      }
      return;
    }
    const entries = this.store.entriesDescending();
    if (entries.length === 0) return;

    if (direction === "previous") {
      if (this.index === -1) {
        // Expanded, so pasted content survives setText (which clears paste markers' contents).
        this.draft = this.host.getDraftText();
      }
      // Past the oldest entry, roll over to the newest.
      this.index = this.index < entries.length - 1 ? this.index + 1 : 0;
      this.host.setText(entries[this.index].text);
    } else if (this.index > -1) {
      this.index--;
      this.host.setText(this.index === -1 ? this.draft : entries[this.index].text);
    }

    this.host.requestRender();
  }
}

/**
 * Selection index after the entry list changed. Until the user moves the
 * selection it stays on the first (newest or best) entry, so Enter during a
 * load takes the newest prompt even as newer entries stream in. After a move,
 * the same prompt stays selected when it is still listed; `current` is already
 * clamped to the new list.
 */
export function reselect(current: number, selectedText: string | undefined, filtered: HistoryEntry[], userMoved: boolean): number {
  if (!userMoved) return 0;
  if (selectedText === undefined) return current;
  const at = filtered.findIndex((e) => e.text === selectedText);
  return at >= 0 ? at : current;
}
