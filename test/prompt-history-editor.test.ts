import assert from "node:assert/strict";
import { test } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { PromptHistoryEditor } from "../extensions/prompt-history.ts";
import { PromptHistoryStore } from "../extensions/history-store.ts";

// The editor's key handling around the lazy history load, driven through the real pi-tui editor.

const UP = "\x1b[A";

function gatedEditor(prompts: string[]) {
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  const store = new PromptHistoryStore(async (s) => {
    prompts.forEach((p, i) => s.add(p, i + 1));
    await gate;
  });
  const tui = { requestRender() {}, terminal: { rows: 40, columns: 80 } };
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
  const editor = new PromptHistoryEditor(tui as never, { borderColor: (s: string) => s, selectList: {} } as never, keybindings as never, store);
  const loaded = async () => {
    finish();
    await store.load();
    await new Promise((r) => setImmediate(r));
  };
  return { editor, loaded };
}

test("Up while history loads, then typing: the queued Up does not replace the typed text", async () => {
  const { editor, loaded } = gatedEditor(["old prompt"]);
  editor.handleInput(UP);
  for (const ch of "hi") editor.handleInput(ch);
  await loaded();
  assert.equal(editor.getText(), "hi");
});

test("Up while history loads and no typing: the Up is replayed", async () => {
  const { editor, loaded } = gatedEditor(["old prompt"]);
  editor.handleInput(UP);
  await loaded();
  assert.equal(editor.getText(), "old prompt");
});

test("Up while history loads, then open search and cancel: the queued Up is not replayed", async () => {
  for (const key of ["\x12", "\x13"]) {
    const { editor, loaded } = gatedEditor(["old prompt"]);
    editor.setText("draft");
    let opened = 0;
    editor.onSearch = () => opened++;
    editor.handleInput(UP);
    editor.handleInput(key); // Ctrl+R / Ctrl+S
    editor.setText("draft"); // what cancelling the overlay does: commit(draft, false)
    await loaded();
    assert.equal(opened, 1);
    assert.equal(editor.getText(), "draft");
  }
});

test("opening search keeps browsing position: Up, load, search, cancel, Down returns to the draft", async () => {
  const { editor, loaded } = gatedEditor(["old prompt"]);
  editor.setText("draft");
  editor.onSearch = () => {};
  editor.handleInput(UP);
  await loaded();
  assert.equal(editor.getText(), "old prompt");
  editor.handleInput("\x12");
  editor.setText("old prompt");
  editor.handleInput("\x1b[B");
  assert.equal(editor.getText(), "draft");
});
