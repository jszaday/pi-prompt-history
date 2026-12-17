import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { collectSessionFiles, loadSessionPrompts } from "../extensions/session-loader.ts";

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
  assert.equal(store.skippedFiles, 0, "an aborted read is not a skipped file");
});

/** Counts event-loop turns that happen while `work` runs. */
async function loopTurnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let running = true;
  const spin = () => {
    turns++;
    if (running) setImmediate(spin);
  };
  setImmediate(spin);
  await work();
  running = false;
  return turns;
}

test("walking the tree does not block the event loop", async () => {
  const dir = join(root, "wide");
  for (let i = 0; i < 40; i++) {
    mkdirSync(join(dir, "p" + i), { recursive: true });
    writeFileSync(join(dir, "p" + i, "s.jsonl"), line("x" + i, i));
  }
  let files: string[] = [];
  const turns = await loopTurnsDuring(async () => {
    files = await collectSessionFiles(dir);
  });
  assert.equal(files.length, 40);
  assert.ok(turns > 0, "the event loop must turn while the walk runs");
});

test("the walk follows a symlink loop once", async () => {
  const dir = join(root, "loop");
  mkdirSync(join(dir, "a"), { recursive: true });
  writeFileSync(join(dir, "a", "s.jsonl"), line("x", 1));
  symlinkSync(dir, join(dir, "a", "back"));
  assert.deepEqual(await collectSessionFiles(dir), [join(dir, "a", "s.jsonl")]);
});

test("the loader yields to the event loop between files, one file at a time, in walk order", async () => {
  const dir = join(root, "many");
  mkdirSync(dir, { recursive: true });
  const names = Array.from({ length: 12 }, (_, i) => String(i).padStart(2, "0") + ".jsonl");
  for (const name of names) writeFileSync(join(dir, name), "");
  // Count loop turns from the reader itself, so the walk before the first read cannot supply them.
  let turns = 0;
  let running = true;
  const spin = () => {
    turns++;
    if (running) setImmediate(spin);
  };
  setImmediate(spin);
  const seenAt: number[] = [];
  const order: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const readFile = async (file: string) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    seenAt.push(turns);
    order.push(file);
    await Promise.resolve(); // no real I/O, so only an explicit yield lets the loop turn
    inFlight--;
    return line("p", 1);
  };
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extract, { readFile }));
  await store.load();
  running = false;
  assert.equal(peak, 1, "files are read one at a time");
  assert.deepEqual([...order].sort(), names.map((n) => join(dir, n)).sort(), "every file is read once");
  assert.deepEqual(order, await collectSessionFiles(dir), "files are read in the order the walk produces them");
  for (let i = 1; i < seenAt.length; i++) {
    assert.ok(seenAt[i]! > seenAt[i - 1]!, `the event loop must turn between file ${i - 1} and ${i}`);
  }
});

test("a pre-aborted signal stops the directory walk", async () => {
  const dir = join(root, "abortwalk");
  mkdirSync(join(dir, "p"), { recursive: true });
  writeFileSync(join(dir, "p", "s.jsonl"), line("x", 1));
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await collectSessionFiles(dir, { signal: controller.signal }), []);
});

/** A signal that reads as aborted from its fourth check on, to abort inside the recursive walk. */
function abortsOnFourthCheck(): { signal: AbortSignal; checks: () => number } {
  let checks = 0;
  const signal = {
    get aborted() {
      return ++checks > 3;
    },
  } as AbortSignal;
  return { signal, checks: () => checks };
}

function treeWithOneSubdir(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "a"), { recursive: true });
  for (const f of ["1", "2", "3"]) writeFileSync(join(dir, "a", f + ".jsonl"), line("x" + f, 1));
  return dir;
}

test("an abort during the walk stops the recursive call too", async () => {
  // Checks: top entry, top loop over "a", a's entry, a's loop over its first file (aborted).
  const dir = treeWithOneSubdir("abortdeep");
  const { signal } = abortsOnFourthCheck();
  assert.deepEqual(await collectSessionFiles(dir, { signal }), []);
});

test("the loader passes its signal to the walk", async () => {
  const dir = treeWithOneSubdir("abortloader");
  const { signal, checks } = abortsOnFourthCheck();
  let reads = 0;
  const readFile = async () => {
    reads++;
    return line("p", 1);
  };
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extract, { signal, readFile }));
  await store.load();
  assert.equal(reads, 0, "an abort inside the walk leaves no files to read");
  assert.equal(checks(), 4);
});

/** An fs-style error with a code. */
const fsError = (code: string) => Object.assign(new Error("synthetic " + code), { code });

test("unreadable files are counted as skipped; a file deleted mid-load and an abort are not", async () => {
  const dir = join(root, "skips");
  mkdirSync(dir, { recursive: true });
  for (const name of ["ok", "denied", "gone"]) writeFileSync(join(dir, name + ".jsonl"), "");
  const readFile = async (file: string) => {
    if (file.endsWith("denied.jsonl")) throw fsError("EACCES");
    if (file.endsWith("gone.jsonl")) throw fsError("ENOENT");
    return line("p", 1);
  };
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extract, { readFile }));
  await store.load();
  assert.equal(store.skippedFiles, 1);
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["p"]);
});

test("a directory that cannot be listed is counted as skipped", async () => {
  const dir = join(root, "skipdir");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "notadir"), "");
  // A dangling symlink is not a failure; a regular file asked to be a directory root is.
  const store = new PromptHistoryStore((s) => loadSessionPrompts(join(dir, "notadir"), s, extract));
  await store.load();
  assert.equal(store.skippedFiles, 1);
});

test("a missing sessions directory loads nothing and does not throw", async () => {
  const store = new PromptHistoryStore((s) => loadSessionPrompts(join(root, "absent"), s, extract));
  await store.load();
  assert.deepEqual(store.entriesDescending(), []);
  assert.equal(store.skippedFiles, 0, "a missing directory is not a failure");
});
