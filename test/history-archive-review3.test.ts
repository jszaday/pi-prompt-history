import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ArchiveSearchRunner } from "../extensions/archive-search-runner.ts";
import { archiveFiles, defaultArchivePath, openArchive, type PromptArchive } from "../extensions/history-archive.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

// Second cold review: searches that outlive the archive, rowids reused mid-search, the notAfter
// filter, and checkpoints retried after a reader let go.

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-rv3-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1);
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
const OLD = Math.floor(Date.now() / 1000) - 3600;

let counter = 0;
function fixture(): { dir: string; db: string } {
  const dir = join(root, "case" + counter++, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, db: defaultArchivePath(dir) };
}

/** Writes a session file by renaming a new one over it (a new inode: a replacement). */
function put(dir: string, name: string, lines: string[]): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file + ".tmp", lines.map((l) => l + "\n").join(""));
  renameSync(file + ".tmp", file);
  utimesSync(file, OLD, OLD);
  return file;
}

async function filled(dir: string, db: string): Promise<PromptArchive> {
  const archive = await openArchive(db);
  assert.ok(archive);
  await archive.fill(dir, await collectSessionFiles(dir));
  return archive;
}

test("a search continued after the archive closed ends empty instead of throwing", async () => {
  const { dir, db } = fixture();
  put(dir, "a", Array.from({ length: 50 }, (_, i) => rec("needle " + i, i)));
  const archive = await filled(dir, db);
  let step = archive.search("needle", 200, () => false, undefined, 0);
  assert.ok(step.next, "still in its first phase");
  await archive.close();
  let rows = 0;
  for (let guard = 0; step.next && guard < 1000; guard++) {
    step = step.next(0);
    rows += step.hits.length;
  }
  assert.equal(step.next, undefined);
  assert.equal(rows, 0);
});

test("cancelling a search after the archive closed does not throw, directly or through the runner", async () => {
  const { dir, db } = fixture();
  put(dir, "a", Array.from({ length: 50 }, (_, i) => rec("needle " + i, i)));
  const archive = await filled(dir, db);
  const direct = archive.search("needle", 200, () => false, undefined, 0);
  const runner = new ArchiveSearchRunner(undefined, 0);
  let done = false;
  runner.start(archive.search("needle", 200, () => false, undefined, 0), { onRows: () => {}, onDone: () => (done = true) });
  await archive.close();
  assert.doesNotThrow(() => direct.cancel());
  // The runner's next tick runs a step on the closed archive; an uncaught throw there would fail this test file.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotThrow(() => runner.cancel());
  assert.equal(runner.searching, false);
  assert.equal(done, true, "the search ended (empty) on its own");
});

test("a file replaced while a search is paused never makes it return another prompt's row", async () => {
  const { dir, db } = fixture();
  put(dir, "a", [rec("needle one", 1000), rec("needle two", 2000), rec("needle three", 3000)]);
  const archive = await filled(dir, db);
  try {
    let step = archive.search("needle", 200, () => false, undefined, 0);
    const got = [...step.hits];
    // Two more steps: the first phase has read the matches' rowids and not yet their texts.
    for (let i = 0; i < 2 && step.next; i++) {
      step = step.next(0);
      got.push(...step.hits);
    }
    put(dir, "a", [rec("zzz unrelated alpha", 8000), rec("zzz unrelated beta", 9000), rec("zzz unrelated gamma", 9500)]);
    await archive.fill(dir, await collectSessionFiles(dir));
    while (step.next) {
      step = step.next(0);
      got.push(...step.hits);
    }
    for (const hit of got) assert.match(hit.text, /needle/);
  } finally {
    await archive.close();
  }
});

test("notAfter leaves out archive rows newer than the store's oldest entry", async () => {
  const { dir, db } = fixture();
  put(dir, "a", [rec("cutoff old", 1000), rec("cutoff edge", 5000), rec("cutoff new", 9000)]);
  const archive = await filled(dir, db);
  try {
    const texts = (notAfter?: number) => archive.search("cutoff", 200, () => false, notAfter, Infinity).hits.map((h) => h.text);
    assert.deepEqual(texts(), ["cutoff new", "cutoff edge", "cutoff old"]);
    assert.deepEqual(texts(EPOCH + 5000), ["cutoff edge", "cutoff old"], "inclusive of the cutoff, nothing newer");
  } finally {
    await archive.close();
  }
});

test("a checkpoint blocked by a reader is retried without waiting for the next fill", async () => {
  const { dir, db } = fixture();
  const marker = "rtry" + process.pid + "Kq";
  const gone = put(dir, "gone", [rec("secret " + marker, 1)]);
  put(dir, "kept", [rec("kept", 2)]);
  const archive = await filled(dir, db);
  const onDisk = () => archiveFiles(db).filter((f) => existsSync(f) && readFileSync(f).includes(marker));
  try {
    unlinkSync(gone);
    const reader = new DatabaseSync(db);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM rows").get();
    await archive.fill(dir, await collectSessionFiles(dir));
    assert.ok(onDisk().length > 0, "control: the blocked checkpoint left the text in the -wal");
    reader.exec("COMMIT");
    reader.close();
    for (let i = 0; i < 50 && onDisk().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(onDisk(), []);
  } finally {
    await archive.close();
  }
});
