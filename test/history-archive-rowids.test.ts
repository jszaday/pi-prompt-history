import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultArchivePath, openArchive, type PromptArchive } from "../extensions/history-archive.ts";

// Time-encoded rowids: rowid = whole seconds x 64 + slot (archive-writer.ts), so FTS5 lists matches
// newest first straight from its index and a search reads no match it does not list.

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-rowids-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1); // a whole second
const SECOND = EPOCH / 1000;
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms + text.length, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
const OLD = Math.floor(Date.now() / 1000) - 3600;

let counter = 0;
function fixture(): { dir: string; db: string } {
  const dir = join(root, "case" + counter++, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, db: defaultArchivePath(dir) };
}

function session(dir: string, name: string, lines: string[]): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file, lines.map((l) => l + "\n").join(""));
  utimesSync(file, OLD, OLD);
  return file;
}

async function opened(path: string): Promise<PromptArchive> {
  const archive = await openArchive(path);
  assert.ok(archive);
  return archive;
}

const texts = (archive: PromptArchive, query: string, notAfter?: number) => archive.search(query, Number.MAX_SAFE_INTEGER, () => false, notAfter, Infinity).hits.map((h) => h.text);

function rowids(db: string): { id: number; ts: number }[] {
  const raw = new DatabaseSync(db, { readOnly: true });
  try {
    return (raw.prepare("SELECT id, ts FROM rows ORDER BY id").all() as { id: number; ts: number }[]).map((r) => ({ id: r.id, ts: r.ts }));
  } finally {
    raw.close();
  }
}

test("a row's id is its whole second times 64 plus the next slot of that second, in arrival order", async () => {
  const { dir, db } = fixture();
  // Arrival order within second 2 is 2900 then 2100 (file order), not millisecond order.
  const a = session(dir, "a", [rec("slot one", 1000), rec("slot two", 2900), rec("slot three", 2100)]);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a]);
  } finally {
    await archive.close();
  }
  assert.deepEqual(rowids(db), [
    { id: (SECOND + 1) * 64, ts: EPOCH + 1000 },
    { id: (SECOND + 2) * 64, ts: EPOCH + 2900 },
    { id: (SECOND + 2) * 64 + 1, ts: EPOCH + 2100 },
  ]);
});

test("within one second, matches are listed latest-archived first whatever their milliseconds; across seconds, newest first", async () => {
  const { dir, db } = fixture();
  const a = session(dir, "a", [rec("tick a early", 5100), rec("tick a late", 5900)]);
  const b = session(dir, "b", [rec("tick b middle", 5500), rec("tick b next second", 6000), rec("tick b before", 4999)]);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a]);
    await archive.fill(dir, [a, b]);
    assert.deepEqual(texts(archive, "tick"), ["tick b next second", "tick b middle", "tick a late", "tick a early", "tick b before"]);
    const hits = archive.search("tick", 10, () => false, undefined, Infinity).hits;
    assert.equal(hits[1].timestamp, EPOCH + 5500, "the exact time is kept");
  } finally {
    await archive.close();
  }
});

test("more than 64 prompts in one second spill into the next second's slots: unique ids, order kept for in-order arrival", async () => {
  const { dir, db } = fixture();
  const burst = Array.from({ length: 70 }, (_, i) => rec("burst " + String(i).padStart(2, "0"), 3000 + (i % 1000)));
  const a = session(dir, "a", [rec("burst before", 2000), ...burst]);
  const b = session(dir, "b", [rec("burst after", 4000)]);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a]);
    await archive.fill(dir, [a, b]);
    const ids = rowids(db).map((r) => r.id);
    assert.equal(new Set(ids).size, 72);
    // Slots 0-63 of second 3 hold the first 64; the other 6 take second 4's slots 0-5, so "burst after" gets slot 6.
    assert.deepEqual(rowids(db).filter((r) => r.ts === EPOCH + 4000).map((r) => r.id), [(SECOND + 4) * 64 + 6]);
    const expected = ["burst after", ...Array.from({ length: 70 }, (_, i) => "burst " + String(69 - i).padStart(2, "0")), "burst before"];
    assert.deepEqual(texts(archive, "burst"), expected);
    // notAfter inside the full second still reaches the rows that spilled past it.
    assert.deepEqual(texts(archive, "burst", EPOCH + 3500), expected.slice(1));
  } finally {
    await archive.close();
  }
});

test("a full second whose next second is full too keeps spilling forward, with unique ids in arrival order", async () => {
  const { dir, db } = fixture();
  const lines = Array.from({ length: 200 }, (_, i) => rec("flood " + String(i).padStart(3, "0"), 7000));
  const a = session(dir, "a", lines);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a]);
    const ids = rowids(db).map((r) => r.id);
    assert.equal(new Set(ids).size, 200);
    assert.deepEqual(ids, Array.from({ length: 200 }, (_, i) => (SECOND + 7) * 64 + i));
    assert.deepEqual(texts(archive, "flood"), Array.from({ length: 200 }, (_, i) => "flood " + String(199 - i).padStart(3, "0")));
  } finally {
    await archive.close();
  }
});

test("the first step lists the newest match at once, without reading the older matches first", async () => {
  const { dir, db } = fixture();
  const a = session(dir, "a", Array.from({ length: 500 }, (_, i) => rec("stream " + i, i * 1000)));
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a]);
    const step = archive.search("stream", 200, () => false, undefined, 0);
    assert.deepEqual(step.hits.map((h) => h.text), ["stream 499"]);
    step.cancel();
  } finally {
    await archive.close();
  }
});
