# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Prompts you typed into Claude Code are searchable. The extension reads Claude Code's own log of typed prompts (`history.jsonl` in `~/.claude`, or `$CLAUDE_CONFIG_DIR`) in place, with no copy, and shows them in Ctrl+R marked `[claude]`. They are search-only: Up/Down never returns one, and they do not count toward the 10,000-prompt cap. A prompt identical to one from pi is listed once; pelegate envelopes are excluded as for pi sessions; unparseable lines are skipped; an absent or unreadable log changes nothing and says nothing. Set `PI_PROMPT_HISTORY_CLAUDE=0` to turn it off.
- A file of positions, `prompt-history.cache` beside pi's sessions directory (`~/.pi/agent/prompt-history.cache` by default), makes a later start much faster. For each session file it records the path, inode, size, modification time, the offset past its last complete line and a hash of its first 4 KiB, plus the byte positions and times of its prompts, and never any prompt text, so deleting a session still removes its prompts. A warm start stats the files, re-reads only what was appended, and reads the newest prompt lines in place until it has the capped 10,000 unique prompts. A replaced, truncated or rewritten file is read in full, a deleted one is dropped, and a file modified within the timestamp tick of the cache write is read again (git's racy-timestamp rule). The file is written by atomic rename. A cache that is missing, corrupt, unreadable, for another sessions directory or from another version is ignored and rebuilt without a message; if it cannot be written, one warning says so and history works without it. Exploratory timings (Linux x86_64, 32 cores, Node 22.19.0, load below 0.7 at the start of each scale, warm page cache, fresh process per run, 7 runs each, median and range, `origin/main` as baseline): on a synthetic 287 MB corpus (625 files) a start that finds nothing changed took 58 ms (56-59) against 91 ms (87-97), and one with a single file appended 54 ms (53-60); on a synthetic 8.2 GB corpus (19,793 files, 10,000 prompts shown) 610 ms (550-657) against 2.68 s (2.59-7.74, one run disturbed by other load), and 692 ms (583-719) with one file appended. The first start, which builds the cache, took 142 ms (128-149) on the 287 MB corpus, 50 ms more than before, and 2.36 s (2.32-2.56) on the 8.2 GB one, within the baseline's spread. At 8.2 GB the cache is 6.6 MB; listing directories and statting 19.8 thousand files is what remains of a warm start.

### Fixed

- Messages that [pelegate](https://github.com/jszaday/pi-pelegate) delivers to a session in its `<pelegate from="` envelope (replies, peer messages, delegated task prompts) are no longer recorded as prompts you typed, so they no longer appear in search or Up/Down. Without pelegate nothing changes. Prompts that merely mention `<pelegate` are kept.

### Changed

- Search folds case once per prompt, when it is added to the store, instead of lowercasing every prompt on every keystroke. The matcher is our own copy of pi-tui's `fuzzyFilter` (same scoring, tokens and ordering, pinned by a parity test against pi-tui) reading the stored folded text. At the 10,000-prompt cap on synthetic text (10,000 prompts, 103.5 M characters, with some non-ASCII; Linux x86_64, Node 22.19.0; exploratory, 7 passes of 75 keystrokes), the median keystroke took 87.6 ms (86.2-89.5) against 293.3 ms (288.4-295.5), and the slowest keystroke 357 ms against 960 ms. The cost is memory, only for prompts that contain uppercase: the folded copy of such a prompt added about 2 bytes per character in the measurement (20.6 KB per prompt on average, 197 MiB over the 197 MiB of prompt text, every prompt there held a capital), because the text includes non-ASCII and V8 stores such strings in two bytes. A prompt that is already lowercase shares one string with its folded copy and adds nothing (a test pins this). Results and order are unchanged.
- The history store inserts each prompt at its place in the time order (a binary search) instead of re-sorting the whole list on every add, so loading no longer slows superlinearly as prompts accumulate. Order is unchanged: newest first, equal timestamps in arrival order, a later duplicate moves up to its newest time, and the 10,000-prompt cap still drops the oldest. Timings are in the commit message.
- Prompt history is loaded lazily on first search or Up/Down navigation instead of at session start, so sessions that never use history (such as subagents) skip the scan of all session files, and the load no longer freezes pi: it is asynchronous. The search overlay opens immediately, shows "loading history…" and fills in as session files are read; Up/Down waits for the full load, then applies every queued press in order. On synthetic corpora (idle machine, warm file cache, Node 24, 5 runs each for 4 to 281 MB, measured on an earlier revision that walked the directory tree synchronously), the first results appeared in 64-67 ms on the larger two, and the longest event-loop stall was at most about 16 ms, against a 2.4-9 s freeze for a synchronous scan on first use; a 480 MB corpus stalled for about 52 ms with the current async walk and sequential reads (2-3 exploratory runs). The full load took 2-10% longer than a synchronous one on the two larger corpora. The corpora hold more prompts per byte than real sessions, so absolute times run high. Cold-cache and real-session timings were not measured.
- Session files are now searched as raw bytes for the user-message marker, and only the lines around a hit are decoded and parsed, instead of decoding and splitting the whole file. It also matches `"role": "user"` with any JSON spacing or key order, which the old string filter missed. Exploratory timings (Linux x86_64, Node 24.24, load below 0.4, interleaved, 7 runs each, 756-file 298 MB synthetic corpus with non-ASCII text, `origin/main` as baseline): loading 417 ms (406-425) before, 91 ms (83-102) after (4.6x); through the history store 443 ms (435-449) before, 121 ms (108-123) after (3.7x).
- The directory walk is asynchronous and stops when the load is aborted, and the loader reads one file at a time and yields to the event loop after each.
- A load that skips session files it could not read, or fails, now shows a one-line warning with the count or cause. Before, it was silent and the missing prompts went unexplained.
- Loading stops when the session it belongs to ends.
- While the history loads, the search overlay keeps the newest entry selected until you move the selection, and any key other than Up or Down drops the queued Up/Down presses.

## [0.1.0] - 2026-12-16

### Added

- Extracted from the owner's dotclaude configuration repository, where the extension lived as a single file, into a standalone pi package with its history. Behavior is unchanged apart from the fixes below.
- `package.json` as a pi package, a typecheck (`npm run check`), README and MIT license.

### Fixed (relative to the extracted extension)

- History now spans every project: it reads pi's whole sessions root instead of only the current project's directory (a custom session directory is still used as given).
- Up and Down use pi's configured cursor keys, are left to pi while the autocomplete menu is open, and treat wrapped lines as lines. `Ctrl+P` and `Ctrl+N` are no longer bound, which restores pi's `Ctrl+P` (cycle model).
- Moving within a recalled multi-line prompt no longer resets history browsing.
- Cancelling the search or stepping back down to your draft keeps pasted content instead of dropping it.
- Resuming, forking or navigating a session no longer moves old prompts above newer ones.
- Session loading follows symlinked project directories and skips non-user lines before parsing them.
