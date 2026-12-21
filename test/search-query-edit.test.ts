import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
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

const CURSOR_VIDEO = "\x1b[7m";

test("a cursor in the middle of a long query stays visible, with its reverse-video cell and marker", async () => {
  const query = "abcdefghij0123456789";
  for (const width of [18, 20, 22, 24, 30, 40]) {
    const { type, send, component } = await overlay();
    component.focused = true;
    type(query);
    send("\x01", ...Array(10).fill(RIGHT)); // C-a, then 10 Rights: the cursor is on the first "0"
    const row = component.render(width)[1]!;
    assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(row)}`);
    assert.ok(row.includes(CURSOR_VIDEO + "0"), `width ${width}: the cursor cell shows in ${JSON.stringify(row)}`);
    assert.ok(row.includes(CURSOR_MARKER), `width ${width}: the cursor marker survives in ${JSON.stringify(row)}`);
  }
});

test("a mid-query cursor stays visible after Left presses, and in a query of wide characters", async () => {
  const typed = await overlay();
  typed.component.focused = true;
  typed.type("abcdefghij0123456789");
  typed.send(...Array(10).fill(LEFT));
  assert.ok(typed.component.render(20)[1]!.includes(CURSOR_VIDEO + "0"));

  const wide = await overlay();
  wide.component.focused = true;
  wide.type("漢字".repeat(10));
  wide.send("\x01", ...Array(10).fill(RIGHT));
  const row = wide.component.render(22)[1]!;
  assert.ok(visibleWidth(row) <= 22, JSON.stringify(row));
  assert.ok(row.includes(CURSOR_VIDEO) && row.includes(CURSOR_MARKER), JSON.stringify(row));
});

test("a chunk of printable input is inserted whole: an emoji, a flag, a multi-grapheme string", async () => {
  for (const chunk of ["😀", FLAG, FAMILY, "héllo wörld 漢字 😀🎉"]) {
    const { send, queryRow } = await overlay();
    send(chunk);
    assert.ok(queryRow().includes("> " + chunk), `chunk ${chunk} is in the query: ${queryRow()}`);
  }
  const { send, queryRow } = await overlay();
  send("a😀🎉");
  send(BACKSPACE); // only the last grapheme goes
  assert.ok(queryRow().includes("> a😀 "), queryRow());
});

test("a chunk with a control sequence or control character is not inserted", async () => {
  for (const chunk of ["\x1b[200~paste\x1b[201~" /* TODO(#43): bracketed paste is not handled */, "a\x1bb", "ab\n", "a\tb", "a\x00b", "a\x7f", "\x1b[31m", "a\x85b"]) {
    const { send, queryRow } = await overlay();
    send(chunk);
    assert.ok(!queryRow().includes("a") && !queryRow().includes("paste") && !queryRow().includes("31m"), `${JSON.stringify(chunk)}: ${queryRow()}`);
  }
});

test("inserting a regional indicator before a flag leaves the cursor on a grapheme boundary", async () => {
  const { send, queryRow, component } = await overlay();
  component.focused = true;
  send(FLAG, "\x01"); // C-a: the cursor is before the flag
  send("🇦"); // joins 🇸 into the cluster 🇦🇸, leaving 🇪 alone
  send(BACKSPACE); // after the snap the cursor is after 🇦🇸, so this removes the whole cluster
  assert.ok(queryRow().includes("🇪") && !queryRow().includes("🇦") && !queryRow().includes("🇸"), `the cluster 🇦🇸 went in one Backspace: ${queryRow()}`);
  const row = component.render(80)[1]!;
  assert.ok(row.includes(CURSOR_VIDEO + "🇪"), "the cursor draws on the following cluster 🇪");
});

test("no overlay line is ever wider than the width, down to width 1", async () => {
  const { type, send, component } = await overlay(["alpha", "beta ".repeat(20)]);
  component.focused = true;
  type("0123456789".repeat(3) + FAMILY + "漢字");
  send("\x01", ...Array(12).fill(RIGHT));
  for (let width = 1; width <= 40; width++) {
    for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
  }
});

test("the cursor stays visible in the query row at every width that has room for it", async () => {
  for (let width = 6; width <= 20; width++) {
    const { type, send, component } = await overlay();
    component.focused = true;
    type("abcdefghij0123456789");
    send("\x01", ...Array(10).fill(RIGHT)); // the cursor is on the first "0"
    const row = component.render(width)[1]!;
    assert.ok(row.includes(CURSOR_VIDEO) && row.includes(CURSOR_MARKER), `width ${width}: ${JSON.stringify(row)}`);
  }
});
