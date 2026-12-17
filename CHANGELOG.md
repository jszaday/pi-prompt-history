# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Prompt history is loaded lazily on first search or Up/Down navigation instead of at session start, so sessions that never use history (such as subagents) skip the ~0.4 s scan of all session files. The first use now pays that cost.
- The load is asynchronous. The search overlay opens immediately, shows "loading history…" and fills in as session files are read; Up/Down waits for the load to finish, then applies the queued presses. Pi no longer freezes on first use (longest event-loop stall measured on 288 MB of sessions: 11 ms, versus a ~430 ms freeze), at the cost of a longer total load (~0.84 s versus ~0.43 s).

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
