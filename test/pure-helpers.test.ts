import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { causeOf, isBusy, isCorrupt, isGone, secondOf } from "../extensions/archive-sqlite.ts";
import { classifyFile, defaultCachePath, RACY_WINDOW_MS, type CacheEntry } from "../extensions/history-cache.ts";
import { reselect } from "../extensions/history-navigation.ts";
import { dedupeKey } from "../extensions/history-store.ts";
import { stripSkillBlock } from "../extensions/session-prompts.ts";

// Pure helpers whose edge cases the integration tests reach only indirectly.

test("dedupeKey trims the ends only: inner newlines and case keep prompts apart (#5)", () => {
  assert.equal(dedupeKey("  fix it \n"), "fix it");
  assert.notEqual(dedupeKey("a\nb"), dedupeKey("ab"));
  assert.notEqual(dedupeKey("Fix"), dedupeKey("fix"));
});

test("stripSkillBlock: reads a block as its /skill: command, leaves lookalikes whole (#1, #38)", () => {
  const block = '<skill name="review" location="/s/SKILL.md">\nbody\n</skill>';
  assert.equal(stripSkillBlock(block), "/skill:review", "no args: the bare command");
  assert.equal(stripSkillBlock(`  ${block}\n\nfix it \n`), "/skill:review fix it", "args are trimmed and follow the command");
  assert.equal(stripSkillBlock(`${block.replace('"review"', '"other"')}\n\nfix it`), "/skill:other fix it", "the name comes from the block");
  const unclosed = '<skill name="review" location="/s/SKILL.md">\nbody';
  assert.equal(stripSkillBlock(unclosed), unclosed, "no closing tag, so not a block");
  const mid = `see ${block}`;
  assert.equal(stripSkillBlock(mid), mid, "a block that does not start the message is typed text");
  // Each newline in pi's parseSkillBlock pattern is required: without it the text is typed text, kept whole.
  const noNewlineAfterOpen = '<skill name="review" location="/s/SKILL.md">body\n</skill>';
  assert.equal(stripSkillBlock(noNewlineAfterOpen), noNewlineAfterOpen, "no newline after the opening tag");
  const noNewlineBeforeClose = '<skill name="review" location="/s/SKILL.md">\nbody</skill>';
  assert.equal(stripSkillBlock(noNewlineBeforeClose), noNewlineBeforeClose, "no newline before the closing tag");
  assert.equal(stripSkillBlock(`${block}\nno blank line`), `${block}\nno blank line`, "text must follow after a blank line");
});

test("secondOf floors to whole seconds and files bad times under 0", () => {
  assert.equal(secondOf(1999), 1);
  assert.equal(secondOf(2000), 2);
  for (const bad of [-5, NaN, Infinity, -Infinity]) assert.equal(secondOf(bad), 0, String(bad));
});

test("SQLite error classifiers read the primary code under extended codes, and nothing else", () => {
  const sql = (errcode: unknown) => Object.assign(new Error("x"), { errcode });
  assert.equal(isBusy(sql(5)), true);
  assert.equal(isBusy(sql(6)), true);
  assert.equal(isBusy(sql(5 | (1 << 8))), true, "SQLITE_BUSY_RECOVERY is still busy");
  assert.equal(isCorrupt(sql(11)), true);
  assert.equal(isCorrupt(sql(26)), true);
  assert.equal(isCorrupt(sql(11 | (3 << 8))), true);
  assert.equal(isBusy(sql(11)), false);
  assert.equal(isCorrupt(sql(5)), false);
  for (const odd of [undefined, null, "5", new Error("plain")]) {
    assert.equal(isBusy(odd), false);
    assert.equal(isCorrupt(odd), false);
  }
  assert.equal(isGone(Object.assign(new Error("x"), { code: "ENOENT" })), true);
  assert.equal(isGone(Object.assign(new Error("x"), { code: "ENOTDIR" })), true);
  assert.equal(isGone(Object.assign(new Error("x"), { code: "EACCES" })), false);
  assert.equal(isGone(null), false);
});

test("causeOf names an Error by its message and anything else by its string form", () => {
  assert.equal(causeOf(new Error("boom")), "boom");
  assert.equal(causeOf("plain"), "plain");
  assert.equal(causeOf(null), "null");
});

test("defaultCachePath puts the cache beside the sessions directory, not inside it", () => {
  assert.equal(defaultCachePath(join("/h", ".pi", "agent", "sessions")), join("/h", ".pi", "agent", "prompt-history.cache"));
});

test("classifyFile: the racy window is inclusive at its edge and an unchanged file past it is trusted", () => {
  const entry: CacheEntry = { ino: 7, size: 100, mtimeMs: 1_000_000, scannedAt: 1_000_000 + RACY_WINDOW_MS } as CacheEntry;
  const stat = { ino: 7, size: 100, mtimeMs: 1_000_000 };
  assert.equal(classifyFile(entry, stat), "full", "mtime exactly one window before the scan is still racy");
  assert.equal(classifyFile({ ...entry, scannedAt: 1_000_000 + RACY_WINDOW_MS + 1 }, stat), "unchanged");
  assert.equal(classifyFile({ ...entry, size: 100 }, { ...stat, size: 101, mtimeMs: 5 }), "append", "growth wins over a changed mtime");
});

test("reselect keeps the index when nothing was selected and the user moved", () => {
  const list = [{ text: "b", timestamp: 2 }, { text: "a", timestamp: 1 }];
  assert.equal(reselect(1, undefined, list, true), 1);
  assert.equal(reselect(1, "a", [], true), 1, "an empty list leaves the clamped index alone");
});
