import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { loadSessionPrompts } from "../extensions/session-loader.ts";
import { extractUserPrompt, userMessageLines } from "../extensions/session-prompts.ts";

const root = mkdtempSync(join(tmpdir(), "prompt-history-prefilter-"));
after(() => rmSync(root, { recursive: true, force: true }));

const entry = (text: string) => ({
  type: "message",
  timestamp: "2026-01-01T00:00:00.000Z",
  message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (text: string) => ({
  type: "message",
  timestamp: "2026-01-01T00:00:01.000Z",
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const compact = (o: unknown) => JSON.stringify(o);
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);

function prompts(lines: Iterable<string>): { text: string; timestamp: number }[] {
  const out: { text: string; timestamp: number }[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const p = extractUserPrompt(parsed);
    if (p) out.push(p);
  }
  return out;
}

/** Asserts the prefilter yields exactly the prompts a decode, split and parse of every line does. */
function same(file: string, expectedTexts: string[]): void {
  const bytes = Buffer.from(file, "utf8");
  const want = prompts(bytes.toString("utf8").split("\n"));
  assert.deepEqual(want.map((p) => p.text), expectedTexts, "the fixture itself holds these prompts");
  assert.deepEqual(prompts(userMessageLines(bytes)), want);
}

test("JSON spacing and key order around the role do not hide a prompt", () => {
  const spaced = compact(entry("spaced")).replace('"role":"user"', '"role": "user"');
  const loose = compact(entry("loose")).replace('"role":"user"', '"role" :\t "user"');
  const reordered = compact({ message: { content: "reordered", role: "user" }, type: "message", timestamp: "2026-01-01T00:00:00.000Z" });
  const trailing = compact(entry("trailing")) + "  \r";
  assert.ok(spaced.includes('"role": "user"') && loose.includes('"role" :\t "user"'), "the fixtures really are respaced");
  same([spaced, loose, reordered, trailing].join("\n"), ["spaced", "loose", "reordered", "trailing"]);
});

test("the marker inside a prompt or an assistant message neither drops nor invents a prompt", () => {
  const quoted = 'say "role":"user" and \\"role\\":\\"user\\" and "user" literally';
  same(
    [compact(assistant(quoted)), compact(entry(quoted)), compact(assistant("no marker")), compact(entry("after"))].join("\n"),
    [quoted, "after"],
  );
});

test("a hit mid-line yields the whole line, once, and no other line", () => {
  const lines = [compact(assistant("a")), compact(entry("first")), compact(entry("second")), compact(assistant("b"))];
  assert.deepEqual([...userMessageLines(Buffer.from(lines.join("\n")))], [lines[1], lines[2]]);
});

test("a line holding the marker twice is yielded once", () => {
  const twice = compact({ ...entry("twice"), author: "user" });
  assert.equal(twice.split('"user"').length - 1, 2, "the fixture holds two unescaped markers");
  assert.deepEqual([...userMessageLines(Buffer.from(twice + "\n" + compact(entry("next"))))].length, 2);
  same(twice + "\n" + compact(entry("next")), ["twice", "next"]);
});

test("non-ASCII text, including a multi-byte character at each line edge, is decoded whole", () => {
  const texts = ["日本語のプロンプト", "naïve café ünï", "emoji 💡 end💡", "💡", "mixed ascii and 中文 and →"];
  const file = texts.map((t) => compact(entry(t))).join("\n") + "\n";
  same(file, texts);
  for (const line of userMessageLines(Buffer.from(file))) assert.ok(!line.includes(REPLACEMENT_CHAR), "no character was cut");
});

test("a file without a trailing newline, a marker on the first line and empty lines", () => {
  same("\n\n" + compact(entry("x")) + "\n\n\n" + compact(entry("y")), ["x", "y"]);
  same(compact(entry("only")), ["only"]);
  assert.deepEqual([...userMessageLines(Buffer.alloc(0))], []);
  assert.deepEqual([...userMessageLines(Buffer.from('{"role":"user"'))], ['{"role":"user"']);
});

test("a prompt longer than a read chunk is found whole", () => {
  const long = "segment 中 ".repeat(20_000).trim();
  assert.ok(Buffer.byteLength(long) > 128 * 1024);
  same([compact(assistant("a")), compact(entry(long)), compact(entry("tail"))].join("\n"), [long, "tail"]);
});

test("the loader reads a real file and keeps the pelegate envelope filter", async () => {
  const dir = join(root, "loader");
  mkdirSync(dir, { recursive: true });
  const envelope = '<pelegate from="agent-a">\nsynthetic reply\n</pelegate>';
  const respaced = compact(entry("respaced 中")).replace('"role":"user"', '"role": "user"');
  writeFileSync(
    join(dir, "s.jsonl"),
    [compact(entry("typed 日本")), compact(entry(envelope)), compact(assistant("reply")), respaced, 'not json "user"', ""].join("\n"),
  );
  const store = new PromptHistoryStore((s) => loadSessionPrompts(dir, s, extractUserPrompt));
  await store.load();
  assert.deepEqual(store.entriesDescending().map((e) => e.text).sort(), ["respaced 中", "typed 日本"]);
  assert.equal(store.skippedFiles, 0);
});
