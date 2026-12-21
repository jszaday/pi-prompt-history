import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { MAX_HISTORY, PromptHistoryStore } from "../extensions/history-store.ts";
import { extractText } from "../extensions/session-prompts.ts";

const texts = (store: PromptHistoryStore) => store.entriesDescending().map((e) => e.text);

test("load() runs the loader once however often it is called", async () => {
  let runs = 0;
  const store = new PromptHistoryStore(async (s) => {
    runs++;
    s.add("one", 1);
  });
  await Promise.all([store.load(), store.load()]);
  await store.load();
  assert.equal(runs, 1);
  assert.equal(store.loaded, true);
});

test("load() never rejects and keeps what a failing loader had read", async () => {
  const store = new PromptHistoryStore(async (s) => {
    s.add("read before the failure", 1);
    throw new Error("synthetic read failure");
  });
  await store.load();
  assert.equal(store.loaded, true);
  assert.deepEqual(texts(store), ["read before the failure"]);
});

test("entries come back newest first and are deduplicated keeping the latest time", async () => {
  const store = new PromptHistoryStore(async (s) => {
    s.add("old", 1);
    s.add("new", 3);
    s.add("old", 2);
    s.add("  ", 9);
  });
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => [e.text, e.timestamp]), [["new", 3], ["old", 2]]);
});

test("a prompt recorded during the load merges after it, without a duplicate", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const store = new PromptHistoryStore(async (s) => {
    s.add("already on disk", 1);
    await gate;
  });
  const done = store.load();
  store.record("already on disk");
  store.record("typed during the load");
  assert.deepEqual(texts(store), ["already on disk"], "recorded prompts wait for the load");
  release();
  await done;
  assert.deepEqual(texts(store).sort(), ["already on disk", "typed during the load"]);
});

test("a prompt recorded after the load is added once", async () => {
  const store = new PromptHistoryStore();
  await store.load();
  store.record("fresh");
  store.record("fresh");
  assert.deepEqual(texts(store), ["fresh"]);
});

test("a pelegate envelope recorded by a resume, fork or tree replay is not added, before or after the load", async () => {
  const envelope = '<pelegate from="agent-a">\nsynthetic message</pelegate>';
  const store = new PromptHistoryStore(async (s) => s.add("typed prompt", 1));
  store.record(envelope);
  await store.load();
  assert.deepEqual(texts(store), ["typed prompt"], "recorded during the load");
  store.record(envelope);
  store.record("  \n" + envelope);
  store.record("mentions <pelegate mid-text");
  assert.deepEqual(texts(store), ["mentions <pelegate mid-text", "typed prompt"], "recorded after the load; only the mid-text mention is kept");
});

test("entries arriving during a load notify at most once per throttle window, and once more at the end", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const store = new PromptHistoryStore(async (s) => {
      s.add("a", 1);
      s.add("b", 2);
      s.add("c", 3);
      await gate;
    });
    let calls = 0;
    store.subscribe(() => calls++);
    const done = store.load();
    await Promise.resolve();
    assert.equal(calls, 0, "no notification before the window elapses");
    mock.timers.tick(50);
    assert.equal(calls, 1, "three adds in one window notify once");
    release();
    await done;
    assert.equal(calls, 2, "the end of the load notifies once more");
  } finally {
    mock.timers.reset();
  }
});

test("a throwing listener does not break load() or the other listeners", async () => {
  const store = new PromptHistoryStore(async (s) => s.add("a", 1));
  let calls = 0;
  store.subscribe(() => {
    throw new Error("synthetic listener failure");
  });
  store.subscribe(() => calls++);
  await store.load();
  assert.equal(store.loaded, true);
  assert.equal(calls, 1);
});

test("a throwing listener does not break the throttled notification", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const store = new PromptHistoryStore(async (s) => {
      s.add("a", 1);
      await gate;
    });
    let calls = 0;
    store.subscribe(() => {
      throw new Error("synthetic listener failure");
    });
    store.subscribe(() => calls++);
    const done = store.load();
    await Promise.resolve();
    assert.doesNotThrow(() => mock.timers.tick(50));
    assert.equal(calls, 1);
    release();
    await done;
  } finally {
    mock.timers.reset();
  }
});

test("dispose() aborts the loader's signal", async () => {
  let seen: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const store = new PromptHistoryStore(async (_s, signal) => {
    seen = signal;
    await gate;
  });
  const done = store.load();
  assert.equal(seen?.aborted, false, "the signal is live while the load runs");
  store.dispose();
  assert.equal(seen?.aborted, true);
  release();
  await done;
});

test("dispose() drops listeners, so a late end-of-load does not notify", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const store = new PromptHistoryStore(async () => gate);
  let calls = 0;
  store.subscribe(() => calls++);
  const done = store.load();
  store.dispose();
  release();
  await done;
  assert.equal(calls, 0);
});

test("skipped files are reported once, with their count and what to do", async () => {
  const problems: string[] = [];
  const store = new PromptHistoryStore(
    async (s) => {
      s.add("a", 1);
      s.noteSkippedFile();
      s.noteSkippedFile();
    },
    { onProblem: (m) => problems.push(m) },
  );
  await store.load();
  await store.load();
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /skipped 2 session files/);
  assert.match(problems[0]!, /next session/);
});

test("a single skipped file is not pluralised", async () => {
  const problems: string[] = [];
  const store = new PromptHistoryStore(async (s) => s.noteSkippedFile(), { onProblem: (m) => problems.push(m) });
  await store.load();
  assert.match(problems[0]!, /skipped 1 session file\b/);
});

test("a clean load reports no problem", async () => {
  const problems: string[] = [];
  const store = new PromptHistoryStore(async (s) => s.add("a", 1), { onProblem: (m) => problems.push(m) });
  await store.load();
  assert.deepEqual(problems, []);
});

test("a failing loader is reported with its cause, and history keeps what was read", async () => {
  const problems: string[] = [];
  const store = new PromptHistoryStore(
    async (s) => {
      s.add("kept", 1);
      throw new Error("synthetic disk failure");
    },
    { onProblem: (m) => problems.push(m) },
  );
  await store.load();
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /synthetic disk failure/);
  assert.deepEqual(texts(store), ["kept"]);
});

test("a throwing problem handler does not break load()", async () => {
  const store = new PromptHistoryStore(async (s) => s.noteSkippedFile(), {
    onProblem: () => {
      throw new Error("synthetic notify failure");
    },
  });
  await store.load();
  assert.equal(store.loaded, true);
});

test("a disposed store reports nothing", async () => {
  const problems: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const store = new PromptHistoryStore(
    async (s) => {
      s.noteSkippedFile();
      await gate;
    },
    { onProblem: (m) => problems.push(m) },
  );
  const done = store.load();
  store.dispose();
  release();
  await done;
  assert.deepEqual(problems, []);
});

test("an unsubscribed listener is not called", async () => {
  const store = new PromptHistoryStore();
  let calls = 0;
  const off = store.subscribe(() => calls++);
  off();
  await store.load();
  assert.equal(calls, 0);
});

test("each stored entry carries its text folded once, and a later duplicate keeps it", async () => {
  const store = await loadOps([["Mixed CASE İ Σ", 1], ["Mixed CASE İ Σ", 2], ["  Plain  ", 3]]);
  assert.deepEqual(store.entriesDescending().map((e) => [e.text, e.folded]), [["Plain", "plain"], ["Mixed CASE İ Σ", "mixed case i̇ σ"]]);
});

// Strings are compared by value, so sharing cannot be seen with ===; the heap shows it.
test("an already-lowercase prompt shares its text with the folded copy instead of doubling it", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const COUNT = 20;
  const SIZE = 1_000_000;
  const texts: string[] = [];
  for (let i = 0; i < COUNT; i++) {
    const text = "p" + i + "a".repeat(SIZE);
    text.indexOf("z"); // flatten the concatenation so it is one buffer
    texts.push(text);
  }
  gc();
  const before = process.memoryUsage().heapUsed;
  const store = new PromptHistoryStore();
  for (let i = 0; i < COUNT; i++) store.add(texts[i]!, i);
  gc();
  const added = process.memoryUsage().heapUsed - before;
  assert.equal(store.entriesDescending().length, COUNT);
  assert.ok(store.entriesDescending().every((e) => e.folded === e.text));
  // A second copy would add COUNT * SIZE = 20 MB; sharing adds only the entries and map keys.
  assert.ok(added < (COUNT * SIZE) / 4, `added ${added} bytes of heap for ${COUNT} lowercase prompts of ${SIZE} characters`);
});

// The order the store had when it re-sorted on every add: push, then a stable sort by time, then drop the oldest over the cap.
function referenceOrder(ops: [string, number][]): [string, number][] {
  const list: { text: string; timestamp: number }[] = [];
  for (const [text, timestamp] of ops) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    const existing = list.find((e) => e.text === trimmed);
    if (existing) existing.timestamp = Math.max(existing.timestamp, timestamp);
    else list.push({ text: trimmed, timestamp });
    list.sort((a, b) => a.timestamp - b.timestamp);
    while (list.length > MAX_HISTORY) list.shift();
  }
  return list.reverse().map((e) => [e.text, e.timestamp]);
}

const stored = (store: PromptHistoryStore) => store.entriesDescending().map((e) => [e.text, e.timestamp]);

async function loadOps(ops: [string, number][]): Promise<PromptHistoryStore> {
  const store = new PromptHistoryStore(async (s) => {
    for (const [text, timestamp] of ops) s.add(text, timestamp);
  });
  await store.load();
  return store;
}

test("an out-of-order add lands at its time, not at the end", async () => {
  const store = await loadOps([["b", 20], ["d", 40], ["a", 10], ["c", 30], ["e", 50]]);
  assert.deepEqual(texts(store), ["e", "d", "c", "b", "a"]);
});

test("equal timestamps keep arrival order, the later arrival counting as newer", async () => {
  const store = await loadOps([["first", 5], ["second", 5], ["later", 9], ["third", 5], ["fourth", 5]]);
  assert.deepEqual(texts(store), ["later", "fourth", "third", "second", "first"]);
});

test("a duplicate with a later time moves up to its new time and past entries it now outranks", async () => {
  const store = await loadOps([["a", 1], ["b", 2], ["c", 3], ["a", 2]]);
  // a ties b at time 2 but was stored first, so it stays older than b.
  assert.deepEqual(stored(store), [["c", 3], ["b", 2], ["a", 2]]);
  const moved = await loadOps([["a", 1], ["b", 2], ["c", 3], ["a", 3]]);
  assert.deepEqual(stored(moved), [["c", 3], ["a", 3], ["b", 2]]);
  const past = await loadOps([["a", 1], ["b", 2], ["c", 3], ["a", 7]]);
  assert.deepEqual(stored(past), [["a", 7], ["c", 3], ["b", 2]]);
});

test("a duplicate with an equal or older time changes neither time nor position", async () => {
  const store = await loadOps([["a", 5], ["b", 5], ["c", 6], ["a", 5], ["b", 1]]);
  assert.deepEqual(stored(store), [["c", 6], ["b", 5], ["a", 5]]);
});

test("a duplicate inside a run of equal times is found by identity and reordered", async () => {
  const store = await loadOps([["a", 4], ["b", 4], ["c", 4], ["d", 4], ["b", 5]]);
  assert.deepEqual(stored(store), [["b", 5], ["d", 4], ["c", 4], ["a", 4]]);
});

test("the cap drops the oldest entries, and among equal times the earliest arrivals", async () => {
  const ops: [string, number][] = [];
  for (let i = 0; i < MAX_HISTORY + 3; i++) ops.push(["p" + i, 100]);
  const store = await loadOps(ops);
  const kept = texts(store);
  assert.equal(kept.length, MAX_HISTORY);
  assert.equal(kept[0], "p" + (MAX_HISTORY + 2));
  assert.equal(kept[kept.length - 1], "p3");
  assert.equal(store.has("p2"), false, "an evicted prompt can be added again later");
});

test("over the cap, an entry older than everything stored is dropped at once, and an evicted prompt is forgotten", async () => {
  const ops: [string, number][] = [];
  for (let i = 0; i < MAX_HISTORY; i++) ops.push(["p" + i, 1000 + i]);
  ops.push(["ancient", 1]);
  const store = await loadOps(ops);
  assert.equal(store.has("ancient"), false);
  assert.equal(store.entriesDescending().length, MAX_HISTORY);
  store.add("ancient", 20_000);
  assert.deepEqual(stored(store).slice(0, 2), [["ancient", 20_000], ["p" + (MAX_HISTORY - 1), 1000 + MAX_HISTORY - 1]]);
  assert.equal(store.has("p0"), false, "the cap evicted the oldest entry to make room");
});

test("a bumped duplicate survives eviction that would have dropped it at its old time", async () => {
  const ops: [string, number][] = [["keep", 1]];
  for (let i = 0; i < MAX_HISTORY - 1; i++) ops.push(["p" + i, 100 + i]);
  ops.push(["keep", 99_999]);
  ops.push(["extra", 50_000]);
  const store = await loadOps(ops);
  assert.equal(store.has("keep"), true);
  assert.equal(store.has("p0"), false, "the oldest remaining entry was evicted instead");
  assert.deepEqual(stored(store).slice(0, 2), [["keep", 99_999], ["extra", 50_000]]);
});

test("random adds in any order match the order the re-sorting store produced, with and without the cap", async () => {
  let seed = 12345;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (const [count, texts_, times] of [[400, 60, 25], [MAX_HISTORY + 600, MAX_HISTORY + 200, 3000]] as const) {
    const ops: [string, number][] = [];
    for (let i = 0; i < count; i++) ops.push(["t" + Math.floor(rand() * texts_), Math.floor(rand() * times)]);
    const store = await loadOps(ops);
    assert.deepEqual(stored(store), referenceOrder(ops), `count=${count}`);
  }
});

const SKILL = '<skill name="review" location="/s/SKILL.md">\nsynthetic body\n</skill>';

test("a replayed skill block equals the command as typed, so it is recorded once (#38)", async () => {
  const store = await loadOps([]);
  store.record("/skill:review fix it"); // as pi hands it to the editor
  store.record(SKILL + "\n\nfix it"); // as a resume, fork or tree replays it
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["/skill:review fix it"]);
});

test("a bare skill command is recalled, and its replay adds nothing (#38)", async () => {
  const store = await loadOps([]);
  store.record(SKILL);
  store.record("/skill:review");
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["/skill:review"]);
});

test("negative control: a different skill or different args is a different prompt (#38)", async () => {
  const store = await loadOps([]);
  store.record("/skill:review fix it");
  store.record(SKILL + "\n\nfix that");
  store.record(SKILL.replace('"review"', '"other"') + "\n\nfix it");
  assert.deepEqual(store.entriesDescending().map((e) => e.text).sort(), ["/skill:other fix it", "/skill:review fix it", "/skill:review fix that"]);
});

test("prompts differing only by newlines are distinct (#5)", async () => {
  const store = await loadOps([]);
  store.record("a\nb");
  assert.equal(store.has("ab"), false);
  store.record("ab");
  assert.deepEqual(store.entriesDescending().map((e) => e.text).sort(), ["a\nb", "ab"]);
});

test("a replayed multi-block prompt joined as pi joins it matches the stored prompt (#5)", async () => {
  const store = await loadOps([["ab", 1]]);
  store.record(extractText([{ type: "text", text: "a" }, { type: "text", text: "b" }]));
  assert.deepEqual(texts(store), ["ab"]);
});
