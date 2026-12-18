import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ARCHIVE_PAGE_SIZE, ARCHIVE_PREFETCH_ROWS, ArchiveLister } from "../extensions/archive-known.ts";
import { ArchiveSearchRunner } from "../extensions/archive-search-runner.ts";
import { type ArchiveHit, defaultArchivePath, openArchive, type PromptArchive } from "../extensions/history-archive.ts";
import { dedupeKey } from "../extensions/history-store.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

// The overlay lists archive matches a page at a time (ARCHIVE_PAGE_SIZE), fetching the next page
// off the keystroke path once the selection comes within ARCHIVE_PREFETCH_ROWS of the list's end.

const root = mkdtempSync(join(tmpdir(), "prompt-history-paging-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1);
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms + "-" + text.length, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
const OLD = Math.floor(Date.now() / 1000) - 3600;
let counter = 0;
/** The database path of the archive archiveOf built last. */
let lastDb = "";

async function archiveOf(prompts: [string, number][]): Promise<PromptArchive> {
  const dir = join(root, "case" + counter++, "sessions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "a.jsonl");
  writeFileSync(file, prompts.map(([t, ms]) => rec(t, ms) + "\n").join(""));
  utimesSync(file, OLD, OLD);
  lastDb = defaultArchivePath(dir);
  const archive = await openArchive(lastDb);
  assert.ok(archive);
  await archive.fill(dir, await collectSessionFiles(dir));
  return archive;
}

/** A schedule the test runs by hand, so "later ticks" are explicit. */
function manual(): { schedule: (run: () => void) => void; drain: () => number; pending: () => number; one: () => void } {
  const queue: (() => void)[] = [];
  return {
    schedule: (run) => void queue.push(run),
    drain: () => {
      let ran = 0;
      while (queue.length > 0 && ran < 100_000) {
        queue.shift()!();
        ran++;
      }
      return ran;
    },
    pending: () => queue.length,
    one: () => queue.shift()?.(),
  };
}

interface Listed {
  rows: ArchiveHit[];
  done: number;
}

/** A lister whose search steps one row at a time (budget 0) on a manual schedule. */
function lister(entries: { text: string }[] = []) {
  const ticks = manual();
  const l = new ArchiveLister({ stored: (text) => entries.some((e) => dedupeKey(e.text) === dedupeKey(text)), imported: () => [] }, new ArchiveSearchRunner(ticks.schedule, 0), ticks.schedule, 0);
  const listed: Listed = { rows: [], done: 0 };
  const listener = { onRows: (hits: ArchiveHit[]) => listed.rows.push(...hits), onDone: () => listed.done++ };
  return { l, ticks, listed, listener };
}

// Same-second runs (several prompts at 5000-5999 ms) straddle the page boundaries; "page known 30"
// is in the store and would otherwise be listed at row 20, right on the first boundary.
const prompts: [string, number][] = Array.from({ length: 70 }, (_, i) => ["page row " + String(i).padStart(2, "0"), 100_000 - Math.floor(i / 7) * 1000 - (i % 7)]);
const storeHolds = { text: "page row 20" };

test("pages concatenate to exactly one uncut search, in order, with no duplicates and the store's entries skipped", async () => {
  const archive = await archiveOf(prompts);
  try {
    const uncut = archive.search("page row", 1000, (t) => t === storeHolds.text, undefined, Infinity).hits;
    assert.equal(uncut.length, 69);
    const { l, ticks, listed, listener } = lister([storeHolds]);
    l.start("page row", archive, listener);
    ticks.drain();
    assert.equal(listed.rows.length, ARCHIVE_PAGE_SIZE, "one page");
    assert.equal(l.hasMore, true);
    for (let page = 0; page < 10 && l.hasMore; page++) {
      l.near(0);
      ticks.drain();
    }
    assert.equal(l.hasMore, false);
    assert.deepEqual(listed.rows.map((h) => h.text), uncut.map((h) => h.text));
    assert.equal(new Set(listed.rows.map((h) => h.text)).size, listed.rows.length);
    assert.ok(!listed.rows.some((h) => h.text === storeHolds.text));
  } finally {
    await archive.close();
  }
});

test("prefetch starts only once the selection is within the threshold of the end, and never on the caller's tick", async () => {
  const archive = await archiveOf(prompts);
  try {
    const { l, ticks, listed, listener } = lister();
    l.start("page row", archive, listener);
    ticks.drain();
    assert.equal(listed.rows.length, ARCHIVE_PAGE_SIZE);
    l.near(ARCHIVE_PREFETCH_ROWS + 1);
    assert.equal(ticks.pending(), 0, "far from the end: no fetch");
    assert.ok(ARCHIVE_PREFETCH_ROWS >= 3, "prefetch several rows ahead");
    l.near(ARCHIVE_PREFETCH_ROWS);
    assert.equal(listed.rows.length, ARCHIVE_PAGE_SIZE, "nothing fetched on the caller's tick");
    assert.equal(l.searching, true, "a fetch is under way");
    l.near(ARCHIVE_PREFETCH_ROWS - 1);
    ticks.drain();
    assert.equal(listed.rows.length, 2 * ARCHIVE_PAGE_SIZE, "one page, though near() was called twice");
  } finally {
    await archive.close();
  }
});

test("a new query or a cancel during a page fetch stops it: no rows arrive late", async () => {
  const archive = await archiveOf(prompts);
  try {
    const { l, ticks, listed, listener } = lister();
    l.start("page row", archive, listener);
    ticks.drain();
    l.near(0);
    ticks.one(); // the page fetch starts (one row per tick)
    ticks.one();
    assert.equal(l.searching, true, "mid-page");
    const before = listed.rows.length;
    assert.ok(before > ARCHIVE_PAGE_SIZE && before < 2 * ARCHIVE_PAGE_SIZE, String(before));
    const second: ArchiveHit[] = [];
    l.start("page row 0", archive, { onRows: (hits) => second.push(...hits), onDone: () => {} });
    ticks.drain();
    assert.equal(listed.rows.length, before, "the old listener hears nothing more");
    const expected = archive.search("page row 0", ARCHIVE_PAGE_SIZE, () => false, undefined, Infinity).hits.map((h) => h.text);
    assert.equal(expected.length, 10);
    assert.deepEqual(second.map((h) => h.text), expected);
    // A fetch queued for the old search never runs for the new one.
    const third: ArchiveHit[] = [];
    let thirdDone = 0;
    const thirdListener = { onRows: (hits: ArchiveHit[]) => third.push(...hits), onDone: () => thirdDone++ };
    l.start("page row", archive, thirdListener);
    ticks.drain();
    l.near(0);
    third.length = 0;
    thirdDone = 0;
    l.start("page row", archive, thirdListener);
    ticks.drain();
    assert.equal(third.length, ARCHIVE_PAGE_SIZE, "one page: the queued fetch was dropped");
    assert.equal(thirdDone, 1, "and it reported nothing");
    l.near(0);
    // A write after the paused search's snapshot: while that snapshot is held, a truncating checkpoint is busy.
    const probe = new DatabaseSync(lastDb);
    try {
      probe.exec("PRAGMA busy_timeout = 0");
      probe.prepare("INSERT INTO meta(key, value) VALUES('probe', '1') ON CONFLICT(key) DO UPDATE SET value = value + 1").run();
      assert.equal((probe.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy, 1, "control: the paused page holds a snapshot");
      l.cancel();
      assert.equal((probe.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy, 0, "cancel released it");
    } finally {
      probe.close();
    }
    const after = second.length;
    ticks.drain();
    assert.equal(second.length, after);
    assert.equal(l.searching, false);
  } finally {
    await archive.close();
  }
});

test("more results are shown as available only while the archive has some: exactly one page leaves none", async () => {
  const archive = await archiveOf(prompts.slice(0, ARCHIVE_PAGE_SIZE));
  try {
    const { l, ticks, listed, listener } = lister();
    l.start("page row", archive, listener);
    ticks.drain();
    assert.equal(listed.rows.length, ARCHIVE_PAGE_SIZE);
    assert.equal(l.hasMore, false, "the page holds every match");
    assert.equal(listed.done, 1);
    l.near(0);
    assert.equal(ticks.pending(), 0, "nothing to fetch");
  } finally {
    await archive.close();
  }
  const bigger = await archiveOf(prompts.slice(0, ARCHIVE_PAGE_SIZE + 1));
  try {
    const { l, ticks, listed, listener } = lister();
    l.start("page row", bigger, listener);
    ticks.drain();
    assert.equal(l.hasMore, true, "one more match exists");
    l.near(0);
    ticks.drain();
    assert.equal(listed.rows.length, ARCHIVE_PAGE_SIZE + 1);
    assert.equal(l.hasMore, false);
  } finally {
    await bigger.close();
  }
});

test("the bench's paged search: a first page of PAGE + 1 rows, then more(PAGE), equals the uncut rows", async () => {
  const archive = await archiveOf(prompts);
  try {
    const uncut = archive.search("page row", 1000, () => false, undefined, Infinity).hits.map((h) => h.text);
    const first = archive.page("page row", ARCHIVE_PAGE_SIZE + 1, () => false, undefined, Infinity);
    assert.equal(first.next, undefined);
    assert.ok(first.more);
    const second = first.more(ARCHIVE_PAGE_SIZE, Infinity);
    assert.deepEqual([...first.hits, ...second.hits].map((h) => h.text), uncut.slice(0, 2 * ARCHIVE_PAGE_SIZE + 1));
    second.cancel();
    const plain = archive.search("page row", ARCHIVE_PAGE_SIZE, () => false, undefined, Infinity);
    assert.equal(plain.more, undefined, "a plain search ends at its limit");
  } finally {
    await archive.close();
  }
});
