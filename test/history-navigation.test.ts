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

test("reselect keeps the selected prompt when it is still listed", () => {
  const list = [{ text: "b", timestamp: 2 }, { text: "a", timestamp: 1 }];
  assert.equal(reselect(0, "a", list), 1);
  assert.equal(reselect(0, "gone", list), 0);
  assert.equal(reselect(0, undefined, list), 0);
});
