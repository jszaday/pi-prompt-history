import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { claudeHistoryPath, claudeImportEnabled, loadClaudeHistory, parseClaudeHistoryLine } from "../extensions/claude-history.ts";
import { HistoryNavigator } from "../extensions/history-navigation.ts";
import { PromptHistoryStore } from "../extensions/history-store.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-claude-"));
after(() => rmSync(root, { recursive: true, force: true }));

// Synthetic records in the shape described in claude-history.ts; no real log is read.
const rec = (display: unknown, timestamp: unknown = 1000) => JSON.stringify({ display, timestamp, project: "/synthetic/project", pastedContents: {} });
const envelope = '<pelegate from="agent-a">\nsynthetic message</pelegate>';

function logFile(name: string, lines: string[]): string {
  const path = join(root, name);
  writeFileSync(path, lines.join("\n"));
  return path;
}

async function storeWith(path: string, pi: [string, number][] = []): Promise<PromptHistoryStore> {
  const store = new PromptHistoryStore(async (s) => {
    for (const [text, t] of pi) s.add(text, t);
  });
  let imported: Promise<void> = Promise.resolve();
  store.setImporter((sink, signal) => (imported = loadClaudeHistory(path, sink, signal)));
  await store.load();
  await imported; // the import no longer holds load(), so wait for it here
  return store;
}

const texts = (entries: { text: string }[]) => entries.map((e) => e.text);

test("a log line yields its typed text and millisecond timestamp", () => {
  assert.deepEqual(parseClaudeHistoryLine(rec("  fix the build \n", 1700000000000)), { text: "fix the build", timestamp: 1700000000000 });
  assert.deepEqual(parseClaudeHistoryLine(rec("iso time", "2024-01-02T03:04:05.000Z")), { text: "iso time", timestamp: Date.parse("2024-01-02T03:04:05.000Z") });
  assert.deepEqual(parseClaudeHistoryLine(rec("no time", "not a time")), { text: "no time", timestamp: 0 });
});

test("malformed, empty and non-prompt lines are skipped without throwing", () => {
  for (const bad of ["", "   ", "not json", "{broken", "[]", "null", "42", '"str"', "{}", rec(42), rec(null), rec(""), rec("   ")]) {
    assert.equal(parseClaudeHistoryLine(bad), undefined, bad);
  }
});

test("a pelegate envelope is excluded; a prompt that merely mentions it is kept", () => {
  assert.equal(parseClaudeHistoryLine(rec(envelope)), undefined);
  assert.equal(parseClaudeHistoryLine(rec("  " + envelope)), undefined);
  assert.equal(parseClaudeHistoryLine(rec("why does <pelegate from=\"x\"> show up?"))?.text, 'why does <pelegate from="x"> show up?');
});

test("the loader skips bad lines between good ones and imports the rest", async () => {
  const path = logFile("mixed.jsonl", [rec("first", 1), "garbage", rec(envelope, 2), "", rec("second", 3)]);
  const store = await storeWith(path);
  assert.deepEqual(texts(store.searchEntriesDescending()), ["second", "first"]);
});

test("imported prompts are marked and search-only: Up/Down never returns one", async () => {
  const path = logFile("searchonly.jsonl", [rec("from claude", 5), rec("also claude", 6)]);
  const store = await storeWith(path, [["from pi", 4]]);

  const search = store.searchEntriesDescending();
  assert.deepEqual(texts(search), ["also claude", "from claude", "from pi"]);
  assert.deepEqual(search.map((e) => e.source), ["claude", "claude", undefined]);

  assert.deepEqual(texts(store.entriesDescending()), ["from pi"]);
  const shown: string[] = [];
  const nav = new HistoryNavigator(store, { getDraftText: () => "", setText: (t) => shown.push(t), requestRender: () => {} });
  nav.navigate("previous");
  nav.navigate("previous");
  nav.navigate("previous");
  assert.deepEqual(shown, ["from pi", "from pi", "from pi"]);
});

test("imported prompts do not count toward the cap or displace pi prompts", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => rec("claude " + i, 100 + i));
  const store = await storeWith(logFile("cap.jsonl", lines), [["only pi", 1]]);
  assert.equal(store.searchEntriesDescending().length, 51);
  assert.deepEqual(texts(store.entriesDescending()), ["only pi"]);
});

test("a prompt that pi already holds is listed once, as the pi entry", async () => {
  const path = logFile("dupe.jsonl", [rec("same words", 50), rec("claude only", 40), rec("same words", 60)]);
  const store = await storeWith(path, [["same words", 10]]);
  const search = store.searchEntriesDescending();
  assert.deepEqual(texts(search), ["claude only", "same words"]);
  assert.equal(search.find((e) => e.text === "same words")?.source, undefined);
  assert.equal(search.find((e) => e.text === "claude only")?.source, "claude");
});

test("a prompt typed in pi after the load hides the imported twin", async () => {
  const store = await storeWith(logFile("late.jsonl", [rec("typed twice", 5)]));
  assert.deepEqual(store.searchEntriesDescending().map((e) => e.source), ["claude"]);
  store.record("typed twice");
  assert.deepEqual(store.searchEntriesDescending().map((e) => e.source), [undefined]);
});

test("an absent or unreadable log leaves the store unchanged and reports nothing", async () => {
  const problems: string[] = [];
  const missing = new PromptHistoryStore(async (s) => s.add("pi", 1), { onProblem: (m) => problems.push(m) });
  missing.setImporter((sink, signal) => loadClaudeHistory(join(root, "no-such-dir", "history.jsonl"), sink, signal));
  await missing.load();
  assert.deepEqual(texts(missing.searchEntriesDescending()), ["pi"]);

  // A directory where the file should be is unreadable too.
  const asDir = new PromptHistoryStore(async (s) => s.add("pi", 1), { onProblem: (m) => problems.push(m) });
  asDir.setImporter((sink, signal) => loadClaudeHistory(root, sink, signal));
  await asDir.load();
  assert.deepEqual(texts(asDir.searchEntriesDescending()), ["pi"]);

  // An importer that throws must not fail or delay the pi load.
  const throwing = new PromptHistoryStore(async (s) => s.add("pi", 1), { onProblem: (m) => problems.push(m) });
  throwing.setImporter(async () => {
    throw new Error("synthetic import failure");
  });
  await throwing.load();
  assert.deepEqual(texts(throwing.searchEntriesDescending()), ["pi"]);
  assert.deepEqual(problems, []);
});

test("the log path follows CLAUDE_CONFIG_DIR, else the home directory", () => {
  assert.equal(claudeHistoryPath({}, "/h"), join("/h", ".claude", "history.jsonl"));
  assert.equal(claudeHistoryPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/h"), join("/cfg", "history.jsonl"));
  assert.equal(claudeHistoryPath({ CLAUDE_CONFIG_DIR: "  " }, "/h"), join("/h", ".claude", "history.jsonl"));
});

test("the import is on by default and PI_PROMPT_HISTORY_CLAUDE turns it off", () => {
  assert.equal(claudeImportEnabled({}), true);
  assert.equal(claudeImportEnabled({ PI_PROMPT_HISTORY_CLAUDE: "1" }), true);
  for (const off of ["0", "false", "OFF", " no "]) assert.equal(claudeImportEnabled({ PI_PROMPT_HISTORY_CLAUDE: off }), false, off);
});

test("a slow or never-resolving import does not delay load() or Up/Down", async () => {
  const store = new PromptHistoryStore(async (s) => s.add("from pi", 1));
  store.setImporter(() => new Promise<void>(() => {}));
  await store.load();
  assert.equal(store.loaded, true);
  const shown: string[] = [];
  const nav = new HistoryNavigator(store, { getDraftText: () => "", setText: (t) => shown.push(t), requestRender: () => {} });
  nav.navigate("previous");
  assert.deepEqual(shown, ["from pi"]);
});

test("an import that finishes after the pi load reaches search and notifies subscribers", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  const store = new PromptHistoryStore(async (s) => s.add("from pi", 1));
  store.setImporter(async (sink) => {
    await gate;
    sink.addImported("late claude", 5);
  });
  await store.load();
  assert.deepEqual(texts(store.searchEntriesDescending()), ["from pi"]);
  const notified = new Promise<void>((r) => store.subscribe(r));
  finish();
  await notified;
  assert.deepEqual(texts(store.searchEntriesDescending()), ["late claude", "from pi"]);
  assert.deepEqual(texts(store.entriesDescending()), ["from pi"]);
  store.dispose();
});
