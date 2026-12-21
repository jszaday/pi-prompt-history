import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  ARCHIVE_ENV,
  ARCHIVE_MIN_QUERY,
  archiveEnabled,
  archiveFiles,
  archiveOffNotice,
  defaultArchivePath,
  openArchive,
  type PromptArchive,
} from "../extensions/history-archive.ts";
import { importSqliteQuietly, openWritable } from "../extensions/archive-sqlite.ts";
import { ArchiveWriter } from "../extensions/archive-writer.ts";
import { dedupeKey, MAX_HISTORY } from "../extensions/history-store.ts";
import { buildStore } from "../extensions/session-history.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";
import { extractUserPrompt } from "../extensions/session-prompts.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-"));
after(() => rmSync(root, { recursive: true, force: true }));

const iso = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
const rec = (text: string, n: number, role = "user") =>
  JSON.stringify({ type: "message", id: "e" + n, timestamp: iso(n), message: { role, content: text } });
/** An hour ago, in seconds: outside the racy window of any record written now. */
const OLD = Math.floor(Date.now() / 1000) - 3600;
const age = (file: string) => utimesSync(file, OLD, OLD);

let counter = 0;
/** A sessions root and the archive path beside it, as in pi's layout. */
function fixture(): { dir: string; db: string; cache: string } {
  const base = join(root, "case" + counter++);
  const dir = join(base, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, db: defaultArchivePath(dir), cache: join(base, "prompt-history.cache") };
}

function session(dir: string, name: string, lines: string[]): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file, lines.map((l) => l + "\n").join(""));
  age(file);
  return file;
}

async function opened(path: string, problems: string[] = []): Promise<PromptArchive> {
  const archive = await openArchive(path, { onProblem: (m) => problems.push(m) });
  assert.ok(archive, "the archive opens: " + problems.join(" | "));
  return archive;
}

async function fill(archive: PromptArchive, dir: string, options: { signal?: AbortSignal; walkComplete?: boolean; onSlice?: (rows: number) => void } = {}): Promise<void> {
  await archive.fill(dir, await collectSessionFiles(dir), options);
}

const all = (archive: PromptArchive, query: string) => archive.search(query, Number.MAX_SAFE_INTEGER, () => false, undefined, Infinity).hits.map((h) => h.text);

/** What a full substring scan finds: distinct texts containing the query, case-insensitively. */
const scan = (texts: string[], query: string) => [...new Set(texts.filter((t) => t.toLowerCase().includes(query.toLowerCase())))].sort();

test("the setting is read like the Claude import's, but off by default", () => {
  assert.equal(ARCHIVE_ENV, "PI_PROMPT_HISTORY_ARCHIVE");
  for (const on of ["1", "true", "ON", " yes "]) assert.equal(archiveEnabled({ [ARCHIVE_ENV]: on }), true, on);
  for (const off of [undefined, "", "0", "false", "off", "no", "maybe"]) assert.equal(archiveEnabled({ [ARCHIVE_ENV]: off }), false, String(off));
  assert.equal(ARCHIVE_MIN_QUERY, 3);
});

test("with the setting off, a load creates no archive file and says nothing", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("plain prompt", 1)]);
  const problems: string[] = [];
  const store = buildStore(dir, (m) => problems.push(m), undefined, { path: db, enabled: false });
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["plain prompt"]);
  for (const f of archiveFiles(db)) assert.equal(existsSync(f), false, f);
  assert.deepEqual(problems, []);
});

test("search finds what a substring scan finds, across case and non-ASCII text, newest first, without envelopes", async () => {
  const { dir, db } = fixture();
  const texts = [
    "Refactor the École parser",
    "école primaire notes",
    "ПРИВЕТ мир, hello",
    "привет again",
    "Hello WORLD",
    "hello world",
    "Hello WORLD",
    "naïve CAFÉ test",
    "café au lait",
    "ΑΘΗΝΑ trip αθηνα",
  ];
  session(dir, "a", texts.slice(0, 5).map((t, i) => rec(t, i + 1)));
  session(dir, "b", [...texts.slice(5).map((t, i) => rec(t, i + 10)), rec('<pelegate from="x">hello world envelope</pelegate>', 30), rec("hello from assistant", 31, "assistant")]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.equal(archive.count(), texts.length, "one row per prompt line, envelopes and assistant lines excluded");
    for (const q of ["école", "ÉCOLE", "привет", "Привет", "hello", "WORLD", "café", "αθηνα", "ΑΘΗ", "lo W"]) {
      assert.deepEqual(all(archive, q).sort(), scan(texts, q), q);
    }
    assert.deepEqual(all(archive, "hello world"), ["Hello WORLD", "hello world"], "newest first, each text once");
    assert.deepEqual(all(archive, "envelope"), []);
    assert.deepEqual(all(archive, "he"), [], "queries shorter than three characters use the capped store only");
  } finally {
    archive.close();
  }
});

test("appended, replaced and deleted session files are reflected, with no duplicates", async () => {
  const { dir, db } = fixture();
  const a = session(dir, "a", [rec("alpha first", 1)]);
  const b = session(dir, "b", [rec("bravo first", 2)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    assert.equal(archive.count(), 2);
    appendFileSync(a, rec("alpha second", 3) + "\n");
    age(a);
    await fill(archive, dir);
    assert.deepEqual(all(archive, "alpha"), ["alpha second", "alpha first"]);
    assert.equal(archive.count(), 3, "an append adds only the new line");
    // Replaced: a new file renamed over the old one (another inode).
    const temp = join(dir, "b.tmp");
    writeFileSync(temp, rec("bravo replaced", 4) + "\n");
    renameSync(temp, b);
    age(b);
    await fill(archive, dir);
    assert.deepEqual(all(archive, "bravo"), ["bravo replaced"]);
    assert.equal(archive.count(), 3);
    unlinkSync(a);
    await fill(archive, dir);
    assert.deepEqual(all(archive, "alpha"), []);
    assert.equal(archive.count(), 1);
  } finally {
    archive.close();
  }
});

test("a file's record is stamped with the time it was stat-ed, not when its rows were written (#37)", async () => {
  const { dir, db } = fixture();
  const file = session(dir, "a", [rec("alpha first", 1)]);
  const sqlite = await importSqliteQuietly();
  const writer = new ArchiveWriter(openWritable(sqlite, db, () => {})!);
  const base = Date.now();
  let stops = 0;
  // The clock moves 1 s at each `stop()` poll. The writer polls before it stats the file (second poll) and again before it writes (third), so a stamp taken at write time reads later than one taken at the stat.
  const clock = mock.method(Date, "now", () => base + 1000 * stops);
  try {
    await writer.fill(dir, [file], { stop: () => (stops++, false) });
  } finally {
    clock.mock.restore();
    writer.close();
  }
  const check = new DatabaseSync(db, { readOnly: true });
  try {
    const row = check.prepare("SELECT written_at FROM files WHERE path = ?").get(file) as { written_at: number };
    assert.equal(row.written_at, base + 2000, "stamped before the file was read, not when its rows were written");
  } finally {
    check.close();
  }
});

test("across the capped/archive boundary no prompt is listed twice and none is missing", async () => {
  const { dir, db } = fixture();
  const total = MAX_HISTORY + 300;
  const texts = Array.from({ length: total }, (_, i) => "boundary prompt " + i);
  // Repeats of a recent prompt in old lines: in the store already, so the archive must not list it.
  const lines = texts.map((t, i) => rec(t, i + 1));
  lines.unshift(rec("boundary prompt " + (total - 1), 0));
  session(dir, "a", lines.slice(0, 5000));
  session(dir, "b", lines.slice(5000));
  let onOpen!: (a: PromptArchive | undefined) => void;
  const opening = new Promise<PromptArchive | undefined>((resolve) => (onOpen = resolve));
  const store = buildStore(dir, () => {}, undefined, { path: db, enabled: true, onOpen });
  await store.load();
  const archive = await opening;
  assert.ok(archive);
  try {
    await archive.settled();
    const known = new Set(store.searchEntriesDescending().map((e) => dedupeKey(e.text)));
    const capped = store.searchEntriesDescending().filter((e) => e.text.includes("boundary")).map((e) => e.text);
    const oldest = store.entriesDescending().at(-1)!.timestamp;
    const hits = archive.search("boundary", Number.MAX_SAFE_INTEGER, (t) => known.has(dedupeKey(t)), oldest, Infinity).hits.map((h) => h.text);
    assert.equal(capped.length, MAX_HISTORY);
    const listed = [...capped, ...hits];
    assert.equal(new Set(listed).size, listed.length, "no text listed twice");
    assert.deepEqual([...listed].sort(), [...texts].sort(), "the union is everything");
    assert.equal(hits.length, total - MAX_HISTORY);
    const limited = archive.search("boundary", 7, (t) => known.has(dedupeKey(t)), oldest, Infinity).hits;
    assert.equal(limited.length, 7, "the limit bounds the result");
  } finally {
    archive.close();
  }
});

test("one giant file is spread over several slices, and an abort mid-file resumes with no duplicate and no gap", async () => {
  const { dir, db } = fixture();
  const n = 2500;
  session(dir, "giant", Array.from({ length: n }, (_, i) => rec("giant line " + i + " payload " + "x".repeat(40), i + 1)));
  const archive = await opened(db);
  try {
    const controller = new AbortController();
    const slices: number[] = [];
    await fill(archive, dir, {
      signal: controller.signal,
      onSlice: (rows) => {
        slices.push(rows);
        controller.abort();
      },
    });
    assert.equal(slices.length, 1, "the abort stops the fill after the slice in flight");
    const partial = archive.count();
    assert.ok(partial > 0 && partial < n, "aborted mid-file: " + partial);
    const resumed: number[] = [];
    await fill(archive, dir, { onSlice: (rows) => resumed.push(rows) });
    assert.ok(resumed.length >= 2, "the rest of one file takes several slices: " + resumed.length);
    assert.equal(archive.count(), n, "no duplicate and no gap");
    const missing = Array.from({ length: n }, (_, i) => i).filter((i) => all(archive, "giant line " + i + " payload").length !== 1);
    assert.deepEqual(missing, [], "every line archived exactly once");
  } finally {
    archive.close();
  }
});

test("a corrupt archive file is deleted and rebuilt, with a notice naming its three files", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("survives corruption", 1)]);
  writeFileSync(db, Buffer.alloc(16384, 0x5a));
  const problems: string[] = [];
  const archive = await opened(db, problems);
  try {
    await fill(archive, dir);
    assert.deepEqual(all(archive, "corruption"), ["survives corruption"]);
    assert.equal(problems.length, 1, problems.join(" | "));
    assert.match(problems[0]!, /corrupt/);
    for (const f of archiveFiles(db)) assert.ok(problems[0]!.includes(f.slice(db.length)), "names " + f);
    assert.equal(statSync(db).mode & 0o777, 0o600);
  } finally {
    archive.close();
  }
});

test("a locked archive skips the fill and still searches", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("archived before the lock", 1)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    session(dir, "b", [rec("written while locked", 2)]);
    const other = new DatabaseSync(db);
    other.exec("BEGIN IMMEDIATE");
    try {
      await fill(archive, dir);
      assert.deepEqual(all(archive, "while locked"), [], "the fill was skipped");
      assert.deepEqual(all(archive, "before the lock"), ["archived before the lock"]);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    await fill(archive, dir);
    assert.deepEqual(all(archive, "while locked"), ["written while locked"], "the next fill catches up");
  } finally {
    archive.close();
  }
});

test("turning the setting off keeps the archive, stops using it, and says so once per session", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("kept prompt", 1)]);
  const first = await opened(db);
  await fill(first, dir);
  await first.close();
  assert.equal(archiveOffNotice(join(dir, "nothing-here.sqlite")), undefined, "no notice without a file");
  const before = readFileSync(db);
  session(dir, "b", [rec("after turning off", 2)]);
  const problems: string[] = [];
  const store = buildStore(dir, (m) => problems.push(m), undefined, { path: db, enabled: false });
  await store.load();
  await store.load();
  assert.equal(problems.length, 1, problems.join(" | "));
  for (const f of archiveFiles(db)) assert.ok(problems[0]!.includes(f), "names " + f);
  assert.match(problems[0]!, /PI_PROMPT_HISTORY_ARCHIVE=1/);
  assert.match(problems[0]!, /[Dd]elete/);
  assert.ok(existsSync(db), "the file is kept");
  assert.deepEqual(readFileSync(db), before, "and not updated");
});

test("an archive enabled after a warm offset cache archives every prompt", async () => {
  const { dir, db, cache } = fixture();
  session(dir, "a", [rec("cached one", 1), rec("cached two", 2)]);
  session(dir, "b", [rec("cached three", 3)]);
  const warm = buildStore(dir, () => {}, cache);
  await warm.load();
  assert.ok(existsSync(cache));
  const again = buildStore(dir, () => {}, cache);
  await again.load();
  let onOpen!: (a: PromptArchive | undefined) => void;
  const opening = new Promise<PromptArchive | undefined>((resolve) => (onOpen = resolve));
  const store = buildStore(dir, () => {}, cache, { path: db, enabled: true, onOpen });
  await store.load();
  const archive = await opening;
  assert.ok(archive);
  try {
    await archive.settled();
    assert.deepEqual(all(archive, "cached"), ["cached three", "cached two", "cached one"]);
  } finally {
    archive.close();
  }
});

test("a missing or different sessions root, or an incomplete walk, never prunes", async () => {
  const { dir, db } = fixture();
  const a = session(dir, "a", [rec("must survive", 1)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    unlinkSync(a);
    await archive.fill(dir, [], { walkComplete: false });
    assert.deepEqual(all(archive, "survive"), ["must survive"], "an incomplete walk");
    const other = join(dir, "..", "elsewhere");
    mkdirSync(other);
    await fill(archive, other);
    assert.deepEqual(all(archive, "survive"), ["must survive"], "a different root");
    rmSync(dir, { recursive: true });
    await archive.fill(dir, []);
    assert.deepEqual(all(archive, "survive"), ["must survive"], "a missing root");
  } finally {
    archive.close();
  }
});

test("pruning a deleted session removes its text from the database, -wal and -shm files", async () => {
  const { dir, db } = fixture();
  const unique = "zqxj-unique-" + process.pid + "-marker";
  const gone = session(dir, "gone", [rec("secret " + unique + " text", 1)]);
  session(dir, "kept", [rec("kept text", 2)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    const present = archiveFiles(db).some((f) => existsSync(f) && readFileSync(f).includes(unique));
    assert.ok(present, "the control: the text is on disk before the prune");
    unlinkSync(gone);
    await fill(archive, dir);
    assert.deepEqual(all(archive, unique), []);
    for (const f of archiveFiles(db)) if (existsSync(f)) assert.equal(readFileSync(f).includes(unique), false, f);
  } finally {
    await archive.close();
  }
  for (const f of archiveFiles(db)) if (existsSync(f)) assert.equal(readFileSync(f).includes(unique), false, f + " after close");
});

test("the archive and its -wal and -shm files are readable only by the owner", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("private prompt", 1)]);
  const archive = await opened(db);
  try {
    await fill(archive, dir);
    for (const f of archiveFiles(db)) {
      assert.ok(existsSync(f), f);
      assert.equal(statSync(f).mode & 0o777, 0o600, f);
    }
  } finally {
    archive.close();
  }
});

test("a missing node:sqlite or an unwritable location degrades to capped search with one notice", async () => {
  const { db } = fixture();
  const problems: string[] = [];
  const none = await openArchive(db, { onProblem: (m) => problems.push(m), importSqlite: () => Promise.reject(new Error("No such built-in module: node:sqlite")) });
  assert.equal(none, undefined);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /node:sqlite/);
  assert.match(problems[0]!, /PI_PROMPT_HISTORY_ARCHIVE/);
  const nowhere = join(root, "no-such-dir", "x", "archive.sqlite");
  const later: string[] = [];
  assert.equal(await openArchive(nowhere, { onProblem: (m) => later.push(m) }), undefined);
  assert.equal(later.length, 1);
  assert.ok(later[0]!.includes(nowhere));
  assert.equal(existsSync(join(root, "no-such-dir")), false);
});

test("opening the archive prints nothing to stderr, though node:sqlite alone may warn", () => {
  const dir = mkdtempSync(join(root, "child-"));
  const moduleUrl = new URL("../extensions/history-archive.ts", import.meta.url).href;
  const script = "const m = await import(" + JSON.stringify(moduleUrl) + "); const a = await m.openArchive(" + JSON.stringify(join(dir, "a.sqlite")) + "); if (!a) process.exit(3); a.close();";
  const wrapped = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(wrapped.status, 0, wrapped.stderr);
  assert.equal(wrapped.stderr, "");
  const bare = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('node:sqlite');"], { encoding: "utf8" });
  assert.equal(bare.status, 0, bare.stderr);
  // The negative control: Node 22 warns on a bare import, so the empty stderr above is the filter's doing.
  if (Number(process.versions.node.split(".")[0]) === 22) assert.match(bare.stderr, /SQLite is an experimental feature/);
});
