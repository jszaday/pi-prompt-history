import assert from "node:assert/strict";
import { test } from "node:test";
import { extractUserPrompt } from "../extensions/session-prompts.ts";

const msg = (text: string, id: string) => ({
  type: "message",
  id,
  timestamp: "2026-01-01T00:00:00.000Z",
  message: { role: "user", content: [{ type: "text", text }] },
});

// Synthetic session: one entry per case.
const session: unknown[] = [
  msg("fix the flaky test", "typed"),
  msg('<pelegate from="agent-a">\nsynthetic task text\n</pelegate>', "envelope"),
  msg('  \n<pelegate from="agent-b">\nsynthetic reply\n</pelegate>', "padded-envelope"),
  { type: "custom_message", id: "custom", timestamp: "2026-01-01T00:00:00.000Z", customType: "x", content: "synthetic notice" },
  msg("why does <pelegate show up mid-text", "mid-text"),
  msg("what is an <agent-message> tag", "other-tag"),
];

function kept(): string[] {
  return session.flatMap((e) => {
    const p = extractUserPrompt(e);
    return p ? [p.text] : [];
  });
}

test("typed prompts, mid-text mentions and unrelated tags are kept", () => {
  assert.deepEqual(kept(), [
    "fix the flaky test",
    "why does <pelegate show up mid-text",
    "what is an <agent-message> tag",
  ]);
});

test("a pelegate envelope is not a user prompt, with or without leading whitespace", () => {
  assert.equal(extractUserPrompt(session[1]), undefined);
  assert.equal(extractUserPrompt(session[2]), undefined);
});

test("a custom_message entry is skipped", () => {
  assert.equal(extractUserPrompt(session[3]), undefined);
});
