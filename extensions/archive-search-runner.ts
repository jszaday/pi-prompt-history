/**
 * Drives a resumable archive search (history-archive.ts) for the search overlay:
 * one step per tick, yielding to input between steps, until the search is
 * complete or a newer one replaces it. No pi imports, so it is testable alone.
 */

import type { ArchiveHit, ArchiveSearchStep } from "./history-archive.ts";

export interface SearchListener {
  /** Rows in order after every earlier call's; called for the first step too, before `start` returns. */
  onRows(hits: ArchiveHit[]): void;
  /** The search is complete, or paused at its limit (`last.more` then resumes it); not called for one that was cancelled. */
  onDone(last: ArchiveSearchStep): void;
}

export class ArchiveSearchRunner {
  private current: ArchiveSearchStep | undefined;
  private generation = 0;
  private readonly schedule: (run: () => void) => void;
  private readonly budgetMs: number | undefined;

  /**
   * @param schedule Runs the next step on a later tick; the default, setImmediate, lets pending input run first.
   * @param budgetMs Each later step's budget (tests); the default is the archive's.
   */
  constructor(schedule: (run: () => void) => void = (run) => void setImmediate(run), budgetMs?: number) {
    this.schedule = schedule;
    this.budgetMs = budgetMs;
  }

  /** Whether a search is still running. */
  get searching(): boolean {
    return this.current !== undefined;
  }

  /** Replaces any running search with `first` (a search's first step) and runs it to completion. */
  start(first: ArchiveSearchStep, listener: SearchListener): void {
    this.cancel();
    const generation = this.generation;
    const take = (step: ArchiveSearchStep) => {
      if (step.hits.length > 0) listener.onRows(step.hits);
      if (generation !== this.generation) return;
      if (!step.next) {
        this.current = undefined;
        listener.onDone(step);
        return;
      }
      this.current = step;
      const next = step.next;
      this.schedule(() => {
        if (generation === this.generation) take(next(this.budgetMs));
      });
    };
    take(first);
  }

  /** Stops the running search, if any; its listener hears nothing more. */
  cancel(): void {
    this.generation++;
    this.current?.cancel();
    this.current = undefined;
  }
}
