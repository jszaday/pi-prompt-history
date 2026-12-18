import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ArchiveSearchRunner } from "../extensions/archive-search-runner.ts";
import { type ArchiveHit, defaultArchivePath, openArchive, type PromptArchive } from "../extensions/history-archive.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-runner-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1);
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
const OLD = Math.floor(Date.now() / 1000) - 3600;

async function archiveOf(name: string, prompts: [string, number][]): Promise<PromptArchive> {
  const dir = join(root, name, "sessions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "a.jsonl");
  writeFileSync(file, prompts.map(([t, ms]) => rec(t, ms) + "\n").join(""));
  utimesSync(file, OLD, OLD);
  const archive = await openArchive(defaultArchivePath(dir));
  assert.ok(archive);
  await archive.fill(dir, await collectSessionFiles(dir));
  return archive;
}

/** Runs a search to completion through a runner whose later steps have no budget (one row each). */
function runToEnd(runner: ArchiveSearchRunner, archive: PromptArchive, query: string, budgetMs: number): Promise<{ rows: ArchiveHit[]; calls: number }> {
  return new Promise((resolve) => {
    const rows: ArchiveHit[] = [];
    let calls = 0;
    runner.start(archive.search(query, 1000, () => false, undefined, budgetMs), {
      onRows: (hits) => {
        calls++;
        rows.push(...hits);
      },
      onDone: () => resolve({ rows, calls }),
    });
  });
}

test("a search whose budget runs out completes over several ticks with exactly the rows of an uncut search", async () => {
  const prompts: [string, number][] = Array.from({ length: 60 }, (_, i) => ["tick prompt " + i, (i * 7919) % 60]);
  prompts.push(["tick prompt 3", 100]);
  const archive = await archiveOf("ticks", prompts);
  try {
    const uncut = archive.search("tick prompt", 1000, () => false, undefined, Infinity);
    assert.equal(uncut.next, undefined, "an unlimited search is complete in one step");
    assert.equal(uncut.hits.length, 60, "each text once");
    const { rows, calls } = await runToEnd(new ArchiveSearchRunner(undefined, 0), archive, "tick prompt", 0);
    assert.ok(calls > 10, "spread over many ticks: " + calls);
    assert.deepEqual(rows, uncut.hits);
  } finally {
    await archive.close();
  }
});

test("starting a new search cancels the running one: it reports nothing more", async () => {
  const archive = await archiveOf("cancel", Array.from({ length: 40 }, (_, i): [string, number] => ["cancel prompt " + i, i]));
  try {
    const runner = new ArchiveSearchRunner(undefined, 0);
    let stale = 0;
    let staleDone = false;
    runner.start(archive.search("cancel prompt", 1000, () => false, undefined, 0), {
      onRows: () => stale++,
      onDone: () => (staleDone = true),
    });
    assert.equal(runner.searching, true);
    const before = stale;
    const fresh = await runToEnd(runner, archive, "prompt 3", 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stale, before, "the old search delivered nothing after the new one started");
    assert.equal(staleDone, false);
    assert.deepEqual(fresh.rows, archive.search("prompt 3", 1000, () => false, undefined, Infinity).hits);
    assert.equal(fresh.rows.length, 11);
    assert.equal(runner.searching, false);
    runner.start(archive.search("cancel prompt", 1000, () => false, undefined, 0), { onRows: () => stale++, onDone: () => (staleDone = true) });
    runner.cancel();
    const after = stale;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stale, after, "cancel stops it too");
    assert.equal(staleDone, false);
  } finally {
    await archive.close();
  }
});
