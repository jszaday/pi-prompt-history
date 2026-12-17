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

  /** Whether Down on the last line should step through history rather than move the cursor. */
  shouldNavigateDown(onLastLine: boolean): boolean {
    return this.index > -1 && onLastLine;
  }

  /** Leave history browsing, e.g. after any other key or an accepted search result. */
  reset(): void {
    this.index = -1;
    this.draft = "";
  }

  navigate(direction: "previous" | "next"): void {
    if (!this.store.loaded) {
      // Navigating needs the complete, stable list (indices shift as entries
      // arrive), so wait for the load and then replay the queued presses.
      this.queued.push(direction);
      if (this.queued.length === 1) {
        void this.store.load().then(() => {
          const queued = this.queued;
          this.queued = [];
          for (const d of queued) this.navigate(d);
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
 * Selection index after the entry list changed. `current` is already clamped
 * to the new list; keep the same prompt selected when it is still listed.
 */
export function reselect(current: number, selectedText: string | undefined, filtered: HistoryEntry[]): number {
  if (selectedText === undefined) return current;
  const at = filtered.findIndex((e) => e.text === selectedText);
  return at >= 0 ? at : current;
}
