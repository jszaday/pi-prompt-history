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
