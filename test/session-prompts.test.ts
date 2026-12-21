import assert from "node:assert/strict";
import { test } from "node:test";
import { extractUserPrompt, isPelegateEnvelope } from "../extensions/session-prompts.ts";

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

// PromptHistoryStore.record (history-store.ts) uses this same predicate; its own test covers the live path.
test("isPelegateEnvelope matches envelopes, padded or not, and nothing else", () => {
  assert.equal(isPelegateEnvelope('<pelegate from="agent-a">\nsynthetic</pelegate>'), true);
  assert.equal(isPelegateEnvelope('  \n<pelegate from="agent-b">\nsynthetic'), true);
  assert.equal(isPelegateEnvelope("fix the flaky test"), false);
  assert.equal(isPelegateEnvelope("why does <pelegate show up mid-text"), false);
  assert.equal(isPelegateEnvelope(""), false);
});

const skillBlock = (rest: string) => `<skill name="review" location="/s/review/SKILL.md">\nReferences are relative to /s/review.\n\nsynthetic skill body\n</skill>${rest}`;

test("a skill block reads as the /skill: command that produced it (#1, #38)", () => {
  assert.equal(extractUserPrompt(msg(skillBlock(""), "skill-only"))?.text, "/skill:review");
  assert.equal(extractUserPrompt(msg(skillBlock("\n\nfix the flaky test"), "skill-args"))?.text, "/skill:review fix the flaky test");
  assert.equal(extractUserPrompt(msg(skillBlock("\n\n  fix\nit  "), "skill-multi"))?.text, "/skill:review fix\nit", "args are trimmed, inner newlines kept");
});

test("a prompt that merely mentions a skill tag is kept whole (#1)", () => {
  const text = 'why does <skill name="x" location="y"> break parsing';
  assert.equal(extractUserPrompt(msg(text, "mention"))?.text, text);
});

test("text blocks join with no separator, as pi joins them, so a replay matches (#5)", () => {
  const entry = { type: "message", id: "m", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } };
  assert.equal(extractUserPrompt(entry)?.text, "ab");
});
