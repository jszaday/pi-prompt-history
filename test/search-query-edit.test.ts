import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { HistorySearchComponent } from "../extensions/prompt-history.ts";

// Editing and drawing the search query: whole graphemes per key, and a query wider than the overlay.

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
const FAMILY = "👨‍👩‍👧"; // one grapheme: three emoji joined by zero-width joiners
const FLAG = "🇸🇪"; // one grapheme: two regional indicators
const BACKSPACE = "\x7f";
const DELETE = "\x1b[3~";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

async function overlay(prompts: string[] = []) {
  const store = new PromptHistoryStore(async (s) => prompts.forEach((p, i) => s.add(p, i + 1)));
  await store.load();
  const tui = { requestRender() {}, terminal: { rows: 40 } };
  const component = new HistorySearchComponent(theme as never, tui as never, store, "reverse", "", () => {}, () => {}, () => undefined);
  const send = (...keys: string[]) => keys.forEach((k) => component.handleInput(k));
  const type = (text: string) => send(...text.split(""));
  // The query row, without the border cells, the prefix and the cursor's video codes.
  const queryRow = (width = 80) => component.render(width)[1]!.replace(/\x1b\[7m|\x1b\[27m/g, "");
  return { component, send, type, queryRow, list: (width = 80) => component.render(width).slice(3, -2) };
}

test("Backspace removes a whole emoji, not half of a surrogate pair or one joined part", async () => {
  for (const emoji of [FAMILY, FLAG, "😀"]) {
    const { type, send, queryRow } = await overlay();
    type("a" + emoji);
    send(BACKSPACE);
    assert.ok(queryRow().includes("> a "), `Backspace over ${emoji}`);
    assert.ok(!queryRow().includes("\ud83d "), "no lone surrogate is left");
  }
});

test("Delete removes the whole emoji at the cursor", async () => {
  const { type, send, queryRow } = await overlay();
  type(FAMILY + "b");
  send("\x01", DELETE); // C-a, Delete
  assert.ok(queryRow().includes("> b"), "the family is gone, b stays");
});

test("Left and Right move over a whole emoji", async () => {
  const { type, send, queryRow } = await overlay();
  type("a" + FAMILY + "b");
  send(LEFT, LEFT, "x"); // before the family: Left over b, Left over the whole emoji
  assert.ok(queryRow().includes(`ax${FAMILY}b`), queryRow());
  send(RIGHT, RIGHT, "y"); // over x? no: cursor is after x; Right over the family, Right over b
  assert.ok(queryRow().includes(`ax${FAMILY}by`), queryRow());
});

test("a query wider than the overlay is cut to the row and keeps the cursor in view", async () => {
  const { type, send, queryRow, component } = await overlay();
  type("0123456789".repeat(10) + "END");
  for (const width of [20, 30, 80]) {
    for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
  }
  assert.ok(queryRow(30).includes("END"), "the end, where the cursor is, shows");
  assert.ok(queryRow(30).includes("…"), "the hidden start is marked");
  send("\x01"); // C-a: the cursor moves to the start
  assert.ok(queryRow(30).includes("> 0123"), "the start shows with the cursor there");
  assert.ok(queryRow(30).includes("…"), "the hidden end is marked");
});

test("a query of wide characters never overflows the row", async () => {
  const { type, component } = await overlay();
  type(FAMILY.repeat(30) + "漢字".repeat(20));
  for (const line of component.render(25)) assert.ok(visibleWidth(line) <= 25, JSON.stringify(line));
});
