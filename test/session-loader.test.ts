import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { loadSessionPrompts } from "../extensions/session-loader.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

// Synthetic extractor: a user line is {"role":"user","text":"...","t":n}.
const extract = (entry: unknown) => {
  const e = entry as { role?: string; text?: string; t?: number };
  return e.role === "user" && e.text ? { text: e.text, timestamp: e.t ?? 0 } : undefined;
};
const line = (text: string, t: number, role = "user") => JSON.stringify({ role, text, t });

test("loads user prompts from nested and symlinked session directories", async () => {
  const dir = join(root, "tree");
  mkdirSync(join(dir, "--proj-a--"), { recursive: true });
  mkdirSync(join(dir, "elsewhere"), { recursive: true });
  writeFileSync(join(dir, "--proj-a--", "s1.jsonl"), [line("alpha", 10), line("assistant text", 11, "assistant"), "not json but \"role\":\"user\""].join("\n"));
  writeFileSync(join(dir, "elsewhere", "s2.jsonl"), line("beta", 20));
  writeFileSync(join(dir, "elsewhere", "notes.txt"), line("ignored", 30));
  symlinkSync(join(dir, "elsewhere"), join(dir, "link"));
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extract));
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["beta", "alpha"]);
});

test("an aborted signal stops the load before the remaining files are read", async () => {
  const dir = join(root, "abort");
  mkdirSync(dir, { recursive: true });
  for (const name of ["a", "b", "c", "d"]) writeFileSync(join(dir, name + ".jsonl"), line("prompt " + name, 1));
  const controller = new AbortController();
  const read: string[] = [];
  const readFile = async (file: string) => {
    read.push(file);
    controller.abort();
    return line("prompt", 1);
  };
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extract, { signal: controller.signal, readFile }));
  await store.load();
  assert.equal(read.length, 1, "no file is read after the abort");
});

test("a missing sessions directory loads nothing and does not throw", async () => {
  const store = new PromptHistoryStore((s) => loadSessionPrompts(join(root, "absent"), s, extract));
  await store.load();
  assert.deepEqual(store.entriesDescending(), []);
});
