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

In the interactive TUI only, the first time you open search or step through history (not at session start, so sessions that never use history pay nothing), the extension reads in the background every `*.jsonl` session file under pi's sessions root (the directory holding one subdirectory per project, `~/.pi/agent/sessions` by default), collects the user prompts (a message is skipped when its text, after trimming, starts with the envelope that [pelegate](https://github.com/jszaday/pi-pelegate) wraps around messages other agents send; a prompt that merely mentions it is kept; a skill block that pi adds for a `/skill:` command is read as the command you typed, `/skill:name args`, so it is recalled like any prompt; an expanded prompt template cannot be told from typed text and is kept), deduplicates them by text (keeping the latest time), and keeps the newest 10,000. If you use a custom session directory, only that directory is read. Prompts you submit during the session are added to that history; prompts from other sessions running at the same time appear only after the next load (the next session that uses history). Resuming, forking or navigating a session does not reorder history, and resubmitting an old prompt does not move it to the top until the next load. Unless you turn on the search archive (below), the history itself is never copied: it is rebuilt from pi's own session files each time, so deleting a session removes its prompts. One small file of positions, holding no prompt text, is written to speed that up: `prompt-history.cache`, beside pi's sessions directory (`~/.pi/agent/prompt-history.cache` by default). It records each session file's path, size, modification time and a salted hash of its first 4 KiB, plus the byte positions and times of the newest 20,000 prompt lines across all files, so a later start checks which files changed, re-reads only what was appended, and reads the newest prompts in place, checking each one as it goes. It is readable only by you. Delete it at any time; the next start reads every file and writes it again. A cache that is missing, unreadable or from another version is ignored, and if it cannot be written a one-line warning says so (once) and history works without it. If a cached position turns out to be stale (a session file was edited in place), that file is read in full again, so a stale cache costs time and never prompts.

If Claude Code is installed, the prompts you typed into it are searchable too. The extension reads Claude Code's own log of typed prompts, `history.jsonl` in `~/.claude` (or in `$CLAUDE_CONFIG_DIR`), in place: nothing is copied, cached or written, and pasted content is not searched. Those prompts appear in the search marked `[claude]`, are not counted in the 10,000 cap, and never appear in Up/Down, which recall only what you typed in pi. A prompt that is identical to one from pi is listed once, as the pi prompt. The same pelegate-envelope filter applies. The log format is not documented by Anthropic, so lines that do not parse are skipped; if the file is absent or unreadable, nothing is added and nothing is reported. If Claude Code expires old log entries, they leave search with them.

The search opens at once and fills in as files are read, with a "loading history…" note. The first Up or Down waits for the full load, with no indicator, and then applies your presses in order; typing any other key meanwhile cancels them. If some session files cannot be read, a one-line warning gives the count.

The extension replaces pi's prompt editor with its own subclass of pi's `CustomEditor`. Another extension that also replaces the editor conflicts with it; whichever sets the editor last wins.

### Search archive (opt-in)

Search and Up/Down cover the newest 10,000 prompts. To also search older ones, set `PI_PROMPT_HISTORY_ARCHIVE=1` (or `true`, `on`, `yes`) in the environment pi starts from. It is off by default, and while it is off nothing below is created.

When it is on, the extension keeps a copy of the text of every prompt in your pi session files in an SQLite full-text index, `prompt-history.archive.sqlite`, beside pi's sessions directory (`~/.pi/agent/prompt-history.archive.sqlite` by default), with the two files SQLite keeps beside it, `prompt-history.archive.sqlite-wal` and `prompt-history.archive.sqlite-shm`. This archive is the only place the extension writes prompt text to disk. The three files are readable only by you. It uses the SQLite built into Node.js (`node:sqlite`, loaded only when the archive is on), so it needs no other dependency. Prompts typed into Claude Code are not archived, and pelegate envelopes are excluded as above.

The archive is brought up to date after history loads, in a background thread so pi stays responsive, reading only what each session file gained since the last time, so the first build of a large history takes minutes (about 3-4 minutes for 8.2 GB of synthetic session files, in the background, from one run on each of two corpora) and later ones are quick; Up/Down never waits for it. On disk the archive takes about 3.6 times the size of the prompt text it holds (about 1.7 GB for the 470 MB of prompt text in those 8.2 GB of sessions). Archive matches are listed after the usual matches, newest first, marked `[archive]`, for queries of 3 or more characters, and they are substring matches that ignore case rather than fuzzy ones. The archive search reads matches newest first straight from the index and adds them to the list as they are read, in steps of a few milliseconds, checked between matching rows, with your typing handled in between; archive matches come 20 at a time: a "· searching archive…" note shows while a page is being read, "· more in archive" when there are more matches than are listed, and the next 20 are read in the background once the selection comes within 10 rows of the end of the list, so moving the selection never waits for the archive. A new keystroke starts a fresh search. Prompts typed within the same second are listed in the order they were archived, the latest first. The index lookup before the first match is not divided into steps and can take longer on a very large archive. A prompt already in the usual list is not repeated. They never appear in Up/Down. Deleting a session removes its prompts from the archive, including the bytes on disk, at the next load. A session directory that cannot be read, or a sessions directory that is missing or different from the one the archive was built from, never removes anything.

If the archive turns out corrupt, it is deleted and rebuilt from the session files, with a one-line notice; nothing is lost, since it holds only copies. If another pi process is writing to it, this one skips its update and still searches it, except while the other process holds the lock to set up the archive's tables: then this session does not use the archive, says so once, and searches the newest 10,000 prompts only, and the next session uses it. A prompt whose timestamp is past the year 275760 (usually a time not in milliseconds) is left out of the archive, with one notice naming its session file, and the rest are archived as usual. pi's own search connection to the archive is read-only; only the background thread writes. If `node:sqlite` is unavailable or the file cannot be created, a one-line notice says so and search covers the newest 10,000 prompts as without the archive.

If you turn the setting off later, the archive is kept but no longer used or updated, and each session shows a one-line notice on first use of history, naming the three files: they still hold the text of older prompts, including those of sessions deleted since. Delete the three files to remove it, or turn the setting back on to keep it current. Deleting them at any time is safe; with the setting on, the next load rebuilds them.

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

The Claude Code import is on by default because you asked for prompts from both tools in one search, the log is read in place and never copied, and an absent log changes nothing. It is read in the background and never delays Up/Down: prompts from the log join an open search as soon as they are read. There are two settings, both environment variables: set `PI_PROMPT_HISTORY_CLAUDE=0` (or `false`, `off`, `no`) to leave Claude Code's log unread, and `PI_PROMPT_HISTORY_ARCHIVE=1` to turn on the search archive described above. Otherwise there is no configuration.

## Development

```sh
npm install
npm run check
```

`npm run check` typechecks the extension against pi's types and runs the unit tests (`node --test`). Key handling, drafts and pasting need a live terminal: run the [interactive smoke checklist](docs/smoke-checklist.md) before a release.

## License

MIT. See [LICENSE](LICENSE).
