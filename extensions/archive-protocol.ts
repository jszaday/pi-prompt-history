/**
 * Messages between the archive (history-archive.ts, main thread) and its worker
 * (archive-worker.ts). Types only.
 */

export type ToWorker =
  | { type: "fill"; id: number; root: string; files: string[]; walkComplete: boolean; observe: boolean }
  | { type: "stop"; id: number }
  /** Lets an observed fill go on after a "slice" or "delete" message. */
  | { type: "ack" }
  /** Finishes the current slice, closes the connection and ends the worker. */
  | { type: "close" };

export type ToMain =
  | { type: "ready" }
  /** The archive could not be opened; a "problem" message said why. */
  | { type: "failed" }
  | { type: "problem"; message: string }
  /** Sent only for fills started with `observe`; the worker waits for an "ack". */
  | { type: "slice" | "delete"; id: number; rows: number }
  | { type: "done"; id: number };
