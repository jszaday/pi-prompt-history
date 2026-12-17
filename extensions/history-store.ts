/**
 * The merged prompt history. Pure and dependency-free (no pi, no fs) so it can
 * be tested without pi: the loader that fills it is injected.
 */

import { fold } from "./fold-match.ts";
import { isPelegateEnvelope } from "./session-prompts.ts";

export interface HistoryEntry {
  text: string;
  timestamp: number;
}

/** A stored entry: the prompt plus its case-folded text, computed once when it is added, for the search matcher. */
export interface SearchEntry extends HistoryEntry {
  folded: string;
  /** Set on a prompt imported from another tool: shown in search, never in Up/Down. */
  source?: "claude";
}

export const MAX_HISTORY = 10_000;

export function dedupeKey(text: string): string {
  return text.trim().replace(/\n/g, "");
}

/** Fills the store; it should stop reading when `signal` aborts. */
export type PromptLoader = (store: PromptHistoryStore, signal: AbortSignal) => Promise<void>;

/** Fills the store's search-only imports; a failure is ignored, since an import source is optional. */
export type ImportLoader = (sink: { addImported(text: string, timestamp: number): void }, signal: AbortSignal) => Promise<void>;

export interface StoreOptions {
  /** Called at most once, when a load ended with files skipped or with a failure; the message names the cause and the action. */
  onProblem?: (message: string) => void;
}

/** Global, merged prompt history, most-recent-last internally. */
export class PromptHistoryStore {
  private byText = new Map<string, SearchEntry>();
  private keys = new Set<string>();
  private ascending: SearchEntry[] = [];
  private state: "idle" | "loading" | "loaded" = "idle";
  private completion: Promise<void> | undefined;
  private pending: { text: string; timestamp: number }[] = [];
  private listeners = new Set<() => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  // Search-only prompts from another tool: outside the cap, never in entriesDescending().
  private imported = new Map<string, SearchEntry>();
  private importer: ImportLoader | undefined;

  private readonly loader: PromptLoader;
  private readonly controller = new AbortController();
  private readonly onProblem: ((message: string) => void) | undefined;
  private disposed = false;
  private skipped = 0;

  /** @param loader Fills the store from disk asynchronously; run once, on first `load()`. */
  constructor(loader: PromptLoader = async () => {}, options: StoreOptions = {}) {
    this.loader = loader;
    this.onProblem = options.onProblem;
  }

  /** Adds a search-only source that loads with the store. Call before `load()`. */
  setImporter(importer: ImportLoader): void {
    this.importer = importer;
  }

  /** Session files the loader could not read (not counting files deleted mid-load). */
  get skippedFiles(): number {
    return this.skipped;
  }

  /** For the loader: one session file could not be read, so its prompts are missing. */
  noteSkippedFile(): void {
    this.skipped++;
  }

  get loaded(): boolean {
    return this.state === "loaded";
  }

  get loading(): boolean {
    return this.state === "loading";
  }

  /** Starts the load if it has not started; resolves when it has finished. Never rejects. */
  load(): Promise<void> {
    this.completion ??= this.runLoad();
    return this.completion;
  }

  /**
   * Ends the store's work: aborts a running load and drops the listeners. For a
   * store whose session is over (a new session started, or pi shut down).
   */
  dispose(): void {
    this.disposed = true;
    this.controller.abort();
    this.listeners.clear();
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
  }

  /**
   * Calls `listener` (throttled) when entries arrive during a load, and once
   * more when it ends. A listener that throws is ignored. Returns an unsubscribe.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async runLoad(): Promise<void> {
    this.state = "loading";
    let failure: unknown;
    let failed = false;
    // Search-only, so nothing that waits on the load (Up/Down) may wait on it. It lands whenever it is
    // ready and tells subscribers; a failure is silent by design (absent source) and never fails the load.
    void this.importer?.(this, this.controller.signal)
      .catch(() => {})
      .then(() => this.scheduleNotify());
    try {
      await this.loader(this, this.controller.signal);
    } catch (error) {
      // A failed scan leaves whatever was read; history stays usable.
      failed = true;
      failure = error;
    }
    // Only now can "already stored?" be answered for prompts pi handed the editor.
    for (const { text, timestamp } of this.pending) {
      if (!this.has(text)) this.add(text, timestamp);
    }
    this.pending = [];
    this.state = "loaded";
    if (!this.disposed) this.reportProblem(failed, failure);
    this.notify();
  }

  private reportProblem(failed: boolean, failure: unknown): void {
    let message: string | undefined;
    if (failed) {
      const cause = failure instanceof Error ? failure.message : String(failure);
      message = `prompt-history: loading history failed (${cause}). History shows the prompts read before the failure; start a new session to retry.`;
    } else if (this.skipped > 0) {
      const n = this.skipped;
      message = `prompt-history: skipped ${n} session file${n === 1 ? "" : "s"} that could not be read, so their prompts are missing from history. Check the sessions directory's permissions; the next session retries.`;
    }
    if (!message) return;
    try {
      this.onProblem?.(message);
    } catch {
      // A broken notice must not fail the load.
    }
  }

  private notify(): void {
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // One broken subscriber must not stop the others or fail the load.
      }
    }
  }

  private scheduleNotify(): void {
    if (this.disposed) return;
    this.notifyTimer ??= setTimeout(() => this.notify(), 50);
  }

  /**
   * Records a prompt pi hands the editor. Until the load has finished this only
   * queues it, because pi also replays old prompts on resume/fork and the
   * "already stored?" answer is unknown until the files have been read.
   */
  record(text: string): void {
    // pi replays agent envelopes through addToHistory on resume/fork/tree; the file scan skips them, so the live path must too.
    if (isPelegateEnvelope(text)) return;
    if (this.loaded) {
      if (!this.has(text)) this.add(text);
    } else {
      this.pending.push({ text, timestamp: Date.now() });
    }
  }

  /**
   * Whether the prompt is already stored. Compared without newlines: pi joins a
   * multi-text-block prompt with "" where extractText joins with "\n".
   */
  has(text: string): boolean {
    return this.keys.has(dedupeKey(text));
  }

  add(text: string, timestamp: number = Date.now()): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const existing = this.byText.get(trimmed);
    if (existing) {
      // A later duplicate only ever raises the time; an equal or older one changes nothing.
      if (timestamp > existing.timestamp) {
        this.ascending.splice(this.indexOf(existing), 1);
        existing.timestamp = timestamp;
        this.insertAscending(existing, this.lowerBound(timestamp));
      }
    } else {
      const entry: SearchEntry = { text: trimmed, timestamp, folded: fold(trimmed) };
      this.byText.set(trimmed, entry);
      this.keys.add(dedupeKey(trimmed));
      // After every entry with an equal time, so ties keep arrival order (what a stable sort gave).
      this.insertAscending(entry, this.upperBound(timestamp));
    }

    while (this.ascending.length > MAX_HISTORY) {
      const oldest = this.ascending.shift()!;
      this.byText.delete(oldest.text);
      this.keys.delete(dedupeKey(oldest.text));
    }
    if (this.loading) this.scheduleNotify();
  }

  private insertAscending(entry: SearchEntry, at: number): void {
    if (at === this.ascending.length) this.ascending.push(entry);
    else this.ascending.splice(at, 0, entry);
  }

  /** First index whose timestamp is >= `timestamp` (the array is ascending). */
  private lowerBound(timestamp: number): number {
    let lo = 0;
    let hi = this.ascending.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ascending[mid]!.timestamp < timestamp) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** First index whose timestamp is > `timestamp`. Appending (the usual case) is a single comparison. */
  private upperBound(timestamp: number): number {
    const n = this.ascending.length;
    if (n === 0 || this.ascending[n - 1]!.timestamp <= timestamp) return n;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ascending[mid]!.timestamp <= timestamp) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Position of a stored entry: binary search to its timestamp's run, then identity within the run. */
  private indexOf(entry: SearchEntry): number {
    for (let i = this.lowerBound(entry.timestamp); i < this.ascending.length; i++) {
      if (this.ascending[i] === entry) return i;
    }
    throw new Error("prompt-history: internal error, a stored entry is missing from the ordered list");
  }

  /** For an import source: a prompt typed elsewhere. Search-only; the latest time wins. */
  addImported(text: string, timestamp: number = 0): void {
    const trimmed = text.trim();
    if (!trimmed || this.disposed || isPelegateEnvelope(trimmed)) return;
    const existing = this.imported.get(trimmed);
    if (existing) {
      if (timestamp > existing.timestamp) existing.timestamp = timestamp;
    } else {
      this.imported.set(trimmed, { text: trimmed, timestamp, folded: fold(trimmed), source: "claude" });
    }
    // Also after the pi load ended: an import that lands late must reach an open search.
    this.scheduleNotify();
  }

  /**
   * Newest → oldest for search: the pi prompts plus the imported ones, minus any
   * imported prompt that a pi prompt already holds (the pi entry wins, so a
   * recalled prompt is listed once and unmarked).
   */
  searchEntriesDescending(): SearchEntry[] {
    const pi = this.entriesDescending();
    if (this.imported.size === 0) return pi;
    const foreign = [...this.imported.values()]
      .filter((e) => !this.keys.has(dedupeKey(e.text)))
      .sort((a, b) => b.timestamp - a.timestamp);
    const merged: SearchEntry[] = [];
    let i = 0;
    let j = 0;
    while (i < pi.length || j < foreign.length) {
      // On a tie the pi prompt comes first.
      if (j >= foreign.length || (i < pi.length && pi[i]!.timestamp >= foreign[j]!.timestamp)) merged.push(pi[i++]!);
      else merged.push(foreign[j++]!);
    }
    return merged;
  }

  /** Newest → oldest (for display and navigation). Pi prompts only. */
  entriesDescending(): SearchEntry[] {
    return [...this.ascending].reverse();
  }
}
