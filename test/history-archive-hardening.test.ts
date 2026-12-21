import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ARCHIVE_SCHEMA_VERSION, archiveFiles, defaultArchivePath, type FillOptions, openArchive, type PromptArchive } from "../extensions/history-archive.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

// Hardening of the archive after review: result order, bounded search, durable
// checkpoints after deletes, the compare-and-set between processes, sliced deletes and file modes.

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-hard-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1);
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
const OLD = Math.floor(Date.now() / 1000) - 3600;
const age = (file: string) => utimesSync(file, OLD, OLD);

let counter = 0;
function fixture(): { dir: string; db: string } {
  const dir = join(root, "case" + counter++, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, db: defaultArchivePath(dir) };
}

function session(dir: string, name: string, lines: string[]): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file, lines.map((l) => l + "\n").join(""));
  age(file);
  return file;
}

async function opened(path: string): Promise<PromptArchive> {
  const problems: string[] = [];
  const archive = await openArchive(path, { onProblem: (m) => problems.push(m) });
  assert.ok(archive, problems.join(" | "));
  return archive;
}

const fill = async (archive: PromptArchive, dir: string, options: FillOptions = {}) => archive.fill(dir, await collectSessionFiles(dir), options);
const hits = (archive: PromptArchive, query: string) => archive.search(query, Number.MAX_SAFE_INTEGER, () => false, undefined, Infinity).hits;
const onDisk = (db: string, needle: string) => archiveFiles(db).filter((f) => existsSync(f) && readFileSync(f).includes(needle));
const trigrams = (text: string) => Array.from({ length: text.length - 2 }, (_, i) => text.slice(i, i + 3));

test("results are newest first by time, equal times latest-archived first, across a replaced file and an out-of-order fill", async () => {
  const { dir, db } = fixture();
  // Filled in walk order a, b, c, with c holding the oldest prompts and a the newest: rowid order is not time order.
  const a = session(dir, "a", [rec("order newest", 9000), rec("order tie a", 5000)]);
  session(dir, "b", [rec("order tie b", 5000), rec("order middle", 7000)]);
  session(dir, "c", [rec("order oldest", 1000), rec("order early", 2000)]);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a, join(dir, "b.jsonl"), join(dir, "c.jsonl")]);
    assert.deepEqual(hits(archive, "order").map((h) => h.text), ["order newest", "order middle", "order tie b", "order tie a", "order early", "order oldest"]);
    // Replaced: a's rows get new (higher) rowids though their times are old, so its tie now comes first.
    const temp = a + ".tmp";
    writeFileSync(temp, [rec("order newest", 9000), rec("order tie a", 5000), rec("order ancient", 500)].join("\n") + "\n");
    renameSync(temp, a);
    age(a);
    await archive.fill(dir, [a, join(dir, "b.jsonl"), join(dir, "c.jsonl")]);
    const found = hits(archive, "order");
    assert.deepEqual(found.map((h) => h.text), ["order newest", "order middle", "order tie a", "order tie b", "order early", "order oldest", "order ancient"]);
    assert.deepEqual(found.map((h) => h.timestamp), [9000, 7000, 5000, 5000, 2000, 1000, 500].map((ms) => EPOCH + ms));
  } finally {
    await archive.close();
  }
});

test("one search call is bounded in time even when every match is already known", async () => {
  const { dir, db } = fixture();
  session(dir, "a", Array.from({ length: 3000 }, (_, i) => rec("known match " + i, i)));
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    const slowKnown = () => {
      const until = performance.now() + 0.2;
      while (performance.now() < until);
      return true;
    };
    const started = performance.now();
    assert.deepEqual(archive.search("known match", 200, slowKnown).hits, []);
    // 2000 rows (the page cap) at 0.2 ms each would take 400 ms; the time bound stops it far sooner.
    assert.ok(performance.now() - started < 150, "took " + (performance.now() - started) + " ms");
  } finally {
    archive.close();
  }
});

test("an archive of an older schema is rebuilt", async () => {
  const { dir, db } = fixture();
  const raw = new DatabaseSync(db);
  raw.exec("CREATE TABLE rows(id INTEGER PRIMARY KEY, file INTEGER, ts REAL); PRAGMA user_version = " + (ARCHIVE_SCHEMA_VERSION - 1));
  raw.close();
  session(dir, "a", [rec("after rebuild", 1)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.deepEqual(hits(archive, "rebuild").map((h) => h.text), ["after rebuild"]);
  } finally {
    archive.close();
  }
});

test("an archive of schema 5 holding a pre-#38 skill row is rebuilt, dropping the row (#39)", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("current prompt", 1)]);
  const first = await opened(db);
  try {
    await fill(first, dir);
  } finally {
    first.close();
  }
  // What schema 5 held: a skill block's args alone, and an old newline-joined prompt, filed under the session file.
  const raw = new DatabaseSync(db);
  raw.exec("PRAGMA busy_timeout = 5000"); // the first archive's worker may still be closing
  raw.exec("INSERT INTO prompts(rowid, text) VALUES(1, 'stale args only'), (2, 'stale\nnewline joined')");
  raw.exec("INSERT INTO rows(id, file, ts) VALUES(1, 1, 1000), (2, 1, 2000)");
  raw.exec("PRAGMA user_version = 5");
  raw.close();
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.deepEqual(hits(archive, "stale"), [], "the old rows are gone");
    assert.deepEqual(hits(archive, "current").map((h) => h.text), ["current prompt"], "and the files' prompts are archived again");
    assert.equal(archive.count(), 1);
  } finally {
    archive.close();
  }
});

test("a replaced session's old text leaves the -wal file too", async () => {
  const { dir, db } = fixture();
  const marker = "rplc" + process.pid + "Qz";
  const file = session(dir, "a", [rec("old " + marker, 1)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.ok(onDisk(db, marker).length > 0, "control: on disk before");
    const temp = file + ".tmp";
    writeFileSync(temp, rec("replacement text", 2) + "\n");
    renameSync(temp, file);
    age(file);
    await fill(archive, dir);
    assert.deepEqual(hits(archive, "replacement").length, 1);
    assert.deepEqual(onDisk(db, marker), []);
  } finally {
    archive.close();
  }
});

test("a checkpoint blocked by a reader is retried by the next fill, though nothing new was pruned", async () => {
  const { dir, db } = fixture();
  const marker = "blkd" + process.pid + "Wy";
  const gone = session(dir, "gone", [rec("secret " + marker, 1)]);
  session(dir, "kept", [rec("kept", 2)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    unlinkSync(gone);
    const reader = new DatabaseSync(db);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM rows").get();
    try {
      await fill(archive, dir);
    } finally {
      reader.exec("COMMIT");
      reader.close();
    }
    assert.equal(hits(archive, marker).length, 0);
    await fill(archive, dir);
    assert.deepEqual(onDisk(db, marker), []);
  } finally {
    archive.close();
  }
});

test("a delete left in the -wal by an interrupted process is checkpointed when the archive opens", async () => {
  const { dir, db } = fixture();
  const marker = "crsh" + process.pid + "Vx";
  session(dir, "a", [rec("secret " + marker, 1)]);
  const first = await opened(db);
  await fill(first, dir);
  await first.close();
  // A holder keeps the WAL from being checkpointed and removed when the writer closes, as after a crash.
  const holder = new DatabaseSync(db);
  holder.prepare("SELECT count(*) FROM meta").get();
  const writer = new DatabaseSync(db);
  writer.exec("PRAGMA secure_delete = ON; PRAGMA wal_autocheckpoint = 0");
  writer.exec("BEGIN IMMEDIATE");
  writer.exec("DELETE FROM prompts; DELETE FROM rows; DELETE FROM files");
  writer.exec("INSERT INTO meta(key, value) VALUES('dirty', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  writer.exec("COMMIT");
  writer.close();
  try {
    assert.ok(onDisk(db, marker).length > 0, "control: the old page images are still in the -wal");
    const archive = await opened(db);
    try {
      assert.deepEqual(onDisk(db, marker), []);
    } finally {
      archive.close();
    }
  } finally {
    holder.close();
  }
});

test("pruning leaves none of a deleted prompt's trigrams in any of the three files", async () => {
  const { dir, db } = fixture();
  const marker = "Qj7#Vk9!Zp";
  const gone = session(dir, "gone", [rec(marker, 1)]);
  session(dir, "kept", [rec("kept text", 2)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.ok(trigrams(marker).some((t) => onDisk(db, t).length > 0), "control: the trigrams are on disk before");
    unlinkSync(gone);
    await fill(archive, dir);
    for (const t of trigrams(marker)) assert.deepEqual(onDisk(db, t), [], t);
  } finally {
    archive.close();
  }
});

test("a file whose record another process advanced between the diff and the commit is left to that process", async () => {
  const { dir, db } = fixture();
  const a = session(dir, "a", [rec("alpha base", 1)]);
  const b = session(dir, "b", [rec("bravo base", 2)]);
  const archive = await opened(db);
  try {
    await archive.fill(dir, [a, b]);
    appendFileSync(a, rec("alpha more", 3) + "\n");
    appendFileSync(b, rec("bravo more", 4) + "\n");
    age(a);
    age(b);
    const other = new DatabaseSync(db);
    let advanced = false;
    try {
      await archive.fill(dir, [a, b], {
        onSlice: () => {
          if (advanced) return;
          advanced = true;
          // Another pi archives b's appended line and advances its record.
          const st = statSync(b);
          other.exec("BEGIN IMMEDIATE");
          const id = (other.prepare("SELECT id FROM files WHERE path = ?").get(b) as { id: number }).id;
          const rowid = Math.floor((EPOCH + 4) / 1000) * 64 + 7; // a free slot of its second (SLOTS_PER_SECOND)
          other.prepare("INSERT INTO rows(id, file, ts) VALUES(?, ?, ?)").run(rowid, id, EPOCH + 4);
          other.prepare("INSERT INTO prompts(rowid, text) VALUES(?, ?)").run(rowid, "bravo more");
          other.prepare("UPDATE files SET size = ?, offset = ?, mtime = ?, written_at = ? WHERE id = ?").run(st.size, st.size, st.mtimeMs, Date.now(), id);
          other.exec("COMMIT");
        },
      });
    } finally {
      other.close();
    }
    assert.ok(advanced);
    assert.equal(archive.count(), 4, "bravo more is archived once, by the other process");
  } finally {
    archive.close();
  }
});

test("deleting a large session is spread over row-capped slices, and an abort resumes it", async () => {
  const { dir, db } = fixture();
  const big = session(dir, "big", Array.from({ length: 1300 }, (_, i) => rec("bulk " + i, i)));
  session(dir, "small", [rec("small", 5000)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    unlinkSync(big);
    const controller = new AbortController();
    const deleted: number[] = [];
    await fill(archive, dir, {
      signal: controller.signal,
      onDelete: (rows) => {
        deleted.push(rows);
        controller.abort();
      },
    });
    assert.equal(deleted.length, 1);
    assert.ok(deleted[0]! > 0 && deleted[0]! < 1300);
    const rest: number[] = [];
    await fill(archive, dir, { onDelete: (rows) => rest.push(rows) });
    assert.ok(rest.length >= 2, "several slices: " + rest.join(","));
    assert.equal(deleted[0]! + rest.reduce((x, y) => x + y, 0), 1300);
    assert.equal(archive.count(), 1);
  } finally {
    archive.close();
  }
});

test("replacing a large session deletes its old rows in slices, and an abort mid-delete loses nothing", async () => {
  const { dir, db } = fixture();
  const big = session(dir, "big", Array.from({ length: 1300 }, (_, i) => rec("bulk " + i, i)));
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    const temp = big + ".tmp";
    writeFileSync(temp, Array.from({ length: 10 }, (_, i) => rec("fresh " + i, 9000 + i)).join("\n") + "\n");
    renameSync(temp, big);
    age(big);
    const controller = new AbortController();
    await fill(archive, dir, { signal: controller.signal, onDelete: () => controller.abort() });
    await fill(archive, dir);
    assert.equal(hits(archive, "bulk").length, 0);
    assert.equal(hits(archive, "fresh").length, 10);
    assert.equal(archive.count(), 10);
  } finally {
    archive.close();
  }
});

test("opening tightens an existing archive's files to owner-only", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("mode", 1)]);
  writeFileSync(db, "");
  chmodSync(db, 0o644);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    for (const f of archiveFiles(db)) assert.equal(statSync(f).mode & 0o777, 0o600, f);
  } finally {
    archive.close();
  }
});
