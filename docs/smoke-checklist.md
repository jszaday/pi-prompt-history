# Interactive smoke checklist

The unit tests (`npm run check`) cannot drive a live terminal. Run this list in a real pi session before a release and after any change to key handling, the editor or the search overlay. Use a throwaway sessions directory with a few prompts in it (at least one multi-line, one 200+ characters, one containing an emoji), or your own history.

Start pi with the extension loaded (`pi -e ./extensions/prompt-history.ts`, or the installed package). For each item, "expect" is the pass condition.

## Up and Down

- [ ] Empty editor, press Up. Expect: the newest prompt appears; the editor does not freeze on a large history (a first press may wait for the load).
- [ ] Press Up repeatedly past the oldest prompt. Expect: it rolls over to the newest.
- [ ] Press Down after recalling. Expect: newer prompts, then back to your empty draft.
- [ ] Type an unsent draft `half-typed`, press Up, then Down until the end. Expect: `half-typed` returns.
- [ ] Recall a multi-line prompt, then press Up/Down inside it. Expect: the cursor moves line by line (wrapped lines included) and history changes only at the first or last line.
- [ ] Press Up several times before the first load finishes (large history). Expect: all presses apply in order once loaded; typing another key cancels the queued presses.
- [ ] Open pi's autocomplete (type `/` or `@`), press Up/Down. Expect: the menu moves, history does not.

## Ctrl+R search

- [ ] Press Ctrl+R (and separately Ctrl+S). Expect: the overlay opens at once, with "loading history…" until files are read; matches are newest first.
- [ ] Type a query with letters out of order (`rfc` for `refactor`). Expect: fuzzy matches; clearing the query shows everything.
- [ ] Ctrl+R again and Ctrl+S inside the overlay. Expect: selection moves to the next older and next newer match; Up/Ctrl+P/Down/Ctrl+N/Tab also move it.
- [ ] Enter on a selection. Expect: the overlay closes and the prompt is in the editor with the cursor at its end, not submitted.
- [ ] Type a long query, wider than the overlay, and narrow the terminal. Expect: the query scrolls with "…" at hidden ends; no border is pushed out or wraps.
- [ ] Type an emoji in the query and press Backspace, Left, Right. Expect: each step crosses the whole emoji.
- [ ] Emacs keys in the query: `C-a` `C-e` `C-b` `C-f` `C-h` `C-d` `C-u` `C-k` `C-w` `C-y`. Expect: each edits as in readline.

## Esc and drafts

- [ ] Type a draft, press Ctrl+R, then Esc (repeat with Ctrl+G and Ctrl+C). Expect: the overlay closes and the draft text is restored exactly, with the cursor at the end of it (not where it was before the search).
- [ ] Recall a prompt with Up, then press Esc in the editor. Expect: whatever pi's own Esc does (the extension does not handle Esc outside the overlay); no error, and history browsing is not corrupted (Up still continues from the same position unless another key was pressed).
- [ ] Paste a large block (pi shows `[paste #1 …]`), then Ctrl+R and Esc, and also Up then Down back to the draft. Expect: the draft returns as the full pasted text, not the marker.
- [ ] Submit a prompt, then Up. Expect: it is the newest entry, without a duplicate of an earlier identical prompt.

## Other keys and content

- [ ] Press Ctrl+P. Expect: pi's own model cycling, not history.
- [ ] Submit `/skill:<name> fix it`, then restart pi and press Up. Expect: `/skill:<name> fix it`; a bare `/skill:<name>` is recalled as `/skill:<name>`; and never the skill's expanded body.
- [ ] With Claude Code history present, search a prompt typed there. Expect: it is listed marked `[claude]` and never appears with Up/Down.
- [ ] In a session that never uses history (no Up/Ctrl+R), check startup time. Expect: no delay (history loads lazily).
