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
- `Up` / `Ctrl+P` and `Down` / `Ctrl+N` move line by line inside a multi-line prompt; past the first or last line they move to the previous or next prompt in the history. Up past the oldest prompt rolls over to the newest.

In the search overlay:

- Type to filter (fuzzy match). `Enter` puts the selected prompt in the editor; `Esc`, `Ctrl+G` or `Ctrl+C` cancels and restores your draft.
- `Ctrl+R` moves to the next older match and `Ctrl+S` to the next newer one, as in readline; `Up`/`Ctrl+P` and `Down`/`Ctrl+N`/`Tab` move the selection.
- Emacs editing keys: `C-a` `C-e` `C-b` `C-f` `C-h` `C-d` `C-u` `C-k` `C-w` `C-y`.

## How it works

At session start, in the interactive TUI only, the extension reads every `*.jsonl` session file under the active session directory, collects the user prompts, deduplicates them by text (keeping the latest time), and keeps the newest 10,000. Prompts you submit during the session are added to that history. Nothing is written to disk: the history is rebuilt from pi's own session files each time, so deleting a session removes its prompts.

The extension replaces pi's prompt editor with its own subclass of pi's `CustomEditor`. Another extension that also replaces the editor conflicts with it; whichever sets the editor last wins.

## Install

Requirements: pi with `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` (supplied by pi), and Node.js 22.19 or newer.

From a local checkout, add its path to `packages` in `~/.pi/agent/settings.json`:

```json
{
  "packages": ["/path/to/pi-prompt-history"]
}
```

From git, once the repository is published:

```sh
pi install git:github.com/jszaday/pi-prompt-history
```

There is no configuration.

## Development

```sh
npm install
npm run check
```

`npm run check` typechecks the extension against pi's types. There are no unit tests yet.

## License

MIT. See [LICENSE](LICENSE).
