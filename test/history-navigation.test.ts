import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryNavigator, reselect, type NavigationHost } from "../extensions/history-navigation.ts";
import { PromptHistoryStore } from "../extensions/history-store.ts";

/** A store whose load finishes when `finish()` is called. */
function gatedStore(prompts: string[]) {
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  const store = new PromptHistoryStore(async (s) => {
    prompts.forEach((p, i) => s.add(p, i + 1));
    await gate;
  });
  return { store, finish };
}

function fakeHost(initial = ""): NavigationHost & { text: string; sets: string[] } {
  const host = {
    text: initial,
    sets: [] as string[],
    getDraftText: () => host.text,
    setText: (t: string) => {
      host.text = t;
      host.sets.push(t);
    },
    requestRender: () => {},
  };
  return host;
}

const tick = () => new Promise((r) => setImmediate(r));

test("Up pressed while loading is replayed once the load ends", async () => {
  const { store, finish } = gatedStore(["first", "second"]);
  const host = fakeHost("draft");
  const nav = new HistoryNavigator(store, host);
  nav.navigate("previous");
  assert.deepEqual(host.sets, []);
  finish();
  await store.load();
  await tick();
  assert.deepEqual(host.sets, ["second"]);
});

test("Up, Up then Down on a loaded store walks back to the newer prompt and then the draft", async () => {
  const store = new PromptHistoryStore(async (s) => {
    s.add("first", 1);
    s.add("second", 2);
  });
  await store.load();
  const host = fakeHost("draft");
  const nav = new HistoryNavigator(store, host);
  nav.navigate("previous");
  nav.navigate("previous");
  nav.navigate("next");
  nav.navigate("next");
  assert.deepEqual(host.sets, ["second", "first", "second", "draft"]);
});

test("Up past the oldest prompt rolls over to the newest", async () => {
  const store = new PromptHistoryStore(async (s) => {
    s.add("first", 1);
    s.add("second", 2);
  });
  await store.load();
  const host = fakeHost();
  const nav = new HistoryNavigator(store, host);
  for (let i = 0; i < 3; i++) nav.navigate("previous");
  assert.deepEqual(host.sets, ["second", "first", "second"]);
});

/** What the editor does for a Down key: step through history or leave it to the cursor. */
function pressDown(nav: HistoryNavigator, onLastLine = true): "navigated" | "left to the cursor" {
  if (!nav.shouldNavigateDown(onLastLine)) return "left to the cursor";
  nav.navigate("next");
  return "navigated";
}

test("Up, Up, Down pressed while loading replay in order, Down included", async () => {
  const { store, finish } = gatedStore(["first", "second"]);
  const host = fakeHost("draft");
  const nav = new HistoryNavigator(store, host);
  nav.navigate("previous");
  nav.navigate("previous");
  assert.equal(pressDown(nav), "navigated", "Down is queued while the load runs");
  finish();
  await store.load();
  await tick();
  assert.deepEqual(host.sets, ["second", "first", "second"]);
});

test("Down as the first key on an unloaded store moves the cursor and does not start the load", () => {
  const { store } = gatedStore(["first"]);
  const nav = new HistoryNavigator(store, fakeHost());
  assert.equal(pressDown(nav), "left to the cursor");
  assert.equal(store.loading, false, "the lazy load must not start");
});

test("a throwing host during the replay is contained", async () => {
  const { store, finish } = gatedStore(["first"]);
  const host = fakeHost();
  host.setText = () => {
    throw new Error("synthetic setText failure");
  };
  const nav = new HistoryNavigator(store, host);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    nav.navigate("previous");
    finish();
    await store.load();
    await tick();
    await tick();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test("Down while loading and not browsing is not queued off the last line", () => {
  const { store } = gatedStore(["first"]);
  const nav = new HistoryNavigator(store, fakeHost());
  assert.equal(pressDown(nav, false), "left to the cursor");
});

test("any other key clears the queued presses, so the replay does not overwrite typed text", async () => {
  const { store, finish } = gatedStore(["first", "second"]);
  const host = fakeHost("draft");
  const nav = new HistoryNavigator(store, host);
  nav.navigate("previous");
  host.text = "draft typed meanwhile";
  nav.reset(); // the editor calls this for any key that is not Up or Down
  finish();
  await store.load();
  await tick();
  assert.deepEqual(host.sets, []);
  assert.equal(host.text, "draft typed meanwhile");
});

test("a press after the queue was cleared is queued and replayed once", async () => {
  const { store, finish } = gatedStore(["first", "second"]);
  const host = fakeHost();
  const nav = new HistoryNavigator(store, host);
  nav.navigate("previous");
  nav.reset();
  nav.navigate("previous");
  finish();
  await store.load();
  await tick();
  assert.deepEqual(host.sets, ["second"]);
});

test("reselect keeps the selected prompt when it is still listed and the user moved the selection", () => {
  const list = [{ text: "b", timestamp: 2 }, { text: "a", timestamp: 1 }];
  assert.equal(reselect(0, "a", list, true), 1);
  assert.equal(reselect(0, "gone", list, true), 0);
  assert.equal(reselect(0, undefined, list, true), 0);
});

test("reselect stays on the newest entry until the user moves the selection", () => {
  const list = [{ text: "newest", timestamp: 3 }, { text: "older", timestamp: 1 }];
  assert.equal(reselect(0, "older", list, false), 0, "an entry that streamed in above must not push the selection down");
});
