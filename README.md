# pi-prompt-history

[![CI](https://github.com/jszaday/pi-prompt-history/actions/workflows/ci.yml/badge.svg)](https://github.com/jszaday/pi-prompt-history/actions/workflows/ci.yml) [![license](https://img.shields.io/github/license/jszaday/pi-prompt-history)](https://github.com/jszaday/pi-prompt-history/blob/main/LICENSE)

A shared, shell-like prompt history for the [pi coding agent](https://github.com/earendil-works/pi) (`pi-coding-agent`). Pi's editor remembers the prompts of the current session only. pi-prompt-history merges every prompt you have typed in every session into one history, so Up recalls yesterday's prompt from another project and Ctrl+R finds it by a few letters, the way a shell history does.

## Why use it

- A prompt you wrote in another session is gone from the editor -> Up and Down walk one history merged across all sessions.
- Scrolling for an old prompt is slow -> Ctrl+R opens a fuzzy search over every prompt, newest first.
- A long prompt is awkward to edit in a search box -> the search line takes Emacs editing keys.

## Keys

In the prompt editor:

- `Ctrl+R` or `Ctrl+S` opens the search, which lists matches newest first.
- `Up` and `Down` (pi's configured cursor-up and cursor-down keys, so remaps are respected) move line by line inside a multi-line prompt, wrapped lines included; past the first or last line they move to the previous or next prompt in the history. Up past the oldest prompt rolls over to the newest. While pi's autocomplete menu is open, Up and Down belong to the menu.
- `Ctrl+P` and `Ctrl+N` are not bound, so pi's own `Ctrl+P` (cycle model) keeps working.

In the search overlay:

- Type to filter (fuzzy match). `Enter` puts the selected prompt in the editor; `Esc`, `Ctrl+G` or `Ctrl+C` cancels and restores your draft.
- Pasted blocks in an unsent draft are restored as their full text, not as `[paste #1 …]` markers, when you cancel the search or step back down to the draft.
- `Ctrl+R` moves to the next older match and `Ctrl+S` to the next newer one, as in readline; `Up`/`Ctrl+P` and `Down`/`Ctrl+N`/`Tab` move the selection.
- Emacs editing keys: `C-a` `C-e` `C-b` `C-f` `C-h` `C-d` `C-u` `C-k` `C-w` `C-y`.

## How it works

In the interactive TUI only, the first time you open search or step through history (not at session start, so sessions that never use history pay nothing), the extension reads in the background every `*.jsonl` session file under pi's sessions root (the directory holding one subdirectory per project, `~/.pi/agent/sessions` by default), collects the user prompts (a message is skipped when its text, after trimming, starts with the envelope that [pelegate](https://github.com/jszaday/pi-pelegate) wraps around messages other agents send; a prompt that merely mentions it is kept), deduplicates them by text (keeping the latest time), and keeps the newest 10,000. If you use a custom session directory, only that directory is read. Prompts you submit during the session are added to that history; prompts from other sessions running at the same time appear only after the next load (the next session that uses history). Resuming, forking or navigating a session does not reorder history, and resubmitting an old prompt does not move it to the top until the next load. The history itself is never copied: it is rebuilt from pi's own session files each time, so deleting a session removes its prompts. One small file of positions, holding no prompt text, is written to speed that up: `prompt-history.cache`, beside pi's sessions directory (`~/.pi/agent/prompt-history.cache` by default). It records each session file's path, size, modification time and a salted hash of its first 4 KiB, plus the byte positions and times of the newest 20,000 prompt lines across all files, so a later start checks which files changed, re-reads only what was appended, and reads the newest prompts in place, checking each one as it goes. It is readable only by you. Delete it at any time; the next start reads every file and writes it again. A cache that is missing, unreadable or from another version is ignored, and if it cannot be written a one-line warning says so (once) and history works without it. If a cached position turns out to be stale (a session file was edited in place), that file is read in full again, so a stale cache costs time and never prompts.

If Claude Code is installed, the prompts you typed into it are searchable too. The extension reads Claude Code's own log of typed prompts, `history.jsonl` in `~/.claude` (or in `$CLAUDE_CONFIG_DIR`), in place: nothing is copied, cached or written, and pasted content is not searched. Those prompts appear in the search marked `[claude]`, are not counted in the 10,000 cap, and never appear in Up/Down, which recall only what you typed in pi. A prompt that is identical to one from pi is listed once, as the pi prompt. The same pelegate-envelope filter applies. The log format is not documented by Anthropic, so lines that do not parse are skipped; if the file is absent or unreadable, nothing is added and nothing is reported. If Claude Code expires old log entries, they leave search with them.

The search opens at once and fills in as files are read, with a "loading history…" note. The first Up or Down waits for the full load, with no indicator, and then applies your presses in order; typing any other key meanwhile cancels them. If some session files cannot be read, a one-line warning gives the count.

The extension replaces pi's prompt editor with its own subclass of pi's `CustomEditor`. Another extension that also replaces the editor conflicts with it; whichever sets the editor last wins.

## Install

Requirements: pi with `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` (supplied by pi), and Node.js 22.19 or newer.

From npm:

```sh
pi install npm:@jszaday/pi-prompt-history
```

Or from git:

```sh
pi install git:github.com/jszaday/pi-prompt-history
```

Or from a local checkout, add its path to `packages` in `~/.pi/agent/settings.json`:

```json
{
  "packages": ["/path/to/pi-prompt-history"]
}
```

The Claude Code import is on by default because you asked for prompts from both tools in one search, the log is read in place and never copied, and an absent log changes nothing. It is read in the background and never delays Up/Down: prompts from the log join an open search as soon as they are read. There is one setting, an environment variable: set `PI_PROMPT_HISTORY_CLAUDE=0` (or `false`, `off`, `no`) to leave Claude Code's log unread. Otherwise there is no configuration.

## Development

```sh
npm install
npm run check
```

`npm run check` typechecks the extension against pi's types and runs the unit tests (`node --test`).

## License

MIT. See [LICENSE](LICENSE).
