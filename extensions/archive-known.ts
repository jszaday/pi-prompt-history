/**
 * The overlay's side of the archive search (prompt-history.ts), kept free of pi so it can be
 * tested: which matches to skip and where to start. Archive matches already listed are skipped:
 * the store's own prompts by the store's dedupe index (kept as prompts arrive, so no pass over up
 * to MAX_HISTORY prompts lands on a keystroke), imported prompts by keys built here, once per
 * entry, on a tick after the store changes. No pi imports.
 */

import { ArchiveSearchRunner } from "./archive-search-runner.ts";
import type { ArchiveHit, ArchiveSearchStep, PromptArchive } from "./history-archive.ts";
import { dedupeKey } from "./history-store.ts";

/** The prompts the overlay lists, as the archive search needs them. */
export interface ListedTexts {
  /** Whether the store holds the prompt, by its dedupe key (PromptHistoryStore.has). */
  stored(text: string): boolean;
  /** The imported prompts listed (from another tool). Entries are only ever added, never removed. */
  imported(): readonly { text: string }[];
}

export class KnownTexts {
  private readonly keys = new Set<string>();
  /** Imported entries already keyed, so a sync keys only new ones. */
  private readonly keyed = new WeakSet<object>();
  private stale = true;
  private readonly listed: ListedTexts;

  constructor(listed: ListedTexts) {
    this.listed = listed;
  }

  /** Whether the imported keys are up to date (tests). */
  get built(): boolean {
    return !this.stale;
  }

  /** Marks the imported keys out of date; the next sync or lookup adds keys for new entries. */
  reset(): void {
    this.stale = true;
  }

  /** Keys imported entries not keyed yet. Keys are never dropped: an imported entry stays listed or is held by the store. */
  sync(): void {
    if (!this.stale) return;
    this.stale = false;
    for (const entry of this.listed.imported()) {
      if (this.keyed.has(entry)) continue;
      this.keyed.add(entry);
      this.keys.add(dedupeKey(entry.text));
    }
  }

  has(text: string): boolean {
    if (this.listed.stored(text)) return true;
    this.sync();
    return this.keys.has(dedupeKey(text));
  }
}

/** Archive matches listed per page: few enough that reading their full text stays within a frame at 8.2 GB (design-search-index.md, step 7). */
export const ARCHIVE_PAGE_SIZE = 20;
/** The next page is fetched once the selection is this many rows or fewer from the end of the list, so it is there before the selection reaches the end. */
export const ARCHIVE_PREFETCH_ROWS = 10;

export interface ListListener {
  /** Rows to append, in order after every earlier call's. */
  onRows(hits: ArchiveHit[]): void;
  /** A page has been fetched (or the search ended); `hasMore` may have changed. */
  onDone(): void;
}

/**
 * Lists archive matches after the capped ones, a page at a time, one search at a time. Each page
 * is fetched one row past its end, and that row held back, so `hasMore` is exact: true only when
 * another match exists. The first page starts on the caller's tick (its first step is budgeted);
 * later pages start on a later tick, when `near` reports the selection close to the end.
 */
export class ArchiveLister {
  readonly known: KnownTexts;
  private readonly runner: ArchiveSearchRunner;
  private readonly schedule: (run: () => void) => void;
  private readonly budgetMs: number | undefined;
  /** Once the store is loaded it holds every prompt newer than its oldest, so archive matches start there. */
  private oldest: number | undefined;
  private listener: ListListener | undefined;
  /** The step at which the search paused, full page in hand; its `more` fetches the next page. */
  private paused: ArchiveSearchStep | undefined;
  /** The row past the current page's end, listed first by the next page. */
  private held: ArchiveHit[] = [];
  /** Rows the current page may still list. */
  private room = 0;
  private fetchScheduled = false;
  private syncScheduled = false;
  private generation = 0;

  /**
   * @param schedule Runs a page fetch, or the imported keys' sync, on a later tick (tests pass a manual one).
   * @param budgetMs Each first step's budget (tests); the default is the archive's.
   */
  constructor(
    listed: ListedTexts,
    runner: ArchiveSearchRunner = new ArchiveSearchRunner(),
    schedule: (run: () => void) => void = (run) => void setImmediate(run),
    budgetMs?: number,
  ) {
    this.known = new KnownTexts(listed);
    this.runner = runner;
    this.schedule = schedule;
    this.budgetMs = budgetMs;
  }

  /** Whether a page is being fetched (or about to be). */
  get searching(): boolean {
    return this.runner.searching || this.fetchScheduled;
  }

  /** Whether the archive holds more matches than are listed. */
  get hasMore(): boolean {
    return this.held.length > 0;
  }

  /** The store changed: its keys are rebuilt on the next lookup, and `oldest` is its oldest time once loaded. */
  refresh(oldest: number | undefined, archived: boolean): void {
    this.known.reset();
    this.oldest = oldest;
    // Off the notifying call, and once for a burst of notifications while history loads.
    if (archived && !this.syncScheduled) {
      this.syncScheduled = true;
      this.schedule(() => {
        this.syncScheduled = false;
        this.known.sync();
      });
    }
  }

  /**
   * Cancels the running search and starts one for `query`, listing its first page: the first step now,
   * the rest on later ticks. Nothing without an archive or for a blank query.
   */
  start(query: string, archive: PromptArchive | undefined, listener: ListListener): void {
    this.cancel();
    if (!archive || !query.trim()) return;
    this.listener = listener;
    this.room = ARCHIVE_PAGE_SIZE;
    this.run(archive.page(query, ARCHIVE_PAGE_SIZE + 1, (text) => this.known.has(text), this.oldest, this.budgetMs));
  }

  /** The selection is `rowsFromEnd` rows above the list's last row: fetches the next page on a later tick when that is within ARCHIVE_PREFETCH_ROWS. */
  near(rowsFromEnd: number): void {
    if (rowsFromEnd > ARCHIVE_PREFETCH_ROWS || !this.hasMore || this.searching) return;
    const generation = this.generation;
    this.fetchScheduled = true;
    this.schedule(() => {
      if (generation !== this.generation) return;
      this.fetchScheduled = false;
      this.nextPage();
    });
  }

  /** Stops any page in flight and drops the search; its listener hears nothing more. */
  cancel(): void {
    this.generation++;
    this.runner.cancel();
    this.paused?.cancel();
    this.paused = undefined;
    this.held = [];
    this.fetchScheduled = false;
    this.listener = undefined;
  }

  private nextPage(): void {
    const paused = this.paused;
    this.paused = undefined;
    this.room = ARCHIVE_PAGE_SIZE;
    this.take(this.held.splice(0));
    if (paused?.more) this.run(paused.more(ARCHIVE_PAGE_SIZE, this.budgetMs));
    else this.listener?.onDone();
  }

  private run(first: ArchiveSearchStep): void {
    const generation = this.generation;
    this.runner.start(first, {
      onRows: (hits) => {
        this.take(hits);
      },
      onDone: (last) => {
        if (generation !== this.generation) return;
        this.paused = last.more ? last : undefined;
        this.listener?.onDone();
      },
    });
  }

  /** Lists rows up to the page's room and holds the rest back for the next page. */
  private take(hits: ArchiveHit[]): void {
    const listed = hits.slice(0, this.room);
    this.room -= listed.length;
    this.held.push(...hits.slice(listed.length));
    if (listed.length > 0) this.listener?.onRows(listed);
  }
}
