import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildStore } from "../extensions/session-history.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-wiring-"));
after(() => rmSync(root, { recursive: true, force: true }));

const entry = (text: string, id: string) =>
  JSON.stringify({ type: "message", id, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: text } });

test("the store built for the session files drops pelegate envelopes and keeps typed prompts", async () => {
  const dir = join(root, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "s1.jsonl"),
    [entry("typed prompt", "a"), entry('<pelegate from="agent-a">\nsynthetic message</pelegate>', "b")].join("\n"),
  );
  const store = buildStore(dir, () => assert.fail("no session file should be skipped"));
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => e.text), ["typed prompt"]);
});
