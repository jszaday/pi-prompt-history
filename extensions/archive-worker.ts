/**
 * The archive worker's entry (history-archive.ts starts it): owns the archive's
 * write connection and runs every fill, prune and checkpoint off pi's main
 * thread. Messages are typed in archive-protocol.ts. No pi imports.
 */

import { parentPort, workerData } from "node:worker_threads";
import type { ToMain, ToWorker } from "./archive-protocol.ts";
import { causeOf, importSqliteQuietly, isCorrupt, openWritable, recoverCorrupt, unavailableNotice } from "./archive-sqlite.ts";
import { ArchiveWriter } from "./archive-writer.ts";
import { statSync } from "node:fs";

const port = parentPort!;
const { path } = workerData as { path: string };
const post = (message: ToMain) => port.postMessage(message);
const say = (message: string) => post({ type: "problem", message });

interface Job {
  id: number;
  root: string;
  files: string[];
  walkComplete: boolean;
  observe: boolean;
}

const queue: Job[] = [];
const stopped = new Set<number>();
let closing = false;
let running = false;
let writer: ArchiveWriter | undefined;
let ino = 0;
/** Resolves the slice observer's wait for the main thread's acknowledgement. */
let release: (() => void) | undefined;
const reported = new Set<string>();
/** A blocked checkpoint is retried after this long, until it completes or the archive closes (a search's open snapshot, or another process's reader, can hold it off for a while). */
const CHECKPOINT_RETRY_MS = 1000;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Checkpoints if a delete left the archive dirty; while a reader blocks that, tries again later. */
function checkpoint(): void {
  if (retry) clearTimeout(retry);
  retry = undefined;
  if (!writer || closing || writer.checkpointIfDirty()) return;
  retry = setTimeout(() => {
    retry = undefined;
    if (running) return; // The running fill checkpoints when it ends.
    try {
      checkpoint();
    } catch (error) {
      fault(error);
    }
  }, CHECKPOINT_RETRY_MS);
}

port.on("message", (message: ToWorker) => {
  if (message.type === "fill") {
    queue.push({ id: message.id, root: message.root, files: message.files, walkComplete: message.walkComplete, observe: message.observe });
    void drain();
  } else if (message.type === "stop") {
    stopped.add(message.id);
  } else if (message.type === "ack") {
    release?.();
  } else if (message.type === "close") {
    closing = true;
    release?.();
    void drain();
  }
});

/** Posts an observed slice and waits for the main thread to acknowledge it. */
const observed = (id: number, type: "slice" | "delete") => (rows: number) =>
  new Promise<void>((resolve) => {
    release = () => {
      release = undefined;
      resolve();
    };
    post({ type, id, rows });
  });

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  while (queue.length > 0 && !closing && writer) {
    const job = queue.shift()!;
    try {
      await writer.fill(job.root, job.files, {
        stop: () => closing || stopped.has(job.id),
        walkComplete: job.walkComplete,
        onSlice: job.observe ? observed(job.id, "slice") : undefined,
        onDelete: job.observe ? observed(job.id, "delete") : undefined,
        onBadTime: (file) => {
          if (reported.has("time")) return;
          reported.add("time");
          say("prompt-history: skipped a prompt in " + file + " whose timestamp is past the year 275760 (probably not in milliseconds), so it cannot be searched in the archive; others with such timestamps are skipped without a further notice. Correct the timestamp in the session file to have it archived.");
        },
      });
      checkpoint();
    } catch (error) {
      fault(error);
    }
    stopped.delete(job.id);
    post({ type: "done", id: job.id });
  }
  running = false;
  if (closing) finish();
}

/** A corrupt archive is closed and deleted (it is rebuilt next time); anything else is reported once. */
function fault(error: unknown): void {
  if (isCorrupt(error)) {
    closing = true;
    try {
      writer?.close();
      writer = undefined;
      recoverCorrupt(path, error, say, ino);
    } catch {
      // Could not delete it; the next open finds it corrupt again and retries.
    }
    return;
  }
  if (reported.has("update")) return;
  reported.add("update");
  say("prompt-history: the search archive at " + path + " failed while updating (" + causeOf(error) + "). Search still covers what it holds; the next session retries the update.");
}

function finish(): void {
  if (retry) clearTimeout(retry);
  retry = undefined;
  for (const job of queue.splice(0)) post({ type: "done", id: job.id });
  try {
    writer?.close();
  } catch {
    // Already closed.
  }
  writer = undefined;
  port.close();
}

try {
  const sqlite = await importSqliteQuietly();
  const db = openWritable(sqlite, path, say);
  if (db) {
    writer = new ArchiveWriter(db);
    ino = statSync(path).ino;
    try {
      // A delete an earlier process committed but never checkpointed leaves its text in the -wal.
      checkpoint();
    } catch (error) {
      fault(error);
    }
    post(writer ? { type: "ready" } : { type: "failed" });
    if (!writer) port.close();
  } else {
    post({ type: "failed" });
    port.close();
  }
} catch (error) {
  // Only the import can throw here: openWritable reports its own failures.
  say(unavailableNotice(error));
  post({ type: "failed" });
  port.close();
}
