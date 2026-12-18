/**
 * The overlay's side of the archive search (prompt-history.ts), kept free of pi so it can be
 * tested: which matches to skip and where to start. The capped store's dedupe keys skip archive
 * matches already listed; building them is a pass over up to MAX_HISTORY prompts, so they are
 * built on the first lookup, which only an archive search makes, and dropped when the store
 * changes. No pi imports.
 */

import { ArchiveSearchRunner } from "./archive-search-runner.ts";
import { ARCHIVE_RESULT_LIMIT, type ArchiveHit, type PromptArchive } from "./history-archive.ts";
import { dedupeKey } from "./history-store.ts";

export class KnownTexts {
  private keys: Set<string> | undefined;
  private readonly entries: () => readonly { text: string }[];

  /** @param entries The prompts already listed, read when the keys are next built. */
  constructor(entries: () => readonly { text: string }[]) {
    this.entries = entries;
  }

  /** Whether the keys are built (tests). */
  get built(): boolean {
    return this.keys !== undefined;
  }

  /** Drops the keys; the next lookup rebuilds them from the current entries. */
  reset(): void {
    this.keys = undefined;
  }

  has(text: string): boolean {
    this.keys ??= new Set(this.entries().map((e) => dedupeKey(e.text)));
    return this.keys.has(dedupeKey(text));
  }
}

/** Lists archive matches after the capped ones, one search at a time. */
export class ArchiveLister {
  readonly known: KnownTexts;
  private readonly runner: ArchiveSearchRunner;
  /** Once the store is loaded it holds every prompt newer than its oldest, so archive matches start there. */
  private oldest: number | undefined;

  constructor(entries: () => readonly { text: string }[], runner: ArchiveSearchRunner = new ArchiveSearchRunner()) {
    this.known = new KnownTexts(entries);
    this.runner = runner;
  }

  get searching(): boolean {
    return this.runner.searching;
  }

  /** The store changed: its keys are rebuilt on the next lookup, and `oldest` is its oldest time once loaded. */
  refresh(oldest: number | undefined): void {
    this.known.reset();
    this.oldest = oldest;
  }

  /**
   * Cancels the running search and starts one for `query`: its first step now, the rest on later
   * ticks. Nothing without an archive or for a blank query.
   */
  start(query: string, archive: PromptArchive | undefined, handlers: { onRows: (hits: ArchiveHit[]) => void; onDone: () => void }): void {
    this.runner.cancel();
    if (!archive || !query.trim()) return;
    this.runner.start(
      archive.search(query, ARCHIVE_RESULT_LIMIT, (text) => this.known.has(text), this.oldest),
      handlers,
    );
  }

  cancel(): void {
    this.runner.cancel();
  }
}
