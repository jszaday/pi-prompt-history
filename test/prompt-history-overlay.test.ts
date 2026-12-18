import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ARCHIVE_PAGE_SIZE } from "../extensions/archive-known.ts";
import { defaultArchivePath, openArchive, type PromptArchive } from "../extensions/history-archive.ts";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { HistorySearchComponent } from "../extensions/prompt-history.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

// The search overlay's archive wiring, driven through the component itself: store rows first, then
// [archive] rows a page at a time as the selection nears the end, nothing late after a query
// change or close, and no archive rows for a query too short for the trigram index.

const root = mkdtempSync(join(tmpdir(), "prompt-history-overlay-"));
const EPOCH = Date.UTC(2026, 0, 1);
const ARCHIVED = 50;
const STORED = ["zqxj stored one", "zqxj stored two", "zqxj stored three", "zqxj stored four"];
let archive: PromptArchive;

const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });

before(async () => {
  const dir = join(root, "sessions");
  mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = 0; i < ARCHIVED; i++) lines.push(rec("zqxj archived " + i, i * 1000));
  STORED.forEach((text, i) => lines.push(rec(text, 100_000 + i * 1000)));
  const file = join(dir, "a.jsonl");
  writeFileSync(file, lines.join("\n") + "\n");
  const old = Math.floor(Date.now() / 1000) - 3600;
  utimesSync(file, old, old);
  const opened = await openArchive(defaultArchivePath(dir));
  assert.ok(opened);
  archive = opened;
  await archive.fill(dir, await collectSessionFiles(dir));
});

after(async () => {
  await archive?.close();
  rmSync(root, { recursive: true, force: true });
});

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };

async function overlay() {
  // The store holds the newest prompts (the capped part); the archive holds the older ones too.
  const store = new PromptHistoryStore(async (s) => STORED.forEach((text, i) => s.add(text, EPOCH + 100_000 + i * 1000)));
  await store.load();
  const tui = { renders: 0, requestRender() { this.renders++; }, terminal: { rows: 400 } };
  const closed: (string | undefined)[] = [];
  const component = new HistorySearchComponent(
    theme as never,
    tui as never,
    store,
    "reverse",
    "",
    () => {},
    (result) => closed.push(result),
    () => archive,
  );
  const type = (text: string) => {
    for (const ch of text) component.handleInput(ch);
  };
  const lines = () => component.render(120);
  const listed = () => lines().slice(3, -2).map((l) => l.replace(/^│ (❯ |  )/, "").replace(/ *│$/, ""));
  const archived = () => listed().filter((l) => l.startsWith("[archive] "));
  const note = () => lines()[1]!;
  return { component, tui, closed, type, listed, archived, note };
}

/** Lets scheduled page fetches and search steps run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("a query of three characters or more lists the store's rows, then a page of [archive] rows, with the 'more in archive' note", async () => {
  const o = await overlay();
  o.type("zqx");
  await settle();
  const rows = o.listed();
  assert.deepEqual(rows.slice(0, STORED.length), [...STORED].reverse(), "store rows first, newest first");
  assert.equal(o.archived().length, ARCHIVE_PAGE_SIZE);
  assert.equal(rows[STORED.length], "[archive] zqxj archived " + (ARCHIVED - 1), "then archive rows, newest first");
  assert.match(o.note(), /more in archive/);
  assert.doesNotMatch(o.note(), /searching archive/);
  o.component.dispose();
});

test("moving within ten rows of the end appends the next page; moving elsewhere does not", async () => {
  const o = await overlay();
  o.type("zqx");
  await settle();
  const total = STORED.length + ARCHIVE_PAGE_SIZE;
  // Negative: a few rows down stays far from the end.
  for (let i = 0; i < 3; i++) o.component.handleInput("\t");
  await settle();
  assert.equal(o.archived().length, ARCHIVE_PAGE_SIZE, "no fetch while far from the end");
  // Within ten rows of the end.
  for (let i = 3; i < total - 10; i++) o.component.handleInput("\t");
  await settle();
  assert.equal(o.archived().length, 2 * ARCHIVE_PAGE_SIZE, "the next page is appended");
  assert.match(o.note(), /more in archive/);
  o.component.dispose();
});

test("a query change or close leaves no late archive rows and clears the note", async () => {
  const o = await overlay();
  o.type("zqx");
  await settle();
  const total = STORED.length + ARCHIVE_PAGE_SIZE;
  for (let i = 0; i < total - 1; i++) o.component.handleInput("\t");
  // A page fetch is now scheduled; the query changes before it runs.
  o.type("w");
  await settle();
  assert.deepEqual(o.archived(), [], "no rows from the old query");
  assert.doesNotMatch(o.note(), /archive/);

  o.component.handleInput("\x7f");
  await settle();
  assert.equal(o.archived().length, ARCHIVE_PAGE_SIZE);
  for (let i = 0; i < total - 1; i++) o.component.handleInput("\t");
  o.component.handleInput("\x1b");
  assert.deepEqual(o.closed, [undefined], "escape closes the overlay");
  const renders = o.tui.renders;
  await settle();
  assert.equal(o.tui.renders, renders, "nothing renders after the close");
  assert.equal(o.archived().length, ARCHIVE_PAGE_SIZE, "no page appended after the close");
  assert.doesNotMatch(o.note(), /archive/);
});

test("a query under three characters lists no archive rows", async () => {
  const o = await overlay();
  o.type("zq");
  await settle();
  assert.deepEqual(o.archived(), []);
  assert.equal(o.listed().length, STORED.length, "the store's matches are still listed");
  assert.doesNotMatch(o.note(), /archive/);
  o.component.dispose();
});
