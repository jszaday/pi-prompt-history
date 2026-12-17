import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CACHE_VERSION, classifyFile, readCache, writeCache } from "../extensions/history-cache.ts";
import { MAX_HISTORY, PromptHistoryStore } from "../extensions/history-store.ts";
import { buildStore } from "../extensions/session-history.ts";
import { loadSessionPrompts, type ReadEvent } from "../extensions/session-loader.ts";
import { extractUserPrompt, userMessageLines, userMessageSpans } from "../extensions/session-prompts.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-cache-"));
after(() => rmSync(root, { recursive: true, force: true }));

const iso = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
const rec = (text: string, n: number, role = "user") =>
  JSON.stringify({ type: "message", id: "e" + n, timestamp: iso(n), message: { role, content: text } });
/** Seconds since the epoch, an hour ago: a file this old is outside the racy window of any cache written now. */
const OLD = Math.floor(Date.now() / 1000) - 3600;
const age = (file: string, seconds = OLD) => utimesSync(file, seconds, seconds);

let counter = 0;
/** A fresh sessions directory and cache path, side by side as in pi's layout. */
function fixture(): { dir: string; cache: string } {
  const base = join(root, "case" + counter++);
  const dir = join(base, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, cache: join(base, "prompt-history.cache") };
}

/** Writes a session file with the given lines and ages it so the cache trusts its stat. */
function session(dir: string, name: string, lines: string[], terminated = true): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file, lines.join("\n") + (terminated ? "\n" : ""));
  age(file);
  return file;
}

async function run(dir: string, cache: string | undefined) {
  const events: ReadEvent[] = [];
  const problems: string[] = [];
  const store = new PromptHistoryStore((s, signal) =>
    loadSessionPrompts(dir, s, extractUserPrompt, {
      signal,
      cache: cache === undefined ? undefined : { path: cache, onProblem: (m) => problems.push(m) },
      onRead: (e) => events.push(e),
    }),
  );
  await store.load();
  const entries = store.entriesDescending().map((e) => ({ text: e.text, timestamp: e.timestamp }));
  return { texts: entries.map((e) => e.text), entries, events, problems, skipped: store.skippedFiles };
}

const kinds = (events: ReadEvent[], kind: ReadEvent["kind"]) => events.filter((e) => e.kind === kind);

test("a nothing-changed warm start reads only the prompt lines, and shows what a cold start showed", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("alpha one", 1), rec("assistant reply", 2, "assistant"), rec("alpha two", 3)]);
  session(dir, "b", [rec("beta one", 4)]);
  const cold = await run(dir, cache);
  assert.equal(kinds(cold.events, "full").length, 2, "a cold start reads both files");
  const warm = await run(dir, cache);
  assert.deepEqual(warm.entries, cold.entries);
  assert.equal(kinds(warm.events, "full").length, 0, "no file is read whole");
  assert.equal(kinds(warm.events, "tail").length, 0);
  assert.equal(kinds(warm.events, "line").length, 3, "one in-place read per prompt");
  assert.deepEqual(warm.problems, []);
});

test("an appended file is read from its saved offset, and nothing else is re-read", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha one", 1)]);
  session(dir, "b", [rec("beta one", 2)]);
  await run(dir, cache);
  const offset = statSync(a).size;
  appendFileSync(a, rec("alpha two", 3) + "\n");
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["alpha two", "beta one", "alpha one"]);
  assert.deepEqual(kinds(warm.events, "full"), [], "an append is not a full re-read");
  const tails = kinds(warm.events, "tail");
  assert.equal(tails.length, 1);
  assert.equal(tails[0]!.file, a);
  assert.equal(tails[0]!.from, offset, "the tail starts where the last scan stopped");
  assert.equal(tails[0]!.to, statSync(a).size);
});

test("an unterminated last line is shown now, not cached, and found again once it is completed", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("first", 1), rec("second still being written", 2)], false);
  const cold = await run(dir, cache);
  assert.deepEqual(cold.texts, ["second still being written", "first"]);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["second still being written", "first"], "a warm start still shows the unterminated line");
  assert.equal(kinds(warm.events, "full").length, 0);
  appendFileSync(a, "\n" + rec("third", 3) + "\n");
  const after = await run(dir, cache);
  assert.deepEqual(after.texts, ["third", "second still being written", "first"], "no duplicate of the completed line");
});

test("a truncated file is read again in full, even when its mtime is unchanged", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("kept? no", 1), rec("also gone", 2), rec("also gone too", 3)]);
  await run(dir, cache);
  writeFileSync(a, rec("only survivor", 4) + "\n");
  age(a);
  assert.ok(statSync(a).size < readFileSync(cache).length);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["only survivor"]);
  assert.equal(kinds(warm.events, "full").length, 1);
});

test("a replaced file (same path, new inode) is read again in full, even with equal size and mtime", async () => {
  const { dir, cache } = fixture();
  // The two files have the same size but their lines are cut at different places, so a stale position reads garbage.
  const a = session(dir, "a", [rec("short 1", 1), rec("a much longer text 2", 2)]);
  await run(dir, cache);
  const before = statSync(a);
  const swap = join(dir, "swap.tmp");
  writeFileSync(swap, [rec("a much longer text 1", 1), rec("short 2", 2)].join("\n") + "\n");
  age(swap);
  renameSync(swap, a);
  assert.notEqual(statSync(a).ino, before.ino, "the fixture really replaced the inode");
  assert.equal(statSync(a).size, before.size);
  assert.equal(statSync(a).mtimeMs, before.mtimeMs);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["short 2", "a much longer text 1"]);
});

test("a file rewritten in place with a different head and a larger size is read again in full", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("short head", 1), rec("second line", 2)]);
  await run(dir, cache);
  const inode = statSync(a).ino;
  // Same inode, larger, and the first line differs, so every later offset has moved.
  writeFileSync(a, [rec("a much longer replacement head " + "x".repeat(50), 1), rec("second line", 2), rec("third", 3)].join("\n") + "\n");
  assert.equal(statSync(a).ino, inode);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["third", "second line", "a much longer replacement head " + "x".repeat(50)]);
  assert.equal(kinds(warm.events, "full").length, 1);
  assert.equal(kinds(warm.events, "head").length, 1, "the head hash was checked before the tail was trusted");
});

test("a deleted file's prompts and cache entry are gone at the next load", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  const b = session(dir, "b", [rec("beta", 2)]);
  await run(dir, cache);
  unlinkSync(a);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["beta"]);
  assert.equal(warm.skipped, 0, "a deleted file is not a skipped file");
  const saved = await readCache(cache, dir);
  assert.deepEqual([...saved!.files.keys()], [b], "the deleted file's entry was dropped from the saved cache");
});

test("a file modified within the timestamp tick of the cache write is read again (racy rule)", async () => {
  const { dir, cache } = fixture();
  // A whole-second mtime within the last second restores exactly, so size and mtime can both match after the edit.
  const tick = Math.floor(Date.now() / 1000);
  const a = join(dir, "a.jsonl");
  writeFileSync(a, rec("old text A", 1) + "\n");
  utimesSync(a, tick, tick);
  await run(dir, cache);
  const stamp = statSync(a).mtimeMs;
  writeFileSync(a, rec("new text A", 1) + "\n");
  utimesSync(a, tick, tick);
  assert.equal(statSync(a).mtimeMs, stamp, "the edit left size and mtime as the cache saw them");
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["new text A"]);
  assert.equal(kinds(warm.events, "full").length, 1, "the file was read whole, not trusted");
});

test("negative control: the same edit to an old file is trusted, so only the racy rule re-read the recent one", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("old text A", 1)]);
  await run(dir, cache);
  writeFileSync(a, rec("new text A", 1) + "\n");
  age(a);
  const warm = await run(dir, cache);
  // The line is read in place, so a same-size edit shows through; what matters is that the file was not read whole.
  assert.equal(kinds(warm.events, "full").length, 0, "outside the racy window an identical stat is trusted, as in git");
  assert.equal(kinds(warm.events, "line").length, 1);
});

test("classifyFile: each stat difference maps to the read it needs", () => {
  const entry = { ino: 7, size: 100, mtimeMs: 1_000_000, offset: 100, headLen: 100, head: "h", lines: [] };
  const old = 10_000_000;
  assert.equal(classifyFile(undefined, { ino: 7, size: 100, mtimeMs: 1_000_000 }, old), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 100, mtimeMs: 1_000_000 }, old), "unchanged");
  assert.equal(classifyFile(entry, { ino: 7, size: 100, mtimeMs: 1_000_001 }, old), "full");
  assert.equal(classifyFile(entry, { ino: 8, size: 100, mtimeMs: 1_000_000 }, old), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 99, mtimeMs: 1_000_000 }, old), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 150, mtimeMs: 1_000_500 }, old), "append");
  assert.equal(classifyFile(entry, { ino: 7, size: 100, mtimeMs: 1_000_000 }, 1_000_000 + 500), "full", "racy: written within the window of the mtime");
});

test("the cache file holds positions only, never prompt text", async () => {
  const { dir, cache } = fixture();
  const secrets = ["zebra-quartz-secret", "naïve café ✓ marker", "tungsten passphrase"];
  session(dir, "a", [rec(secrets[0]!, 1), rec("assistant says " + secrets[2], 2, "assistant")]);
  session(dir, "b", [rec(secrets[1]!, 3), rec(secrets[2]!, 4)]);
  const cold = await run(dir, cache);
  assert.equal(cold.texts.length, 3);
  const raw = readFileSync(cache, "utf8");
  for (const secret of secrets) {
    for (const piece of secret.split(" ")) assert.ok(!raw.includes(piece), `the cache must not contain "${piece}"`);
  }
  const warm = await run(dir, cache);
  assert.deepEqual(warm.entries, cold.entries);
});

const validCacheFor = async (dir: string, cache: string) => JSON.parse(readFileSync(cache, "utf8")) as Record<string, unknown> & { files: Record<string, unknown> };

for (const [name, mutate] of [
  ["empty", () => ""],
  ["not json", () => "this is not json"],
  ["truncated json", (c: string) => c.slice(0, c.length >> 1)],
  ["null", () => "null"],
  ["an array", () => "[]"],
  ["version 0", (c: string) => c.replace(`"version":${CACHE_VERSION}`, '"version":0')],
  ["a future version", (c: string) => c.replace(`"version":${CACHE_VERSION}`, '"version":99')],
  ["a version that is a string", (c: string) => c.replace(`"version":${CACHE_VERSION}`, `"version":"${CACHE_VERSION}"`)],
  ["another sessions directory", (c: string) => c.replace(/"root":"[^"]*"/, '"root":"/elsewhere"')],
  ["entries with impossible offsets", (c: string) => c.replace(/"offset":\d+/g, '"offset":1')],
] as const) {
  test(`a cache that is ${name} falls back to a full scan, silently, and is replaced`, async () => {
    const { dir, cache } = fixture();
    session(dir, "a", [rec("alpha", 1), rec("alpha again", 2)]);
    session(dir, "b", [rec("beta", 3)]);
    const cold = await run(dir, cache);
    writeFileSync(cache, mutate(readFileSync(cache, "utf8")));
    const warm = await run(dir, cache);
    assert.deepEqual(warm.entries, cold.entries);
    assert.equal(kinds(warm.events, "full").length, 2, "nothing in an unusable cache is trusted");
    assert.deepEqual(warm.problems, [], "no error reaches the user");
    assert.equal(warm.skipped, 0);
    assert.ok(await readCache(cache, dir), "a valid cache was written in its place");
  });
}

test("an unreadable cache location is not an error either: the cache path is a directory", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("alpha", 1)]);
  mkdirSync(cache);
  const cold = await run(dir, cache);
  assert.deepEqual(cold.texts, ["alpha"]);
  assert.equal(cold.problems.length, 1, "reading it failed silently; writing it failed once, aloud");
});

test("an unwritable cache location degrades to no cache and says so once", async () => {
  const { dir } = fixture();
  session(dir, "a", [rec("alpha", 1)]);
  const cache = join(root, "no-such-directory", "prompt-history.cache");
  const before = readdirSync(root).sort();
  const first = await run(dir, cache);
  assert.deepEqual(first.texts, ["alpha"], "history still loads");
  assert.equal(first.problems.length, 1);
  assert.match(first.problems[0]!, /cannot write its position cache at .*no-such-directory/);
  assert.match(first.problems[0]!, /Make that directory writable/, "the message names the action");
  const second = await run(dir, cache);
  assert.deepEqual(second.texts, ["alpha"]);
  assert.deepEqual(second.problems, [], "not repeated");
  assert.equal(existsSync(cache), false);
  assert.deepEqual(readdirSync(root).sort(), before, "nothing was written anywhere else");
});

test("a failed write leaves no temporary file, and a successful one leaves only the cache", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("alpha", 1)]);
  const parent = join(cache, "..");
  mkdirSync(cache);
  await assert.rejects(writeCache(cache, dir, new Map()));
  assert.deepEqual(readdirSync(parent).filter((n) => n.endsWith(".tmp")), []);
  rmSync(cache, { recursive: true });
  await writeCache(cache, dir, new Map());
  assert.deepEqual(readdirSync(parent).filter((n) => n.includes("prompt-history.cache")), ["prompt-history.cache"]);
});

test("the warm start stops reading once it has the capped number of unique prompts, and matches a full read", async () => {
  const { dir, cache } = fixture();
  const total = MAX_HISTORY + 50;
  for (let f = 0; f < 5; f++) {
    const lines: string[] = [];
    for (let i = f; i < total; i += 5) lines.push(rec("prompt number " + i, i));
    session(dir, "f" + f, lines);
  }
  await run(dir, cache);
  const warm = await run(dir, cache);
  const full = await run(dir, undefined);
  assert.equal(warm.entries.length, MAX_HISTORY);
  assert.deepEqual(warm.entries, full.entries);
  assert.equal(kinds(warm.events, "line").length, MAX_HISTORY, "the 50 oldest prompts are never read");
});

test("warm and cold results are identical on a mixed corpus: duplicates, ties, envelopes, multibyte, no trailing newline", async () => {
  const { dir, cache } = fixture();
  const envelope = '<pelegate from="agent-x">\nmessage</pelegate>';
  session(dir, "a", [rec("dup", 1), rec("tie one", 5), rec(envelope, 6), rec("héllo wörld ✓", 7), 'not json but "user"', rec("assistant", 8, "assistant")]);
  session(dir, "b", [rec("tie two", 5), rec("dup", 9), rec("tie three", 5)]);
  session(dir, "c", [rec("last, unterminated", 10)], false);
  const reference = await run(dir, undefined);
  const cold = await run(dir, cache);
  const warm = await run(dir, cache);
  assert.deepEqual(cold.entries, reference.entries);
  assert.deepEqual(warm.entries, reference.entries);
  assert.ok(!warm.texts.includes(envelope));
});

test("userMessageSpans finds exactly the lines userMessageLines decodes", () => {
  const cases = [
    "",
    "no marker here\n",
    rec("x", 1) + "\n" + rec("y", 2),
    '{"message":{"role": "user","content":"spaced"}}\n{"role":"assistant","content":"mentions \\"user\\""}\n',
    '"user" at the very start\nsecond line\n"user"',
    "héllo ✓ " + rec("ünïcode ✓", 1) + "\n" + rec("two", 2) + "\n",
  ];
  for (const text of cases) {
    const buf = Buffer.from(text, "utf8");
    const viaSpans = [...userMessageSpans(buf)].map((s) => buf.toString("utf8", s.start, s.end));
    assert.deepEqual(viaSpans, [...userMessageLines(buf)], JSON.stringify(text));
  }
});

test("without a cache option nothing is written, and wiring a cache path through buildStore writes it", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("alpha", 1)]);
  const plain = buildStore(dir, () => assert.fail("no problem expected"));
  await plain.load();
  assert.equal(existsSync(cache), false);
  const cached = buildStore(dir, () => assert.fail("no problem expected"), cache);
  await cached.load();
  assert.deepEqual(cached.entriesDescending().map((e) => e.text), ["alpha"]);
  assert.ok(await readCache(cache, dir));
});
