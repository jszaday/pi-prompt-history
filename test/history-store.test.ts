import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { PromptHistoryStore } from "../extensions/history-store.ts";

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
