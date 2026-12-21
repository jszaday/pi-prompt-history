import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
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
import { type CacheEntry, CACHE_VERSION, classifyFile, hashHead, LINE_BUDGET, pruneLines, readCache, writeCache } from "../extensions/history-cache.ts";
import { createHash } from "node:crypto";
import { MAX_HISTORY, PromptHistoryStore } from "../extensions/history-store.ts";
import { buildStore } from "../extensions/session-history.ts";
import { loadSessionPrompts, type ReadEvent, type ReadSessionFile } from "../extensions/session-loader.ts";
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

async function run(dir: string, cache: string | undefined, extra: { readFile?: ReadSessionFile; onRead?: (e: ReadEvent) => void } = {}) {
  const events: ReadEvent[] = [];
  const problems: string[] = [];
  const store = new PromptHistoryStore((s, signal) =>
    loadSessionPrompts(dir, s, extractUserPrompt, {
      signal,
      cache: cache === undefined ? undefined : { path: cache, onProblem: (m) => problems.push(m) },
      onRead: (e) => {
        events.push(e);
        extra.onRead?.(e);
      },
      readFile: extra.readFile,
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
  assert.equal(kinds(warm.events, "tail").length, 0, "and its mismatch stopped the tail read");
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

test("racy window is anchored at the file's own scan time, not at the cache write (#26)", async () => {
  const { dir, cache } = fixture();
  // a was modified 10 s ago. The cache write came 5 s after a's mtime (a long load), so a write-time anchor
  // would trust a, yet a was scanned 0.5 s after its last modification, inside the same timestamp tick.
  const a = session(dir, "a", [rec("alpha", 1)]);
  const b = session(dir, "b", [rec("beta", 2)]);
  const stamp = Math.floor(Date.now() / 1000) - 10;
  utimesSync(a, stamp, stamp);
  utimesSync(b, stamp, stamp);
  await run(dir, cache);
  const json = loadJson(cache);
  json.writtenAt = stamp * 1000 + 5000;
  json.files[a]!.scannedAt = stamp * 1000 + 500;
  json.files[b]!.scannedAt = stamp * 1000 + 4000;
  saveJson(cache, json);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["beta", "alpha"]);
  assert.deepEqual(kinds(warm.events, "full").map((e) => e.file), [a], "only the file scanned inside its own tick is read whole; b, scanned 4 s after its mtime, is trusted");
});

test("an entry's scannedAt is taken before its file is stat-ed (#26)", async (t) => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  let clock = 5_000_000_000_000;
  t.mock.method(Date, "now", () => clock);
  let statted = 0;
  const store = new PromptHistoryStore((s, signal) =>
    loadSessionPrompts(dir, s, extractUserPrompt, {
      signal,
      cache: { path: cache },
      // The stat takes 10 s of (fake) time: an anchor read after it would be later than the stat it must guard.
      stat: async (file) => {
        clock += 10_000;
        statted = clock;
        return statSync(file);
      },
    }),
  );
  await store.load();
  assert.ok(statted > 0, "the injected stat was used");
  const saved = await readCache(cache, dir);
  assert.equal(saved!.files.get(a)!.scannedAt, statted - 10_000, "scannedAt is the time before the stat began");
});

test("a cache write sweeps stale temporary files of its own name and leaves fresh and foreign ones (#26)", async () => {
  const { dir, cache } = fixture();
  const parent = join(cache, "..");
  const stale = `${cache}.4242.deadbeef.tmp`;
  const fresh = `${cache}.4343.cafef00d.tmp`;
  const foreign = join(parent, "other.4242.deadbeef.tmp");
  const lookalike = `${cache}.notapid.deadbeef.tmp`;
  for (const f of [stale, fresh, foreign, lookalike]) writeFileSync(f, "x");
  const long = Math.floor(Date.now() / 1000) - 86400;
  for (const f of [stale, foreign, lookalike]) utimesSync(f, long, long);
  session(dir, "a", [rec("alpha", 1)]);
  await run(dir, cache);
  assert.equal(existsSync(stale), false, "a day-old temporary file of the cache was removed");
  assert.equal(existsSync(fresh), true, "a recent one may belong to a live writer in another session");
  assert.equal(existsSync(foreign), true);
  assert.equal(existsSync(lookalike), true);
});

test("the warm replay of cached prompts yields to the event loop instead of adding them in one stretch (#29)", async () => {
  const { dir, cache } = fixture();
  // Uppercase text, so every add pays a real toLowerCase: about 60 M characters, several slices' worth on any machine.
  const big = "Q".repeat(150_000);
  for (let f = 0; f < 4; f++) session(dir, "f" + f, Array.from({ length: 100 }, (_, i) => rec(big + (f * 100 + i), f * 100 + i + 1)));
  await run(dir, cache);
  const turns: number[] = [];
  const adds: number[] = [];
  let spinning = true;
  const spin = () => {
    if (!spinning) return;
    turns.push(adds.length);
    setImmediate(spin);
  };
  const store = new PromptHistoryStore((s, signal) => loadSessionPrompts(dir, s, extractUserPrompt, { signal, cache: { path: cache } }));
  const add = store.add.bind(store);
  store.add = (text, timestamp) => {
    add(text, timestamp);
    adds.push(1);
  };
  setImmediate(spin);
  await store.load();
  spinning = false;
  assert.equal(store.entriesDescending().length, 400);
  const during = turns.filter((n) => n > 0 && n < 400);
  assert.ok(during.length > 0, "the event loop ran between the first and the last add of the replay");
});

test("an abort during the replay still saves the cache a cold build made (#29)", async () => {
  const { dir, cache } = fixture();
  const big = "Q".repeat(150_000);
  for (let f = 0; f < 4; f++) session(dir, "f" + f, Array.from({ length: 100 }, (_, i) => rec(big + (f * 100 + i), f * 100 + i + 1)));
  const controller = new AbortController();
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extractUserPrompt, { signal: controller.signal, cache: { path: cache } }));
  const add = store.add.bind(store);
  let adds = 0;
  store.add = (text, timestamp) => {
    add(text, timestamp);
    if (++adds === 1) controller.abort();
  };
  await store.load();
  assert.ok(adds < 400, "the replay was cut short");
  const saved = await readCache(cache, dir);
  assert.equal(saved?.files.size, 4, "every scanned file is in the saved cache");
  const warm = await run(dir, cache);
  assert.equal(kinds(warm.events, "full").length, 0, "the next start reads no file whole");
  assert.equal(warm.texts.length, 400);
});

test("classifyFile: each stat difference maps to the read it needs", () => {
  const entry = { ino: 7, size: 100, mtimeMs: 1_000_000, scannedAt: 10_000_000, offset: 100, headLen: 100, head: "h", lines: [] };
  assert.equal(classifyFile(undefined, { ino: 7, size: 100, mtimeMs: 1_000_000 }), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 100, mtimeMs: 1_000_000 }), "unchanged");
  assert.equal(classifyFile(entry, { ino: 7, size: 100, mtimeMs: 1_000_001 }), "full");
  assert.equal(classifyFile(entry, { ino: 8, size: 100, mtimeMs: 1_000_000 }), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 99, mtimeMs: 1_000_000 }), "full");
  assert.equal(classifyFile(entry, { ino: 7, size: 150, mtimeMs: 1_000_500 }), "append");
  assert.equal(classifyFile({ ...entry, scannedAt: 1_000_000 + 500 }, { ino: 7, size: 100, mtimeMs: 1_000_000 }), "full", "racy: scanned within the window of the mtime");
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
  await assert.rejects(writeCache(cache, dir, "salt", new Map()));
  assert.deepEqual(readdirSync(parent).filter((n) => n.endsWith(".tmp")), []);
  rmSync(cache, { recursive: true });
  await writeCache(cache, dir, "salt", new Map());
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

type CacheJson = { version: number; root: string; salt: string; writtenAt: number; files: Record<string, Record<string, unknown>> };
const loadJson = (cache: string) => JSON.parse(readFileSync(cache, "utf8")) as CacheJson;
const saveJson = (cache: string, json: unknown) => writeFileSync(cache, JSON.stringify(json));

/** A header line longer than the hashed head, so a rewrite can keep the head and still move every later offset. */
const header = () => JSON.stringify({ type: "session", pad: "h".repeat(5000) });

test("an in-place rewrite that keeps the inode and the head and grows is read in full, not lost (reviewer scenario)", async () => {
  const { dir, cache } = fixture();
  const a = join(dir, "a.jsonl");
  writeFileSync(a, [header(), rec("alpha", 1), rec("beta", 2)].join("\n") + "\n");
  age(a);
  await run(dir, cache);
  const inode = statSync(a).ino;
  writeFileSync(a, [header(), rec("alpha-edited-longer", 1), rec("beta", 2), rec("gamma", 3)].join("\n") + "\n");
  age(a);
  assert.equal(statSync(a).ino, inode);
  const reference = await run(dir, undefined);
  assert.deepEqual(reference.texts, ["gamma", "beta", "alpha-edited-longer"]);
  for (let i = 0; i < 3; i++) {
    const warm = await run(dir, cache);
    assert.deepEqual(warm.texts, reference.texts, `load ${i + 1} shows every prompt`);
    assert.equal(warm.skipped, 0);
    if (i === 0) assert.equal(kinds(warm.events, "full").length, 1, "the stale lines forced a full read");
    else assert.equal(kinds(warm.events, "full").length, 0, "and the entry was repaired, so later loads are warm again");
  }
});

test("a truncate-then-regrow past the cached size, same inode and head, is read in full", async () => {
  const { dir, cache } = fixture();
  const a = join(dir, "a.jsonl");
  writeFileSync(a, [header(), rec("one", 1), rec("two", 2)].join("\n") + "\n");
  age(a);
  await run(dir, cache);
  writeFileSync(a, [header(), rec("a replacement for one", 1), rec("two", 2), rec("three", 3), rec("four", 4)].join("\n") + "\n");
  age(a);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["four", "three", "two", "a replacement for one"]);
});

test("a hand-corrupted line entry that passes the shape checks is detected, not silently dropped", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1), rec("beta", 2)]);
  const b = session(dir, "b", [rec("other", 3)]);
  await run(dir, cache);
  const json = loadJson(cache);
  json.files[a]!.lines = [[5, 40, 1000]];
  saveJson(cache, json);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["other", "beta", "alpha"]);
  assert.deepEqual(kinds(warm.events, "full").map((e) => e.file), [a], "only the corrupted file is read in full");
  assert.equal(warm.skipped, 0);
  const again = await run(dir, cache);
  assert.deepEqual(again.texts, ["other", "beta", "alpha"]);
  assert.equal(kinds(again.events, "full").length, 0, "the cache was repaired");
  assert.ok(existsSync(b));
});

test("a cached line that parses but whose timestamp differs from the cache is not trusted", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  await run(dir, cache);
  const json = loadJson(cache);
  (json.files[a]!.lines as number[][])[0]![2] = 999;
  saveJson(cache, json);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.entries, (await run(dir, undefined)).entries);
  assert.equal(kinds(warm.events, "full").length, 1);
});

test("a cached line that does not start at a line boundary is not trusted", async () => {
  const { dir, cache } = fixture();
  const first = rec("alpha", 1);
  const a = session(dir, "a", [first, rec("beta", 2)]);
  await run(dir, cache);
  const json = loadJson(cache);
  // Shift the first line's span by one byte: still inside a line, but not a whole one.
  const lines = json.files[a]!.lines as number[][];
  lines[0] = [lines[0]![0]! + 1, lines[0]![1]!, lines[0]![2]!];
  saveJson(cache, json);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["beta", "alpha"]);
});

const fuzzCorpus = (seed: number) => {
  let x = seed;
  const rnd = (n: number) => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0), x % n);
  const files: string[][] = [];
  for (let f = 0; f < 1 + rnd(3); f++) {
    const lines: string[] = [];
    for (let l = 0; l < 1 + rnd(5); l++) lines.push(rec("text " + "ABCD"[rnd(4)] + (rnd(2) ? "" : " x"), 1 + rnd(3)));
    files.push(lines);
  }
  return files;
};

test("equal timestamps and duplicates order as a fresh scan does", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("A", 5), rec("B", 5), rec("A", 5)]);
  const reference = await run(dir, undefined);
  assert.deepEqual(reference.texts, ["B", "A"]);
  await run(dir, cache);
  assert.deepEqual((await run(dir, cache)).texts, reference.texts);
});

test("warm and fresh results are identical on 150 seeded corpora full of ties and duplicates", async () => {
  for (let seed = 1; seed <= 150; seed++) {
    const { dir, cache } = fixture();
    fuzzCorpus(seed).forEach((lines, i) => session(dir, "f" + i, lines));
    const reference = await run(dir, undefined);
    await run(dir, cache);
    const warm = await run(dir, cache);
    assert.deepEqual(warm.entries, reference.entries, `seed ${seed}`);
  }
});

test("the saved cache keeps positions for the newest LINE_BUDGET lines only, and a warm start still matches a fresh scan", async () => {
  const { dir, cache } = fixture();
  const total = LINE_BUDGET + 600;
  const lines: string[] = [];
  for (let i = 0; i < total; i++) lines.push(rec("prompt " + i, i + 1));
  session(dir, "old", lines.slice(0, 700));
  session(dir, "new", lines.slice(700));
  await run(dir, cache);
  const saved = loadJson(cache);
  const kept = Object.values(saved.files).reduce((n, e) => n + (e.lines as unknown[]).length, 0);
  assert.equal(kept, LINE_BUDGET, "the file holds no more lines than the budget derived from the cap");
  assert.equal(Object.values(saved.files).filter((e) => e.pruned === true).length, 1, "only the file that lost lines is marked");
  const warm = await run(dir, cache);
  assert.deepEqual(warm.entries, (await run(dir, undefined)).entries);
  assert.equal(kinds(warm.events, "full").length, 0, "pruned lines were not needed, so nothing was re-read in full");
});

test("when the kept lines hold too few unique prompts, pruned files are read in full and nothing is lost", async () => {
  const { dir, cache } = fixture();
  const old: string[] = [];
  for (let i = 0; i < 5000; i++) old.push(rec("old prompt " + i, i + 1));
  const fresh: string[] = [];
  for (let i = 0; i < LINE_BUDGET; i++) fresh.push(rec("recent prompt " + (i % 9000), 10_000 + i));
  const o = session(dir, "old", old);
  session(dir, "new", fresh);
  await run(dir, cache);
  assert.equal(loadJson(cache).files[o]!.pruned, true);
  const warm = await run(dir, cache);
  const reference = await run(dir, undefined);
  assert.equal(reference.entries.length, 10_000);
  assert.deepEqual(warm.entries, reference.entries, "the 1,000 newest old prompts are present");
  assert.deepEqual(kinds(warm.events, "full").map((e) => e.file), [o], "only the pruned file was read in full");
});

test("pruneLines leaves a cache within the budget untouched", () => {
  const entry: CacheEntry = { ino: 1, size: 10, mtimeMs: 1, scannedAt: 1, offset: 10, headLen: 10, head: "h", lines: [[0, 5, 1]] };
  const files = new Map([["a", entry]]);
  assert.equal(pruneLines(files), files);
});

test("the head hash is salted per cache and the file is owner-only", async () => {
  const one = fixture();
  const two = fixture();
  for (const f of [one, two]) session(f.dir, "a", [rec("short first prompt", 1)]);
  await run(one.dir, one.cache);
  await run(two.dir, two.cache);
  const a = loadJson(one.cache);
  const b = loadJson(two.cache);
  assert.notEqual(a.salt, b.salt);
  const headA = Object.values(a.files)[0]!.head;
  assert.notEqual(headA, Object.values(b.files)[0]!.head, "same bytes, different salts, different hashes");
  const bytes = readFileSync(join(one.dir, "a.jsonl"));
  assert.notEqual(headA, createHash("sha256").update(bytes).digest("base64"), "not the plain hash of the head");
  assert.equal(headA, hashHead(bytes, a.salt));
  assert.equal(statSync(one.cache).mode & 0o777, 0o600);
  // Reusing a cache keeps its salt, so its hashes stay valid.
  await run(one.dir, one.cache);
  assert.equal(loadJson(one.cache).salt, a.salt);
});

test("a nothing-changed warm start does not rewrite the cache; a change does", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  await run(dir, cache);
  const inode = statSync(cache).ino;
  await run(dir, cache);
  assert.equal(statSync(cache).ino, inode, "an unchanged load leaves the file alone");
  appendFileSync(a, rec("beta", 2) + "\n");
  await run(dir, cache);
  assert.notEqual(statSync(cache).ino, inode, "a changed load rewrites it by rename");
});

test("an empty sessions directory with no cache writes none", async () => {
  const { dir, cache } = fixture();
  const first = await run(dir, cache);
  assert.deepEqual(first.texts, []);
  assert.equal(existsSync(cache), false);
});

const entryOf = async (mutate: (e: Record<string, unknown>) => void) => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1), rec("beta", 2)]);
  const b = session(dir, "b", [rec("other", 3)]);
  await run(dir, cache);
  const json = loadJson(cache);
  // No lines, so only the field under test can make the entry invalid.
  json.files[a]!.lines = [];
  mutate(json.files[a]!);
  saveJson(cache, json);
  return { dir, cache, a, b, saved: await readCache(cache, dir) };
};

for (const [name, mutate] of [
  ["ino as a string", (e) => (e.ino = "1")],
  ["a negative ino", (e) => (e.ino = -1)],
  ["a fractional ino", (e) => (e.ino = 1.5)],
  ["size as a string", (e) => (e.size = "999999999")],
  ["a negative size", (e) => (e.size = -1)],
  ["offset as a string", (e) => (e.offset = "9")],
  ["offset beyond size", (e) => (e.offset = (e.size as number) + 1)],
  ["headLen as a string", (e) => (e.headLen = "9")],
  ["headLen beyond size", (e) => (e.headLen = (e.size as number) + 1)],
  ["mtimeMs as a string", (e) => (e.mtimeMs = "1")],
  ["mtimeMs null (NaN)", (e) => (e.mtimeMs = null)],
  ["head as a number", (e) => (e.head = 5)],
  ["lines as a string", (e) => (e.lines = "none")],
  ["lines as an object", (e) => (e.lines = {})],
  ["a line that is not an array", (e) => (e.lines = [5])],
  ["a line that is null", (e) => (e.lines = [null])],
  ["a line that is a three-character string", (e) => (e.lines = ["abc"])],
  ["a line of two numbers", (e) => (e.lines = [[1, 2]])],
  ["a line of four numbers", (e) => (e.lines = [[1, 2, 3, 4]])],
  ["a line start as a string", (e) => (e.lines = [["1", 20, 3]])],
  ["a negative line start", (e) => (e.lines = [[-1, 20, 3]])],
  ["a fractional line start", (e) => (e.lines = [[1.5, 20, 3]])],
  ["a line end as a string", (e) => (e.lines = [[1, "20", 3]])],
  ["a line timestamp as a string", (e) => (e.lines = [[1, 20, "3"]])],
  ["a line timestamp null (NaN)", (e) => (e.lines = [[1, 20, null]])],
  ["a line that ends before it starts", (e) => (e.lines = [[20, 10, 3]])],
  ["a line that ends at the offset", (e) => (e.lines = [[1, e.offset, 3]])],
  ["pruned as a string", (e) => (e.pruned = "yes")],
] as [string, (e: Record<string, unknown>) => void][]) {
  test(`readCache drops an entry with ${name}, and keeps the others`, async () => {
    const { a, b, saved } = await entryOf(mutate);
    assert.ok(saved, "the rest of the cache is kept");
    assert.equal(saved.files.has(a), false);
    assert.equal(saved.files.has(b), true);
  });
}

test("readCache drops an entry that is null", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  const b = session(dir, "b", [rec("beta", 2)]);
  await run(dir, cache);
  const json = loadJson(cache);
  (json.files as Record<string, unknown>)[a] = null;
  saveJson(cache, json);
  const saved = await readCache(cache, dir);
  assert.deepEqual([...saved!.files.keys()], [b]);
});

test("readCache accepts a valid entry (control for the table above)", async () => {
  const { a, saved } = await entryOf(() => {});
  assert.equal(saved!.files.has(a), true);
});

for (const [name, mutate] of [
  ["salt missing", (j) => delete j.salt],
  ["salt empty", (j) => (j.salt = "")],
  ["salt a number", (j) => (j.salt = 5)],
  ["writtenAt a string", (j) => (j.writtenAt = "now")],
  ["writtenAt null (NaN)", (j) => (j.writtenAt = null)],
  ["files missing", (j) => delete j.files],
  ["files null", (j) => (j.files = null)],
  ["files an array", (j) => (j.files = [])],
  ["files a string", (j) => (j.files = "x")],
] as [string, (j: Record<string, unknown>) => void][]) {
  test(`readCache ignores a cache with ${name}`, async () => {
    const { dir, cache } = fixture();
    session(dir, "a", [rec("alpha", 1)]);
    await run(dir, cache);
    const json = loadJson(cache) as unknown as Record<string, unknown>;
    mutate(json);
    saveJson(cache, json);
    assert.equal(await readCache(cache, dir), undefined);
  });
}

test("after an append the entry is updated in full: the next load reads nothing and each line is cached once", async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  await run(dir, cache);
  appendFileSync(a, rec("beta", 2) + "\n");
  age(a, OLD + 10); // a different (still old) mtime, so the entry must take the new one
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["beta", "alpha"]);
  const saved = loadJson(cache).files[a]!;
  const st = statSync(a);
  assert.equal(saved.size, st.size);
  assert.equal(saved.offset, st.size);
  assert.equal(saved.mtimeMs, st.mtimeMs);
  assert.equal((saved.lines as unknown[]).length, 2);
  const again = await run(dir, cache);
  assert.deepEqual(again.texts, ["beta", "alpha"]);
  for (const kind of ["full", "head", "tail"] as const) assert.equal(kinds(again.events, kind).length, 0, kind);
});

test("an unreadable file is counted as skipped and the others still load", { skip: process.getuid?.() === 0 }, async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  session(dir, "b", [rec("beta", 2)]);
  chmodSync(a, 0);
  try {
    const result = await run(dir, cache);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.texts, ["beta"]);
  } finally {
    chmodSync(a, 0o644);
  }
});

test("a file that stays inconsistent after a full read is dropped for this load, and the load ends", { timeout: 15_000 }, async () => {
  const { dir, cache } = fixture();
  const a = session(dir, "a", [rec("alpha", 1)]);
  session(dir, "b", [rec("beta", 2)]);
  // A reader that disagrees with the disk: its offsets never match the real file.
  const liar: ReadSessionFile = async (file) =>
    file === a ? Buffer.from(rec("a view of the file that is much longer than the real one", 1) + "\n") : readFileSync(file);
  const result = await run(dir, cache, { readFile: liar });
  assert.deepEqual(result.texts, ["beta"]);
  assert.equal(result.skipped, 0);
  assert.equal(Object.keys(loadJson(cache).files).includes(a), false, "the inconsistent entry is not saved");
});

test("cached spans that are whole JSON but not whole lines are not trusted (boundary checks)", async () => {
  const { dir, cache } = fixture();
  const a = join(dir, "a.jsonl");
  const b = join(dir, "b.jsonl");
  const build = () => {
    writeFileSync(a, "   " + rec("alpha", 1) + "\n");
    writeFileSync(b, rec("beta", 2) + "   \n");
    age(a);
    age(b);
  };
  build();
  await run(dir, cache);
  const json = loadJson(cache);
  (json.files[a]!.lines as number[][])[0]![0]! += 1; // starts one byte into the indentation
  saveJson(cache, json);
  const lead = await run(dir, cache);
  assert.deepEqual(kinds(lead.events, "full").map((e) => e.file), [a], "a span not preceded by a newline is rejected");
  const json2 = loadJson(cache);
  (json2.files[b]!.lines as number[][])[0]![1]! -= 1; // ends one byte before the newline
  saveJson(cache, json2);
  const trail = await run(dir, cache);
  assert.deepEqual(kinds(trail.events, "full").map((e) => e.file), [b], "a span not followed by a newline is rejected");
  assert.deepEqual(trail.texts, ["beta", "alpha"]);
});

test("a failed line check stops the pass at the end of its chunk, then the file is read in full once", async () => {
  const { dir, cache } = fixture();
  const lines: string[] = [];
  for (let i = 1; i <= 600; i++) lines.push(rec("prompt " + i, i));
  const a = session(dir, "a", lines);
  await run(dir, cache);
  const json = loadJson(cache);
  const cached = json.files[a]!.lines as number[][];
  cached[cached.length - 1]![2] = 99_999_999_999_999; // the newest line now disagrees with its prompt, and sorts first
  saveJson(cache, json);
  const warm = await run(dir, cache);
  assert.equal(warm.texts.length, 600);
  assert.equal(kinds(warm.events, "line").length, 256 + 600, "one chunk before the stop, then a clean pass");
});

test("a tie at the cap boundary keeps the same prompts a fresh scan keeps", async () => {
  const { dir, cache } = fixture();
  const lines = [rec("tie 0", 1), rec("tie 1", 1), rec("tie 2", 1)];
  for (let i = 0; i < MAX_HISTORY - 2; i++) lines.push(rec("later " + i, 2 + i));
  session(dir, "a", lines);
  const reference = await run(dir, undefined);
  assert.equal(reference.entries.length, MAX_HISTORY);
  assert.equal(reference.texts.includes("tie 0"), false, "a fresh scan drops the earliest of the tied oldest prompts");
  await run(dir, cache);
  const warm = await run(dir, cache);
  assert.deepEqual(warm.entries, reference.entries);
});

test("a file that disappears between the stat sweep and the line reads is dropped from the saved cache", async () => {
  const { dir, cache } = fixture();
  session(dir, "a", [rec("alpha", 5)]);
  const b = session(dir, "b", [rec("beta", 1)]);
  await run(dir, cache);
  let removed = false;
  const warm = await run(dir, cache, {
    onRead: (e) => {
      if (e.kind === "line" && !removed) {
        removed = true;
        unlinkSync(b);
      }
    },
  });
  assert.deepEqual(warm.texts, ["alpha"]);
  assert.equal(warm.skipped, 0, "a vanished file is not a skipped file");
  assert.equal(Object.keys(loadJson(cache).files).includes(b), false);
});

test("pruneLines keeps the later arrival among equal timestamps", () => {
  const mk = (n: number): CacheEntry => ({
    ino: 1,
    size: 100,
    mtimeMs: 1,
    scannedAt: 1,
    offset: 100,
    headLen: 10,
    head: "h",
    lines: Array.from({ length: n }, (_, i): [number, number, number] => [i * 2, i * 2 + 1, 7]),
  });
  const files = new Map([["a", mk(LINE_BUDGET)], ["b", mk(10)]]);
  const pruned = pruneLines(files);
  assert.equal(pruned.get("a")!.lines.length, LINE_BUDGET - 10, "the earliest arrivals of file a are dropped, file b's all kept");
  assert.equal(pruned.get("b")!.lines.length, 10);
  assert.equal(pruned.get("a")!.pruned, true);
  assert.equal(pruned.get("b")!.pruned, undefined);
});

test("the hashed head is capped at 4 KiB however large the file", async () => {
  const { dir, cache } = fixture();
  const a = join(dir, "a.jsonl");
  writeFileSync(a, [header(), rec("alpha", 1)].join("\n") + "\n");
  age(a);
  await run(dir, cache);
  const saved = loadJson(cache).files[a]!;
  assert.ok((saved.size as number) > 4096);
  assert.equal(saved.headLen, 4096);
});

test("a cache built when a skill block read as its args alone is rebuilt once, and then recalls the command (#38)", async () => {
  const { dir, cache } = fixture();
  const skill = '<skill name="review" location="/s/SKILL.md">\nsynthetic body\n</skill>';
  const a = session(dir, "a", [rec("alpha", 1), rec(skill, 2), rec(skill + "\n\nfix it", 3)]);
  // The extractor of CACHE_VERSION 3: a skill-only message is no prompt and the text after a block is the prompt.
  const legacy = new PromptHistoryStore((s, signal) =>
    loadSessionPrompts(dir, s, (e) => {
      const m = (e as { message?: { content?: string }; timestamp: string }).message!;
      const args = /^<skill [^>]*>\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(m.content!);
      const text = args ? args[1] : m.content;
      return text ? { text, timestamp: Date.parse((e as { timestamp: string }).timestamp) } : undefined;
    }, { signal, cache: { path: cache } }),
  );
  await legacy.load();
  assert.deepEqual(legacy.entriesDescending().map((e) => e.text), ["fix it", "alpha"], "the old cache lacks the skill-only line");
  writeFileSync(cache, readFileSync(cache, "utf8").replace(`"version":${CACHE_VERSION}`, '"version":3'));
  const warm = await run(dir, cache);
  assert.deepEqual(warm.texts, ["/skill:review fix it", "/skill:review", "alpha"]);
  assert.deepEqual(kinds(warm.events, "full").map((e) => e.file), [a], "the stale file is read in full once");
  const again = await run(dir, cache);
  assert.deepEqual(again.texts, ["/skill:review fix it", "/skill:review", "alpha"]);
  assert.equal(kinds(again.events, "full").length, 0, "and the cache was rebuilt");
});
