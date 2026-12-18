import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import type { PromptArchive } from "../extensions/history-archive.ts";
import { loadSessionPrompts } from "../extensions/session-loader.ts";
import { extractUserPrompt } from "../extensions/session-prompts.ts";

// Up/Down reads the store, so the store's load must never wait on the archive: not on its opening
// (worker start, node:sqlite import, schema rebuild) and not on its fill.

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-path-"));
after(() => rmSync(root, { recursive: true, force: true }));

const entry = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms, timestamp: new Date(Date.UTC(2026, 0, 1) + ms).toISOString(), message: { role: "user", content: text } });

// A loader that waited on the archive would hang here, so the test fails on its own timeout instead.
test("the store loads while the archive is still opening, and the fill starts once it opens", { timeout: 5000 }, async () => {
  const dir = join(root, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.jsonl"), [entry("first", 1), entry("second", 2)].join("\n") + "\n");
  let open: (archive: PromptArchive) => void = () => {};
  const opening = new Promise<PromptArchive>((resolve) => (open = resolve));
  const fills: string[][] = [];
  const archive = { fill: (_root: string, files: string[]) => (fills.push(files), Promise.resolve()) } as unknown as PromptArchive;
  let filled: PromptArchive | undefined;
  const store = new PromptHistoryStore((s, signal) => loadSessionPrompts(dir, s, extractUserPrompt, { signal, archive: () => opening, onArchiveFill: (a) => (filled = a) }));
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["second", "first"]);
  assert.equal(fills.length, 0, "nothing to fill until the archive opens");
  open(archive);
  await opening;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fills, [[join(dir, "a.jsonl")]]);
  assert.equal(filled, archive);
});
