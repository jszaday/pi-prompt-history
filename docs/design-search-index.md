# Design: an incremental search index for prompt history

pi-prompt-history rebuilds its history by reading every pi session file on first use. This document records how that load was made cheaper, the options weighed at each step, the measurements behind each choice, and what would reopen it. It describes the design as built: six of its seven slices have merged, and the seventh, an opt-in on-disk archive, is implemented on its branch and has met its pre-registered bounds (Table 8c).

Measurements showed that the raw JSONL read and parse is the cost of loading at every scale, and that per-keystroke matching becomes a second cost once many prompts are searched. The answer is an experimental ladder in which each step changes one variable and is useful alone: keep the lazy, asynchronous loading of PRs #9 and #10; drop inter-agent messages at ingest by their envelope tag (#13); insert prompts in order instead of re-sorting (#21); prefilter lines at the byte level (#22); fold case once at ingest (#23); and keep a per-file offset cache, keyed like a git index entry, so a warm start stats every file and reads only appended tails and the newest prompt lines (#25). Claude Code prompts are searchable but not recalled by Up/Down (#24). Four decisions follow from the measurements and are recorded in section 7.1: keep the 10,000-prompt cap for the resident history; cache only file keys and byte offsets, never prompt text; reach prompts beyond the cap only through an opt-in SQLite FTS5 trigram archive, the one place prompt text may be copied to disk and only with the user's consent (#20, in progress); and make imported Claude Code prompts search-only. Bloom-filter hierarchies [10, 11], WebAssembly or native SIMD kernels and third-party search libraries were evaluated and are not recommended at this scale (section 6).

Three parts of the initial direction failed measurement: a per-prompt character bitmap and reuse of the previous result set gave no gain, an in-memory scan alone cannot meet the frame budget for an uncapped corpus, and the byte prefilter gains only 1.12x on ASCII text at 8.2 GB. One expectation also failed after the build: the capped store's keystroke cost is a median of 87.6 ms, about ten times the 8 ms the design expected (section 3, step 5).

Terms. A **prompt** is the text of one `role: "user"` message in a session file. **Ingest** is everything between a file on disk and a prompt in memory. **Chatter** is a user-role message written by another agent; here it comes from **pelegate**, an extension that runs delegated child agents and carries messages between them. A **warm start** reuses saved state; a **cold start** has none. **Synthetic 8.2 GB** is a generated corpus of 19,793 files drawn from a real corpus's measured shape, with random words for text. **P1-P6** are the probe scripts in `bench/probes`: P1 scan cost, P2 per-file cache, P3 query speed, P4 SQLite FTS5, P5 WASM SIMD (estimated from P3's mask timing; no script), P6 Bloom filters. **IQR** is the interquartile range. Memory figures are in MiB (2^20 bytes) as the probes report them, unless given as GB.

Two measurement settings appear, and rows from one are not comparable with rows from the other. The design-time probes (P1-P6, Tables 1-6) ran on a 10-core arm64 laptop (macOS) with a warm page cache and Node v26.13.1, except the Node 22.19.0 run of P4, which used an idle Linux x86_64 machine with 32 cores (load 0.4-1.0) and a database on tmpfs. The as-built figures quoted from each slice's PR and from #20 (Tables 5, 7 and 11 and the figures in steps 1b, 3 and 4; Table 8 is a standalone experiment from #20 on the same Linux setting) ran on Linux x86_64 with 32 cores and Node 22.19.0 unless a row names another version, each against `main` as it stood before that PR, so their baselines differ from Table 3's and from each other, and their speedups do not multiply. Every measured 8.2 GB cell uses a synthetic corpus; "local" cells use a 289 MB real corpus, counts and timings only. Cells with n below 3 are marked thin. Probe runs were not pinned to cores (the pinning tool cannot pin on macOS); each took a shared lock and recorded the load average, and figures from runs above 0.8 load per core are marked noisy. PR figures are labelled exploratory by their authors and were not re-run by reviewers unless stated. The local-corpus counts (Tables 1 and 2, the chatter counts) and the design-time probe figures (P1-P6) are one-off exploratory measurements taken once on one user's corpus with the scripts in `bench/`, with n given beside each figure; no raw results are bundled and the corpus cannot be shared, so another corpus will reproduce the method, not the numbers. Counts come from `bench/baseline/shape.ts`; the three-marker comparison of chatter and the `agent-message` count have no script.

## 1. Uncertainty ledger

Ranked by design impact. "Not measured" means no measurement exists; nothing in that row is an estimate to rely on.

| Unknown | Why it matters | Status | Evidence or what remains |
|---|---|---|---|
| Keystroke cost at the 10,000-prompt cap | Whether the capped store meets a 16 ms frame | Measured, worse than expected (#23) | Median 87.6 ms (86.2-89.5), slowest 357 ms, against 293.3 ms and 960 ms before folding (synthetic, 10,000 prompts, 103.5 M characters, Linux, Node 22.19.0, 7 passes of 75 keystrokes). The design expected a median near 8 ms by scaling the 35,675-prompt probe; the shipped matcher costs about ten times that. Section 3, step 5 |
| Resident heap at the cap on real text | D1's memory bound and its 0.75 GB falsifier | Measured (#27): does not fire on realistic text; reached only by a synthetic worst case | Heap 516 MiB (0.54 GB) on 10,000 prompts tiled from local real text, 537 MiB on synthetic multilingual text, 717 MiB (0.75 GB decimal) on an all-two-byte worst case of 18.7 k characters per prompt; process RSS runs 270-300 MiB above the heap. The earlier 0.9 GB inference was too high: it assumed every character costs two bytes and the text alone costs 0.46 GB. Table 12 |
| Keystroke cost at 35,675 prompts (uncapped) | Whether the full history needs a query structure | Measured (probe) | Folded scan median 29 ms, p99 315 ms (n=72, real-tiled text, clean); rare-letter queries median 106 ms, max 399 ms. Bitmap and reuse do not help. Not shipped (D1) |
| Opt-in archive on a realistic non-Latin corpus | D3's falsifier: size at most 4x the text and p99 at most 16 ms | Retired (#20): first-page p99 9.09 ms ASCII and 12.83 ms multilingual, size 3.61-3.65x | Section 3, step 7, Table 8c. Measured on synthetic 8.2 GB corpora; outcome: ships opt-in |
| Cold start at 8.2 GB | Paid on first run and after cache loss | Partly measured | First start with the offset cache, warm page cache: 2.38 s (2.32-2.42, #25). With the page cache dropped: not measured |
| Shape of a real 8.2 GB corpus | All 8.2 GB figures extrapolate one user's 289 MB | Not measured | Counts-only shape of a real 8.2 GB corpus; the local ratio would give 30-40 k prompts and 0.4-0.6 G characters |
| FTS5 on Node 22.19 | Step 7 depends on it | Retired by measurement | 22.19.0 bundles SQLite 3.50.4 with FTS5; 22.16.0 is the first tag with it [1, 2]; still experimental [1]. Measured (P4; Linux x86_64, Node 22.19.0; synthetic 289 MB and 8.2 GB corpora): `node:sqlite` loads with no flag and prints an ExperimentalWarning, an FTS5 trigram table builds, and match counts equal a substring scan on 5 of 5 queries at each scale (Table 6). The archive suppresses that one warning (section 3, step 7) |
| Chatter-marker reliability | A wrong marker drops typed prompts or leaks chatter | Retired locally | Three independent markers select the same 14 prompts in 8 files (one-off count on the local corpus, no script); the contract is unversioned and fails open. The replay path is closed (section 4.1) |
| Four prompts in an `agent-message` tag | Possibly chatter from an unknown tool | Accepted | 4 of 1,314 prompts (0.3%); not pelegate's. Not filtered until the source is known |
| Whether hierarchical filters prune | Bloom-filter hierarchies were an early candidate | Retired | Per-file trigram Bloom filters prune 0% of files at query length 2 and a median 44% at length 3 (P6, n=100) |
| Whether SIMD beyond the runtime pays | Needs a build step or binary | Retired | The character-mask scan is 0.2 ms of about 30 ms per keystroke; the byte marker search dominates only the one-time cold scan |
| Why the loader was 3x the scan at 8.2 GB | Locally they matched (471 and 473 ms) | Largely retired (#21) | The store re-sorted its whole array on every insert. On a dense synthetic 486 MB corpus with 36,000 prompts, ordered insertion cut time inside `add()` from 4,306 to 694 ms and the full load from 4,724 ms (4,582-5,295) to 1,183 ms (1,167-1,207), 7 interleaved runs. Not re-measured on the 8.2 GB corpus (the slice's own 2 s check at that scale was not run) |
| Matcher fidelity | The probes and then the shipped matcher re-implement pi-tui's `fuzzyFilter` | Retired, with a drift risk (#23) | A parity test imports pi-tui's own functions and compares match, score and order over 608 texts and 70 queries; changing any scoring constant fails it. The package declares pi-tui as a peer at `*`, so a newer pi-tui would silently keep the old scoring until the test runs against it; a scheduled run against the latest pi-tui would catch drift and is not set up |
| Claude Code log at scale | The import reads the whole log synchronously | Accepted, not measured on a real large log | The real log is 1.3 MB. A synthetic 62 MB, 500,000-line log took about 0.5 s and about 345 MB resident in one exploratory run (SUSPECTED, one run) |

## 2. Scale and sources

Table 1 compares the local corpus with the synthetic one. Both are append-mostly JSONL. The generator is given a byte target (8,290,000,000) and stops after the last whole file below it, hence the 8,228,250,527 bytes written.

Table 1. Corpus shape (prompts are occurrences, before de-duplication).

| Measure | Local | Synthetic 8.2 GB |
|---|---|---|
| Session files (directories) | 684 (67) | 19,793 (1,459) |
| Bytes on disk | 289,177,598 | 8,228,250,527 |
| Prompts | 1,314 | 35,675 (34,066 unique) |
| Prompt text | 18.3 M characters, about 6% of bytes | 473.5 M characters |
| Prompt length | median 1.4 k, p90 56 k, max 130 k characters | drawn from the local lengths |

Prompts are long, so most contain nearly every common character. The synthetic text is ASCII, while 99% of local files hold a character above U+00FF, which makes V8 store strings as two bytes per character; the P1 string scan takes 473 ms on local real text against 221 ms on a synthetic corpus of the same size, so synthetic timings are lower bounds.

Table 2. Sizing per source after chatter exclusion, measured locally ("unique" is exact-text unique).

| Source | Raw bytes | Files | Indexed (unique) |
|---|---|---|---|
| pi sessions | 289,177,598 | 684 | 1,243 prompts, 18,137,275 B (14 chatter prompts removed) |
| Claude Code `history.jsonl` | 1,322,913 | 1 | 4,015 prompts, 555,061 B |
| Claude Code main transcripts, human-origin | 221,483,824 | 29 | 712 prompts, 167,449 B (652 also in the log) |
| Claude Code subagent transcripts | 1,543,846,445 | 1,117 | 0 (all agent traffic) |
| Chosen: pi plus Claude Code log | 290,500,511 | 685 | 5,258 prompts, 18,692,336 B |

Chatter is 1.07% of local pi prompts; a delegation-heavy host will have more. Scaled to 8.2 GB by bytes (factor 28.4, assuming the local ratios hold), pi yields about 35,200 unique prompts, close to the synthetic corpus's 34,066.

## 3. The ladder, as built

Each step changes one variable, is measured against the step before, and is worth shipping alone. Table 11 in section 9 lists each slice with its PR and measured effect. Speedups at design time are against one baseline, the loader of `b5a4600`, which read synchronously (Table 3).

Table 3. Load time of the loaders before any slice (probe setting; median, range, n).

| Revision | Local | Synthetic 8.2 GB |
|---|---|---|
| `b5a4600` on main, synchronous (baseline) | 471 ms (467-486, n=10) | 19.4 s (19.2-30.5, n=3) |
| #9, lazy (measured on its branch tip before #9 was folded into #10) | 482 ms (473-486, n=10) | 26.8 s (19.9-33.7, n=2, thin: 2 runs excluded for load) |
| #10, asynchronous (measured on its branch tip before squash; merged as `bc00877`) | total 531 ms (523-566), first result 57 ms, longest stall 9 ms (n=10) | total 23.8 s (23.1-24.5), first result 165 ms (160-170), longest stall 17.0 ms (15.7-18.3); n=2, thin (4 runs excluded for load). 1.2x the baseline and a first result at 0.17 s, against 1.1x and under 0.35 s expected |

### Step 0: the loading shell of #9 and #10 (done)

The lazy, asynchronous loader is the frame later steps plug into. It landed as #10 (which absorbed #9) with the fixes of #16. Acceptance still owed: a live pi session. Falsifier: longest stall above 50 ms, or total above 1.5x the baseline, at 8.2 GB.

### Step 1: exclude chatter at ingest (done, #13)

Variable: the admitted prompt set. On local data it removes 14 prompts (1.07%) and leaves load time unchanged. Falsifier: a typed prompt starting with the tag, or missed chatter above 1% of prompts. Section 4.1 has the rule, the contract and the two paths it applies on.

### Step 1b: insert in order (done, #21)

Variable: the store's insertion cost. The store re-sorted its whole list on every add, which was superlinear in the prompt count and the likeliest cause of the loader being 3x the scan at 8.2 GB. Options: keep the sort (simple, quadratic); a binary-search insert (small, keeps order and ties); a heap or sorted-set structure (more code, no benefit for lookups that need the array order); sort once after the load (cheap, but search results would be wrong during the asynchronous load, which streams them). Chosen: binary search with a splice, at most 10,000 items, which preserves the old tie behavior exactly: a new entry goes after all equal times, a duplicate bumped to a newer time lands before its new ties as a stable sort left it, a bump to an equal or older time changes nothing, and eviction runs after the insert. A randomized comparison against the old sort and six deliberate breaks of the insert each fail a test, and the final order hashes identically before and after on both corpora. Measured on a dense synthetic 486 MB corpus (36,000 prompts): full load 4,724 ms (4,582-5,295) to 1,183 ms (1,167-1,207), time inside `add()` 4,306 to 694 ms, longest stall 23 to 6 ms; on a session-shaped 516 MB corpus (2,224 prompts) 809 to 776 ms, so the gain is for prompt-dense corpora (Linux, Node 22.19.0, 7 interleaved runs, exploratory). Falsifier: extraction and insertion above 2 s on the synthetic 8.2 GB corpus (not yet run). A NaN timestamp would be misplaced by the binary search; callers pass real times, so this is accepted.

### Step 2: a per-file offset cache (done, #25; decision D2)

Each session file's entry is saved under a key modelled on a git index entry [3]: path, inode, size, modification time, the offset past the last complete line, and a salted hash of the first 4 KiB, plus the byte offsets and timestamps of its prompt lines, never prompt text. A warm start lists directories and stats every file. An unchanged key reuses the cached line positions; a larger size with the same inode and head hash reads only the bytes after the saved offset; a smaller size, new inode or changed head re-reads the file; a missing file drops its entry; and a file modified within the timestamp tick of its own scan is read again, per git's racy-timestamp rule [3]. The head hash is read only when the stat changed (reading it for every file costs 0.7 s at 8.2 GB). Variable: where prompts come from on a warm start.

The design first measured a full-text variant (Table 4) to learn the ceiling; D2 rejects shipping it because it writes prompt text to disk.

Table 4. Probe: warm start with a full-text per-file cache (P2; median, range, n; speedup against the Table 3 baseline). This is the bound the shipped cache is judged against, not what shipped.

| Case | Local | Synthetic 8.2 GB (noisy, load 10-26) |
|---|---|---|
| Baseline loader | 471 ms | 19.4 s |
| Warm, nothing changed | 17.6 ms (14.9-18.9, n=10), 27x | 416 ms (381-607, n=3), 47x |
| Warm, 20-25 files appended, 5 new | 19.1 ms (17.6-22.3, n=10), 25x | 516 ms (370-615, n=3), 38x |
| Cache size | 18.5 MB | 479 MB |

Table 5. As built: the offset-only cache (#25; Linux x86_64, 32 cores, Node 22.19.0, 7 runs, median and range, fresh process per run, warm page cache; baseline is `main` before the PR, which already had the byte prefilter and ordered insert, so these speedups are not Table 4's).

| Corpus (synthetic) | Baseline | Nothing changed | One file appended | First start (builds the cache) |
|---|---|---|---|---|
| 287 MB, 625 files | 98 ms (87-102) | 55 ms (53-60) | 62 ms (61-64) | 128 ms (116-141) |
| 8.2 GB, 19,793 files | 2.68 s (2.64-2.70) | 603 ms (568-688) | 674 ms (638-703) | 2.38 s (2.32-2.42) |

The cache is 6.2 MB at 8.2 GB, almost all of it one entry of about 280 bytes per session file. At 8.2 GB the directory listing and the stat sweep of 19.8 thousand files are what remains of a warm start; going lower needs a change journal, a follow-up. An independent run on macOS arm64 (Node 22, 3,000 files, 180,000 prompts) measured baseline 1,451 ms (1,006-1,552), first start 756 ms, nothing changed 236 ms and one file appended 232 ms, which supports the warm-start target but not the first-start overhead, which did not reproduce. Acceptance (D2's falsifier): a nothing-changed warm start under 1 s at 8.2 GB; measured 603 ms, so it holds on that machine and corpus.

Decision D2 (section 7.1): the cache holds keys, offsets and timestamps only, and a warm start re-reads the cached prompt lines in place, newest first, until it has the capped 10,000 unique prompts. A full-text cache would write prompt text to disk, contradicting the README's promise that deleting a session removes its prompts. The cache is one file, `prompt-history.cache`, beside pi's sessions directory, readable only by its owner, written by atomic rename so two pi sessions cannot interleave writes, and cleared by deleting it. The README now says that a file of positions, holding no prompt text, is written.

Cache hardening. Each cached line is checked as it is read (a newline before and after it, a prompt that parses, the cached timestamp); a file with a failing line is read in full once and the cache is marked dirty, and a second failure drops the entry for that load, so there is no loop. The check is required because an in-place rewrite that keeps the inode and the first 4 KiB but grows the file would otherwise keep stale line offsets and lose prompts silently and on every load; with it a stale position costs time and never prompts. The saved cache keeps line positions for the newest 20,000 lines only, because the file otherwise grows with total prompts (about 32 bytes each); a file that lost lines is read in full when the kept lines hold fewer than 10,000 unique prompts, which costs time only, and only for a corpus that is mostly duplicates. Ties and duplicates replay in a cold scan's arrival order, so warm and cold loads agree at the 10,000 boundary (a seeded parity test of 150 corpora). The head hash is salted per cache, because an unsalted hash of a short session's first bytes could confirm a guessed first prompt offline, and the file is created owner-only with exclusive create and rename. One accepted limit: a same-size, same-mtime, same-inode rewrite that turns an uncached line into a prompt is missed, which the changelog states as such rather than saying a stale cache never costs prompts. Each entry records the time its file was stat-ed and the racy window is anchored there, not at the cache write time. A file is racy when its mtime is within 2 s of the anchor, and a file's stat time is never later than the cache write, so the new racy set contains the old one: after a long load the write-time anchor trusted a file edited in the same tick as its scan, which is a correctness gap that this closes, at the price of re-reading more files, not fewer; a write also sweeps `prompt-history.cache.<pid>.<hex>.tmp` files over an hour old that a killed write left behind (#26).

Falsifier for the design: a nothing-changed warm start above 1 s at 8.2 GB on an idle machine, which reopens the full-text cache as an opt-in (D2).

### Step 3: a byte-level line prefilter (done, #22)

A separate step, so the cache and the prefilter are measured apart. Ingest searches the raw `Buffer` for the user-message marker with `Buffer.indexOf` and parses only matching lines, instead of decoding and splitting the whole file. Variable: how a buffer becomes candidate lines. Probe P1 measured 224 ms against 473 ms for the string scan on local real text (2.1x; n=10, IQR 5 and 17 ms), but 5.9 s against 6.6 s on synthetic ASCII 8.2 GB (1.12x; n=3), because ASCII decodes cheaply. As built, on a 298 MB non-ASCII synthetic corpus (756 files; Linux, Node 24.24, load below 0.4, interleaved, 7 runs): loader alone 417 ms (406-425) to 91 ms (83-102), 4.6x; through the history store 443 ms (435-449) to 121 ms (108-123), 3.7x. Both versions return the same prompts (count and content hash). The step's bar was 1.3x on non-ASCII text; it is met on a 298 MB corpus, and has not been measured on a non-ASCII 8.2 GB corpus. `Buffer.indexOf` reaches SIMD only via libc `memchr`; V8 and Node have no SIMD substring search of their own in shipped versions [4, 5].

The marker as built is `"user"`, deliberately looser than `"role":"user"`: the prefilter only selects candidate lines and the full JSON parse still decides. That also keeps user messages written with spaced or reordered JSON, which the old string filter dropped. Edge cases traced against the full parse: CRLF, a byte-order mark on line 1, an empty file, no trailing newline, a marker only in a nested assistant field, U+2028 and U+0085, and lone surrogates, and all matched the full parse; a newline byte cannot occur inside a UTF-8 sequence, so a slice cannot split a character. Five deliberate breaks of the prefilter each fail a test. When the cache arrived, the line scanner moved into one place shared by the loader and the cache. Falsifier: under 1.3x on a non-ASCII 8.2 GB corpus, which drops the step.

### Step 4: fold case once at ingest (done, #23)

The current matcher lowercased every prompt on every keystroke, which dominates on two-byte text. Each store entry now keeps its folded text, computed when the entry is added, and a small matcher of our own scores the folded text with pi-tui's rules, because pi-tui's own functions lowercase both strings on every call and would give no saving. Variable: the text the matcher reads. Folding is `String.prototype.toLowerCase`, as in pi-tui. The parity test compares match, score and order against pi-tui's real `fuzzyMatch` and `fuzzyFilter` (imported from the installed package, not a copy) over 608 synthetic texts and 70 queries covering case variants, İ, final sigma, ß, ǅ, CJK and astral characters, and fails when the boundary bonus, the later-match penalty or the gap penalty changes. The UI never uses match positions, so the length change when İ folds to two code units misplaces nothing; a future highlight would have to map folded indices back to the original. Probe measurements (P3, `bench/probes/p3-query.mjs`; one-off, Node 26.13.1, the local corpus and a synthetic one tiled with real prompt lengths): median 19.9 to 1.08 ms locally (n=288 keystrokes) and 558 to 29 ms at 35,675 prompts (n=72). As built, measured in the extension at the cap (10,000 synthetic prompts, 103.5 M characters, 7 passes of 75 keystrokes; Linux, Node 22.19.0; exploratory): median 293.3 ms (288.4-295.5) to 87.6 ms (86.2-89.5), 3.3x, and slowest keystroke 960 to 357 ms. The 19x of the probe did not carry over. A likely cause is that the shipped matcher scores every match and tracks word boundaries, which the probe's folded scan did not, but that was not isolated.

Cost: memory. A folded copy of a prompt containing a capital adds about 2 bytes per character (20.6 KB per prompt on average in the measurement, 197 MiB over 197 MiB of prompt text, every prompt there holding a capital, text with some non-ASCII). A prompt that is already lowercase shares one string with its folded copy and adds nothing, pinned by a test. Two other proposals were measured and dropped: a 64-bit character bitmap per prompt rejects almost nothing, because a 14 k-character average prompt holds nearly every letter (the mask scan is 0.2 ms of about 30 ms per keystroke); and reusing the previous result set saves nothing, because a short subsequence query matches 70-95% of prompts. Content deduplication already exists in the store, and duplicates are 4% of local prompts. Falsifier: folded matching less than 2x faster than the current matcher at median on real text at 10,000 or more prompts. It is met on synthetic text (3.3x) and untested on real text.

### Step 5: keep the 10,000-prompt cap (decided, D1)

Variable: how many prompts are resident and searched (today the newest 10,000). The cap bounds memory and keystroke work, and removes the need for an uncapped query path (step 6). Loading is unaffected either way. Decision D1 (section 7.1): keep the cap.

The build changed two of D1's supporting claims. The keystroke cost at the cap is not about 8 ms: step 4's measurement gives a median of 87.6 ms and a slowest keystroke of 357 ms on 103.5 M characters of synthetic text (10,000 prompts averaging 10.3 k characters, against a local mean of 13.9 k and median of 1.4 k). That is a large gain on the 293 ms before folding but still above the 16 ms frame at the median, so the cap does not by itself make search interactive on long prompts. And the heap estimate of 0.46 GB at the cap described the text alone; the inference that folded copies would take it to about 0.9 GB on real text was measured in #27 (Table 12) and did not hold: the heap at the cap is 516 MiB on real-text prompts and 537 MiB on synthetic multilingual text, under D1's 0.75 GB falsifier, which only a synthetic all-two-byte worst case reaches. The run-to-run spread of the median is small (86.2-89.5 ms over 7 passes), so a threshold for the slowest keystroke can be set from the spread once real-text figures exist; until then it stays unset. A user report of search lag reopens whether the capped store needs sliced matching (step 6, option a), which D3 rejected only for the uncapped case.

Table 12. Resident memory of 10,000 prompts at the cap (#27; Node 22.19.0; macOS arm64, Apple M1 Max, 10 cores, 32 GB, a shared laptop with load 3-9 from other work; `bench/heap.ts` and `bench/heap-load.ts`, one fresh process per run, garbage collected twice before reading `process.memoryUsage()`; exploratory). "Store" is `PromptHistoryStore` as shipped (text plus folded copy); "plain" is the same maps and array without the folded copy, the shape before #23. Heap is `heapUsed` minus its value before the prompts were added: identical in 3 of 3 runs for each corpus (a seeded generator, so this is determinism, not a noise estimate), so the table gives one value. RSS spread is about 20 MiB over 3 runs. Prompts carry a unique prefix, so none is deduplicated, and each is a fresh flat string.

| Corpus (10,000 prompts) | Characters; mean per prompt | Prompts with a character above U+00FF | Heap, store | Heap, plain | Folded copies add | RSS, store |
|---|---|---|---|---|---|---|
| Synthetic ASCII with capitals | 133.7 M; 13.4 k | 0% | 256.9 MiB | 128.8 MiB | 128.1 MiB (1 byte per character) | 399-405 MiB |
| Synthetic multilingual (Latin with accents 60%, Cyrillic 20%, CJK 20% of words) | 140.3 M; 14.0 k | 97.8% | 536.9 MiB | 268.8 MiB | 268.1 MiB (2 bytes per character) | 698-707 MiB |
| Real: the local pi prompts (1,243 distinct) tiled with a unique prefix, so lengths and scripts are real | 144.8 M; 14.5 k | 43.6% | 515.9 MiB | 258.5 MiB | 257.4 MiB | 782-802 MiB |
| Worst case: all two-byte (Cyrillic and CJK), capitals, lengths scaled by 1.35 | 187.4 M; 18.7 k | 100% | 716.9 MiB | 358.8 MiB | 358.1 MiB | 917-955 MiB |

Reading it. The folded copy doubles the heap whenever a prompt holds a capital, at 1 byte per character for one-byte text and 2 for two-byte text, so the store costs about 2 bytes per character on one-byte text and 3.7-4.0 on two-byte or mixed text (heap per character: 2.01, 4.01, 3.74 and 4.01 bytes for the four rows). Against the 0.75 GB falsifier (750 MB, or 715 MiB): real text is at 72% of it (0.54 GB), the multilingual text at 75%, and only the worst case, whose prompts average 29% longer than the local ones and are entirely two-byte, is at it (717 MiB is 752 MB, 0.2% over the bound). The falsifier does not fire on realistic text, so D1 stands. A corpus with mean 13.9 k characters, all two-byte and all with a capital, would take about 531 MiB by the same per-character cost. Two cautions. First, the falsifier is stated on the heap; the figure the operating system sees is higher (RSS 782-802 MiB on real text, with the Node runtime itself about 100 MiB of it (RSS before the prompts were added) and V8's unused heap space the rest), so a bound meant as "the process stays under 0.75 GB" would be exceeded by the real corpus and should say so. Second, the real corpus is 1,243 distinct prompts, replicated, so its length and script mix is one user's and the 43.6% share is that user's.

Through the real loader (`buildStore` on a synthetic 3.5 GB corpus of 8,224 files, 10,000 prompts, 133.5 M characters, almost all ASCII; fresh process per run, warm page cache): the heap after the load is 292-302 MiB, 35-45 MiB above Table 12's 257 MiB for the same text added directly (not isolated; the cache and loader structures are the candidates). RSS after the load is 448-449 MiB with the cache warm (3 runs), 549 MiB on the run that builds the cache and 618 MiB with no cache (1 run each), where the peak RSS reached during the load is 451-453, 555 and 679 MiB. With the opt-in archive on and the same warm cache, RSS after the load and the archive update is 491-496 MiB (3 runs, about 45 MiB above the same run without it, since the archive's worker thread shares the process and holds SQLite's page cache), the first build peaks at 549 MiB (1 run), and the archive file is 752 MB. The archive's cost is therefore bounded and small next to the store's.

### Step 6: an uncapped in-memory query path (not planned, D3)

At 35,675 prompts the folded scan has median 29 ms and p99 315 ms; at 131,400 prompts (1.84 G characters, synthetic, P3 at 100x, n=120 keystrokes, load 5.3) it has median 112 ms and p99 915 ms, about 4x for 3.7x the prompts, so cost follows total characters. The slow queries are not those with large result sets but those with rare letters: they match about half the prompts yet must scan deep into each long prompt (median 106 ms, max 399 ms). A query that matches nothing costs at least as much, since every prompt is scanned to its end. So no early exit bounds the worst case; what can be bounded is how long the main thread blocks. Options considered: (a) match on the main thread in slices that yield to input, listing newest-first matches as they are found; (b) match on a `worker_threads` worker and stream results, at the cost of a second copy of the prompts; (c) an index proposing candidates for the matcher to verify, sound only for substring-like queries because a subsequence query has no required trigrams. Decision D3 plans none of these for the uncapped case: all three need every prompt resident (an estimated 1.7 GB on real text, 3.5 bytes times 473.5 M characters, an estimate not a measurement), which the cap exists to avoid. Not measured: the stall and completion time of option (a).

### Step 7: an opt-in on-disk trigram archive (in progress, #20; decision D3)

A **trigram** is three consecutive characters; a trigram index maps each to the prompts containing it, so a substring query reads only prompts holding all its trigrams [6, 7]. The archive is SQLite's **FTS5** full-text module with its trigram tokenizer, via Node's built-in `node:sqlite`, with the capped store alone answering queries under 3 characters [8]. Memory is bounded by SQLite's page cache, not the JS heap. An in-memory trigram index had p99 459-502 ms at 35,675 prompts, because common-trigram queries still verify most prompts, and trigrams answer substring, not subsequence, queries.

Table 6 gives the design-time probe (P4) on the synthetic 8.2 GB corpus (35,675 prompts, 473.5 M characters), each beside its prior expectation. Queries are the newest 50 matches (top-50) and a full match count; n=20 per query length at 8.2 GB, one build per platform, no flags.

Table 6. P4: SQLite FTS5 trigram at 8.2 GB (median, p99 where given).

| Measure | macOS arm64, Node 26.13.1, SQLite 3.54.1 | Linux x86_64, Node 22.19.0, SQLite 3.50.4, tmpfs | Expected |
|---|---|---|---|
| Build: insert, then optimize | 51.5 s + 7.3 s (n=1, load 5.8) | 30.8 s + 2.3 s (n=1, load 1.0) | minutes |
| Database size | 1.6 GB, 3.4x the text | 1.6 GB (1,595,887,616 bytes), 3.4x | 2-4x |
| Query of 3 or more characters, top-50 | 0.03-0.15 ms, p99 at most 0.20 | 0.02-0.08 ms, p99 at most 2.5 | 5-50 ms |
| Query of 3 or more characters, full count | 0.44 ms at 3 characters, 2.0-4.3 ms at 4-8; p99 at most 9.8 | 0.29 ms at 3, 1.2-2.3 ms at 4-8; p99 at most 5.5 | 5-50 ms |
| Query of 1-2 characters (LIKE, top-50) | 0.16-0.22 ms, p99 at most 0.57 | 0.07-0.09 ms; p99 147 ms at 1 character and 12 ms at 2 (one slow query each in 20) | not predicted |
| Resident memory | 1,069 MB after build, 1,540 MB after queries; the harness holds the prompts, so SQLite's share is about 480 MB | 1,209 MB after build, 1,127 MB after queries against 1,202 MB before the build; no growth measured | flat |
| Match counts equal a substring scan | 5 of 5 | 5 of 5 | all |

Limits: one build per platform; the 1-2 character rows stop after 50 hits, so they are not full scans; the only full scan under 3 characters was measured on the 289 MB real corpus (macOS, n=30): median 14.1 ms, about 0.4 s at 8.2 GB by linear extrapolation, not measured. Linux used tmpfs, so its build times exclude disk writes. At 289 MB real text the database was 3.5x the text and top-50 queries took 0.03-0.11 ms.

**Design.** Location: `prompt-history.archive.sqlite` beside the offset cache, created owner-only before SQLite opens it (SQLite gives its `-wal` and `-shm` files the database's mode); an XDG cache directory would split the extension's files across two roots, and the sessions root would mix a derived copy into pi's own data. Setting: one environment variable, `PI_PROMPT_HISTORY_ARCHIVE=1` (or `true`, `on`, `yes`), following the `PI_PROMPT_HISTORY_CLAUDE` precedent; unset means off and no file is created. Loading `node:sqlite` prints an ExperimentalWarning on 22.x and 24.x that would land in the TUI, so the module is imported lazily with that one warning dropped for the duration of the import; an import failure keeps search capped and says why. Incremental fill: the archive keeps the cache's per-file identity in its own table, written in the same transaction as that file's rows, reuses the loader's single walk and stat, and reads its own gap when the cache pass did not supply the bytes (the cache reads nothing for an unchanged file and keeps only the newest 20,000 lines). Deletion must delete text, not just rows: a deleted FTS5 row leaves its text in free pages and older index segments, so the archive sets `secure_delete` and FTS5's `secure-delete` option and checkpoints the write-ahead log after a prune, and a test writes a unique string, prunes its session and asserts the string is in none of the three files. A path is pruned only when `lstat` reports it gone, never because the root vanished or the walk failed. A corrupt database is deleted (only if the path still has the inode that was opened) and rebuilt, since it is derived data; a locked database skips that load's fill. Results are listed after the capped store's results, marked `[archive]`, substring and case-insensitive, newest first as they stream from the index across event-loop ticks, and dropped when the text is already in the store.

**Measurements and the choices they forced.** Table 7 gives the extension's own measurements on synthetic 8.2 GB corpora (Linux, Node 22.19.0, 35,675 prompts each, 3 runs, n=20 searches per query length). Filling the archive on the main thread gave a database of 1.60 GB (3.38x the text) on ASCII, a first fill of 152 s in the background while the capped load finished in 0.64 s, a warm reload with nothing changed of 744 ms against 627-669 ms on `main`, and main-thread stalls of up to 191 ms (p99 71 ms) during the fill, over the 16 ms bound; so the fill runs on a worker thread. Sorting every match by timestamp on each page gave an archive part of a keystroke with p99 68-105 ms; encoding the timestamp in the row id removed the sort but grew the database (Table 8), which started the rowid history below.

Table 7. The archive in the extension, second implementation (time-encoded rowids, worker-thread fill). Superseded by the dense-rowid decision below; kept because it is the measurement that tripped D3's size falsifier.

| | ASCII | Scrambled non-ASCII (about 19% of letters replaced at random by accented Latin, Cyrillic, CJK or emoji) |
|---|---|---|
| First fill, in the background (one run each) | 169 s | 311 s |
| Capped load finishes at | 0.66 s | 1.21 s |
| Archive rows against corpus prompts | equal | equal |
| Database, ratio to prompt text (UTF-8 bytes) | 1.89 GB, 3.95x | 3.18 GB, 5.71x |
| Main-thread stall during the fill, p99 / max | 2.1 / 71 ms | 2.1 / 189 ms |
| Warm reload, nothing changed | 725 ms | 1,418 ms |
| Archive part of a keystroke, max | 8.3-10.9 ms | 8.3-8.7 ms |

The keystroke maximum is an artifact: the search stopped at its 8 ms budget, so the measured maximum was the budget itself, and about half of the archive calls stopped early (on the non-ASCII corpus the median result count was 1-38 where up to 200 matches existed). The uncut query has p99 up to 48 ms on the scrambled corpus. The first build in the extension took 152-311 s at 8.2 GB (one run per corpus and implementation), not the 33-59 s (insert plus optimize) of the standalone probe in Table 6, which excludes extraction and the main-thread slicing.

A standalone size experiment then built each variant as a bare FTS5 trigram table (secure-delete on, no optimize, side tables not counted) on both corpora (Linux, Node 22.19.0; query p99 over n=20 per query length, lengths 3-8); match counts equal a substring scan in every variant.

Table 8. Size experiment: size against text, query p99.

| Variant | ASCII | Scrambled non-ASCII |
|---|---|---|
| Dense rowids, detail=full | 3.36x, 6.9 ms | 4.07x, 48 ms |
| Rowids encode time, detail=full | 3.91x, 6.8 ms | 5.58x, 48 ms |
| Dense rowids, detail=none (LIKE) | 1.19x, 18 ms | 1.75x, 228 ms |
| Rowids encode time, detail=none | 1.73x, 19 ms | 3.27x, 233 ms |
| Dense rowids, detail=column (LIKE) | 1.48x, 19 ms | 2.50x, 236 ms |

On the scrambled corpus no variant meets both size at most 4x and p99 at most 16 ms. That corpus replaces letters at random and so has far more distinct trigrams than real text would; it is a pessimistic bound, not a measurement of the real case, and the only real-text figure so far (289 MB) was 3.5x.

**Decision history.** The rowid scheme changed three times, each time after a measurement:

1. Milliseconds x 1024 + slot (schema 2). Rowid order is time order, so search streams matches newest first; Table 7 measured it, and the size experiment (Table 8) found it 16-37% larger than dense rowids, over 4x on the scrambled corpus.
2. Dense rowids in arrival order (schemas 3 and 4). Chosen after the size experiment as the smallest variant that kept ASCII p99 within 16 ms, since the smaller-index variants cost about 2.6x in latency on ASCII (18-19 against 6.9 ms) and 4.8x on the scrambled corpus (228-236 against 48 ms). Rowid order is no longer time order, so a search first read the rowid and time of every match older than the store's oldest prompt, then listed them newest first; it ran across event-loop ticks, so typing was never blocked, but its total cost grew with the number of matches. Schema 4 made the ids never reused, after a review found that a file replaced in place while a search was paused could hand its freed ids to unrelated prompts. The pre-registered measurement of this scheme failed on latency (Table 8a).
3. Whole seconds x 64 + slot (schema 5, current). Rowid order is time order to the second again, so search streams the newest matches straight from the index and stops once the list is full, with no pass over older matches; the gaps between rowids are 16,000 times smaller than in scheme 1, which should keep most of dense rowids' size. The other option weighed was dense rowids inserted in time order with a bounded re-sort of a window at search time, which keeps the smallest database but makes the order approximate where a file is replaced in place or prompts arrive out of time order; Ctrl+R users expect exact newest-first order, so it was rejected.

Scheme 3 in detail. A prompt's rowid is its whole second since the epoch times 64, plus the slot after the highest one taken in that second, so prompts of one second are listed in the order they were archived, the latest first, whatever their milliseconds; the listed time is still exact. When a second's 64 slots are all taken, the prompt takes the next free slot of the following second, and so on (spilling forward). Spilled rows list after every earlier row of their second and before every row of the later second archived after them, so order holds for prompts archived in time order; the one exception is a later second's rows archived before the spill, which list below the spilled rows. A search limited by the store's oldest time reads up to the end of that second, or further when that second spilled, and drops rows the store already holds. A rowid freed by a delete may be taken again, but never by a running search: each step reads a row's id, text and time inside the read snapshot that the search's statement holds until it ends. Tests pin the encoding, the order within a second, both spill cases and the limit across a spill.

Table 8a. The dense-rowid scheme against its pre-registered outcomes (synthetic 8.2 GB corpora, 35,675 prompts each: ASCII, and a multilingual corpus mixing encyclopedia text in Japanese, Chinese, Russian, German and French with English and permissively licensed code, at about 54% ASCII letters, 10% Han, 8% Cyrillic and 4% kana, each source reused at most 1.9 times; Linux, Node 22.19.0; each p99 pooled over 660 queries, 594 that match and 66 that do not, in three fresh-process runs).

| | ASCII | Multilingual (governs) |
|---|---|---|
| Whole database against prompt text (UTF-8) | 3.38x | 3.15x |
| Uncut archive query, pooled p99, runs 1/2/3 | 34.3 / 29.9 / 29.5 ms | 88.3 / 89.6 / 85.4 ms |
| Longest single search step, p99 (max) | 10.1-10.6 ms (26) | 14-21 ms (180) |
| First fill, in the worker (one run each, not three) | 162 s | 193 s |
| Main-thread stall during the fill, p99 (max) | 1.1 ms (71) | 1.1 ms (288) |
| Warm reload stall as measured, archive on against off | 75 against 29 ms | 294 against 27 ms |
| Archive rows against corpus prompts | equal | equal |

Size passed on both corpora and p99 failed (88 ms against 16 ms), so the result was outcome (c): the archive did not ship as is. The cause is the ordering, not the script: Latin-script queries on the multilingual corpus had p99 69 ms, close to the Han, kana and Cyrillic figures (85-89 ms), and the ASCII corpus also missed at 30 ms, while the standalone experiment had streamed the newest matches of the same index by rowid in 6.9 ms.

**The warm-reload stall.** Table 8a's reload row is a measurement artifact, not a cost of the archive. The capped loader adds the newest 10,000 prompts to the store in one synchronous run at the end of a warm load (folding each prompt's case dominates it), and the event-loop monitor only records a delay when the loop turns again. With the archive off, the measurement stopped as soon as the load resolved, before the loop turned, so it never saw that run; with the archive on, it went on until the fill ended and did. With both windows ending at the same point after the load (Linux, Node 22.19.0, three fresh-process runs each), the stall was 70-76 ms with the archive off and 70-72 ms with it on for the ASCII corpus, and 284-287 ms off and 285-290 ms on for the multilingual one: the archive adds none. An earlier exploratory local run with both windows ending one timer tick after the load agreed (94-98 ms off, 96-101 ms on, against 25-28 ms off and 95-102 ms on with the original measurement), and a CPU profile of its off run showed the same run inside the capped loader. Opening the archive during a load (worker start, the `node:sqlite` import, the read connection) added no main-thread delay over 15 ms, and a test pins that the store's load never waits for the archive to open or fill. The run at the end of a warm load, about 70 ms on the ASCII corpus and 286 ms on the multilingual one, predates the archive and belongs to the capped loader; it is larger on non-Latin text, where folding case costs more.

**Pre-registered outcomes for scheme 3**, fixed before measuring, with the same method as Table 8a. Size is the whole database (every table, plus the write-ahead log and shared-memory files after a truncating checkpoint) divided by the total prompt text in UTF-8 bytes; p99 is the uncut archive query pooled over 660 queries, taking the median of three fresh-process runs, and a run spread that crosses 16 ms counts as over; both corpora are measured. (a) p99 at most 16 ms and size at most 4x on both corpora: the archive ships. (b) p99 within the bound but size over 4x: it ships opt-in, with the measured size in the README and the setting's description, and the falsifier is amended to that figure. (c) p99 over 16 ms on either corpus: it does not ship; the next candidate is a time-partitioned archive, for example one FTS table per month, searched newest first and stopped once the list is full. Also required to ship: with the archive on, a warm reload stalls no more than with it off, plus noise, and nothing on the Up/Down path waits on the archive. Result: outcome (c) again. Measured on both synthetic 8.2 GB corpora (Linux, Node 22.19.0, three fresh-process runs, each with a fresh set of 666 queries: 100 matching queries per length 3-8 and 66 that match nothing, inner spaces kept, the uncut pass first):

Table 8b. Seconds-encoded rowids against their pre-registered outcomes.

| | ASCII | Multilingual (governs) |
|---|---|---|
| Whole database against prompt text (UTF-8) | 3.65x | 3.61x |
| Uncut archive query, pooled p99, runs 1/2/3 | 28.8 / 27.4 / 29.7 ms | 82.4 / 82.0 / 83.9 ms |
| Longest single search step on the main thread, p99 | 9.9-10.2 ms | 13.8-14.4 ms |
| Resumed search to completion, p99 | 24 ms | 72-82 ms |
| Warm reload stall, same window, archive off against on | 70-76 against 70-72 ms | 284-287 against 285-290 ms |
| First fill, in the worker (one run each, not three) | 159 s | 224 s |

Size passes and p99 fails on both corpora, so the archive does not ship as is; the reload requirement holds. Streaming did not help as expected because the cost lies in reading each listed prompt's text rather than in finding the matches: an exploratory local run on the ASCII corpus took 0.7 ms median for the newest 200 matching rowids against 7.3 ms with their text, the synthetic corpus's prompts being long. A time-partitioned archive, for example one FTS table per month, was the next candidate under outcome (c); the decision below addresses the measured cause instead.

**Decision: fetch archive results a page at a time (#20).** At 8.2 GB, reading each listed prompt's full text dominates the tail: for 200 results, p99 72 ms on the multilingual corpus, all of it text reads; for 20 results, p99 9.4 ms on ASCII and 14.5 ms on the multilingual corpus. So the overlay lists archive matches 20 at a time (`ARCHIVE_PAGE_SIZE`) and fetches the next page on a later tick once the selection comes within 10 rows of the end of the list (`ARCHIVE_PREFETCH_ROWS`), off the keystroke path, so moving the selection never waits on the archive. Each page is read one match past its end and that match is held back for the next page, so the "· more in archive" note is exact: it shows only while another match exists. One search serves every page: it pauses at the page's end with its read snapshot held and resumes from there, so pages concatenate to exactly the rows of one uncut search, newest first and de-duplicated against the capped store and across pages; within a page the search still runs in budgeted steps across ticks. A new query, a store reload or closing the overlay cancels any page in flight. The cost: a paused search holds a read snapshot while the overlay is open, which delays the write-ahead log's truncating checkpoint until it closes (the worker retries every second). Tests cover page boundaries inside runs of same-second rows and at a store entry, prefetch before the end, cancellation mid-page and the note. Result: ship. Measured with the registered method on both synthetic 8.2 GB corpora (Linux, Node 22.19.0, three fresh-process runs of 600 matching and 66 non-matching queries each), timing the first and second page as the overlay fetches them:

Table 8c. Paged archive results (20 per page).

| | ASCII | Multilingual (governs) |
|---|---|---|
| First page, p99, runs 1/2/3 (median) | 9.34 / 8.16 / 9.09 ms (9.09) | 14.79 / 12.83 / 10.95 ms (12.83) |
| First page, max | 12.7 ms | 20.3 ms |
| Second page, p99 | 3.6-4.3 ms | 8.1-9.9 ms |
| Longest main-thread step, p99 (max) | 8.2 ms (9.0) | 9.1-10.2 ms (13.3) |
| Whole database against prompt text (UTF-8) | 3.65x | 3.61x |

The first page's p99 is within 16 ms on both corpora and size within 4x, so the archive ships, opt-in. The step budget is not a hard cap: a step finishes the row it is reading, so a single step can run past 8 ms (13.3 ms at most here). Reopen triggers: a first-page p99 over 16 ms in a real-text report or after a Node or SQLite upgrade.

**Status.** The archive is implemented on its own branch (#20), not yet a PR: `npm run check` passes on Node 26 and Node 22.19.0 with the archive tests, which cover a fill aborted mid-file and resumed, a corrupt database, a locked database, the setting turned off while an archive exists, the archive turned on after a warm cache, a missing sessions root, pruned text absent from all three database files, the rowid encoding and its spill rule, searches outliving the archive, and the load not waiting on the archive. The seconds-encoded rowids missed the latency bound for a 200-result search (Table 8b); fetched 20 at a time, the first page meets it on both corpora (Table 8c), so the archive ships, opt-in.

## 4. Ingest filters

### 4.1 Chatter exclusion (done, #13)

The extraction function drops a user-role prompt whose trimmed text starts with `<pelegate from="`, before text reaches the store, cache or index. It imports nothing from pelegate; without pelegate the tag never occurs and output is unchanged. Contract relied on: pelegate wraps every user-role message it injects in one envelope from a single formatter, which escapes the tag inside bodies, and a pelegate test pins the format [16]. pi records no input source in the session file [17], so the envelope is the only in-file marker; run records, custom entry types and session headers were rejected. `custom_message` entries were already skipped. Failure mode: if the tag changes, chatter reappears in search and nothing breaks. A typed prompt starting with the literal tag would be dropped, which is accepted as negligible and stated in the README as a prefix match. pelegate tracks making the envelope a versioned contract in its own issue (jszaday/pi-pelegate#244).

The rule applies on two paths, because pi replays user-role messages through `addToHistory` on resume, fork and tree navigation, and a pelegate envelope is one: a filter on the file scan alone would let envelopes reappear in search and Up/Down, newest first. One predicate, `isPelegateEnvelope`, serves both the scan and the store's `record` path, so a replay is filtered whether it arrives during or after the load, and a test covers each path. Not pinned: a test that the extension passes the filtering extractor to the loader (the wiring is one import and one call).

### 4.2 Claude Code import (done, #24)

A second source reads `history.jsonl` in Claude Code's config directory (`$CLAUDE_CONFIG_DIR`, else `~/.claude`) in place, taking only the typed text and timestamp; without Claude Code the file is absent and nothing is added or reported. No contract is documented, so it skips unreadable lines, never throws, and excludes pelegate envelopes as for pi sessions. The log holds typed prompts only, covers 14 months against about 6 weeks of transcripts, and is 1.3 MB against 1.77 GB of mostly subagent transcripts. It is read through, not copied, because a copy goes stale and is a second file the user must know to clear. Imported prompts are search-only (D4): they live in a separate map outside the 10,000 cap, are never returned by Up/Down (a navigator test pins this), appear in Ctrl+R marked `[claude]`, and are listed once when pi already has the same text. If Claude Code expires the log, old prompts leave search; the remedy would be an explicit snapshot command, never a silent copy.

Differences from the plan. The design had the adapter reuse the cache's key and offsets; as built it reads the whole log each load, which is simpler and cheap at 1.3 MB, and the adapter is independent of the cache (which is why #24 merged before #25). The import is on by default, with `PI_PROMPT_HISTORY_CLAUDE=0` (or `false`, `off`, `no`) to turn it off: search then covers both tools when both are installed, the log is read in place and never copied, and an absent log changes nothing. Surfacing another tool's prompts without opt-in is privacy-relevant, so the README states this reason; the reopen trigger is a user objecting to the default. Known limits: the log is read whole and synchronously into an unbounded map (one exploratory run: a 62 MB, 500,000-line synthetic log took about 0.5 s and about 345 MB resident), a load that waits on the import lasts as long as the slower source, and the `[claude]` mark is part of the truncated row text in a very narrow overlay. A size cap or yielding every N lines is the follow-up if a large log appears.

## 5. Relation to PRs #9 and #10

Both have landed: #10 absorbed #9 and merged with the fixes of #16. They change when loading happens, while steps 1-4 change what the loader does; the asynchronous overlay is needed anyway because an 8.2 GB cold start takes seconds; and #10's 13% longer load removes a 471 ms freeze. #8 was closed with #10; its remainder, the cache, is step 2. One caution, measured on the synthetic 8.2 GB corpus (macOS): #10 peaks at 838 MB resident (794-881, n=2, thin) against 578 MB (574-581, n=3) for the baseline, about 1.45x.

## 6. Not-invented-here evaluation

Each candidate is judged against the repository's policy of no runtime dependencies and no build step on Node 22.19 or later; "Yes" in the last column means adopting it needs that policy changed or an experimental API accepted; "Accepted" marks the one case this document accepts. Versions, licences and sizes are from the npm registry on 2026-12-17 [9].

Table 9. Dependency and build candidates.

| Candidate | Verdict | Size | Maintenance | Portability | Build step | Licence | Benefit | Policy change |
|---|---|---|---|---|---|---|---|---|
| `node:sqlite` FTS5 trigram | Adopt, opt-in only (D3); in progress | Built in | Node core, experimental | FTS5 from 22.16 | None | MIT, public domain | Table 6: p99 under 10 ms at 8.2 GB for 3 or more characters, 1.6 GB database; as built, size on non-Latin text is the open question (Table 8) | Accepted: experimental API, opt-in only |
| MiniSearch 7.2.0, FlexSearch 0.8.212, Orama 3.1.18 | Reject | 0.8, 2.3, 2.2 MB | Active | Pure JS | None | MIT, Apache-2.0 | Word search, not subsequence; index in the heap | Yes |
| uFuzzy 1.0.19 [15] | Reject | 134 KB | Last release 2025-08 | Pure JS | None | MIT | Does not remove folding or scan cost | Yes |
| fzf-style matcher [14] | Built (#23): a matcher with pi's `fuzzyFilter` scoring on pre-folded text | Peer dependency | Ours and pi | Any | None | n/a | Median 3.3x at the cap (87.6 against 293.3 ms) | No |
| `bloom-filters`, `bloomfilter`, `binary-fuse-filter` | Reject; build in 20-40 lines if needed | 581, 26, 32 KB | Mixed | Pure JS | None | MIT, BSD-3, Apache-2.0 | P6: 0% pruning at length 2, 44% at 3 | Yes, if adopted |
| `simdjson` 0.9.2 bindings [12] | Reject | 39 MB | Last release 2022-05 | Native | Compile or prebuilds | Apache-2.0 | Parse is not dominant after prefiltering | Yes |
| WASM SIMD kernel [13] | Reject | 1-40 KB | Ours | Node 22+ | Toolchain or checked-in binary | n/a | Mask scan under 1% of keystroke time | Yes |
| Native addon (N-API) | Reject | Per platform | Ours | Six or more builds | Yes | n/a | Nothing a built-in lacks | Yes |
| `Buffer.indexOf` prefilter | Adopted (#22) | Built in | Node core | Any | None | MIT | 4.6x loader-only on a 298 MB non-ASCII corpus; 2.1x real text and 1.12x ASCII 8.2 GB in the probe | No |
| tantivy bindings | Reject | Native or WASM | Active | Per platform | Yes | MIT | Fuzzy terms, needs binaries | Yes |

NIH decision. The package ships with no runtime dependency beyond its pi peer dependencies and no build step, so each candidate had to beat building on what Node and pi already provide. Only built-ins are adopted: `Buffer.indexOf` for the prefilter, a small matcher that keeps the scoring of pi's `fuzzyFilter` but reads pre-folded text (pi-tui lowercases both strings on every call, so folding at ingest saves nothing unless the matcher skips that step; a parity test against pi-tui keeps the rankings equal), and `node:sqlite` only behind D3's opt-in, feature-detected so that a Node without it keeps capped search. Every npm candidate is rejected on measured grounds, not by policy alone: the search libraries index words, not subsequences, and keep their index in the heap; uFuzzy does not remove the folding or scan cost that dominates; the Bloom-filter packages prune too little (P6) to pay for any code, borrowed or ours; `simdjson`, WASM and native addons speed up parts (parsing, the character-mask scan) that P1 and P3 show are not dominant, at the price of a build step or binaries per platform. Building our own is limited to code with no mature equivalent that fits: the append cache key, which follows git's index-entry precedent [3] rather than a library. Falsifier: a candidate shown to beat the built-in path by 2x or more on a step's own metric, with no build step, reopens its row.

## 7. Decisions and falsifiers

Thresholds use a 16 ms frame at 60 Hz, the smallest delay a typist perceives as lag. Probe workloads are the local and synthetic 8.2 GB corpora on a 10-core arm64 laptop; as-built workloads are the PR measurements described in section 3.

Table 10. Decisions.

| Decision | Reason | Falsifier |
|---|---|---|
| Cache before indexing | P1, P2: load cost is ingest; warm start 27x faster locally, 47x at 8.2 GB (noisy, full-text probe) | Nothing-changed warm start above 1 s at 8.2 GB on an idle machine (603 ms measured) |
| D2: cache offsets only, no prompt text | Keeps prompt text out of new files; Table 4 bounds the cost and Table 5 measures it | Offset-only nothing-changed warm start above 1 s at 8.2 GB on an idle machine |
| Land #9 and #10 as the shell | Separates when loading happens from what it does | #10 stall above 50 ms or total above 1.5x the baseline at 8.2 GB |
| Envelope-tag chatter filter | The only in-file marker; fails open | A typed prompt starting with the tag, or missed chatter above 1% |
| Insert in order | The sort was superlinear; 4.3 s to 0.7 s inside `add()` on a dense 486 MB corpus | Extraction and insertion above 2 s at 8.2 GB (not yet run) |
| Fold case; no bitmap or result reuse | Median 3.3x in the extension (19x in the probe); bitmap and reuse within noise | Folding under 2x on real text, or bitmap or reuse cutting the folded median by 25% or more on a corpus of short prompts |
| D1: keep the 10,000-prompt cap | Bounds memory and keystroke work | Capped heap on real text above 0.75 GB (measured 0.54 GB, Table 12), or a user report of search lag |
| D3: no uncapped in-memory path; opt-in FTS5 archive for queries of 3 or more characters | Built in; Table 6: p99 under 10 ms against 5-50 ms expected; in the extension, dense and seconds-encoded rowids both missed the bound for 200 results (Tables 8a and 8b), where reading the text dominates; fetched 20 at a time, the first page's p99 is 9.09 ms ASCII and 12.83 ms multilingual at 3.61-3.65x (Table 8c) | First-page p99 above 16 ms on either synthetic 8.2 GB corpus, in a real-text report or after a Node or SQLite upgrade; or size above 4x |
| No Bloom or hierarchical filters | P6: median 44% pruning at length 3 (real), 55% at 8.2 GB | Median above 75% for length 3-4 hit queries on a real 8.2 GB corpus |
| No SIMD beyond the runtime | P3 mask timing: under 1%; marker search one-time after the cache | Cold ingest recurring, with the marker search above 50% of it |
| Claude Code via its history log, read in place | Typed only, small, longest retention | The log found rewritten or expired |
| D4: Claude Code prompts search-only; import on by default | Up/Down recalls what was typed into pi; search covers both tools | Users asking for them in Up/Down, or objecting to the default |

### 7.1 Decision records

Each record lists the options weighed, proven and less conventional, the choice and why it beats the others, its pros, cons and unique traits, the measurements that support it, and the result that would reopen it. **D1** to **D4** are the record labels used elsewhere in this document.

**D1. Keep the 10,000-prompt cap for the resident history.** Options: (a) keep the count cap, which is what Up/Down and search use today; (b) remove it and hold every prompt; (c) a byte budget instead of a count, an unconventional bound that tracks memory directly because prompt length varies from a median 1.4 k to a p90 of 56 k characters; (d) a cap for Up/Down only, with uncapped in-memory search. Chosen: (a). It follows shell precedent (`HISTSIZE` in bash and zsh bounds history by entries), keeps the behavior users already have, and is the only option whose memory stays bounded without new machinery. Removing the cap, (b) or (d), puts an estimated 1.7 GB of prompt text in the heap and moves the folded scan to median 29 ms and p99 315 ms at 35,675 prompts, so the typical keystroke, not only the tail, misses the 16 ms frame; it would need step 6, whose stall and completion are unmeasured. The byte budget (c) bounds memory better but makes "how far back" unpredictable and changes a visible behavior for no measured gain. Cons: on the synthetic 8.2 GB corpus about 70% of the 34,066 unique prompts fall outside the cap, and D3 is the answer for them; and, as built, the capped store's median keystroke is 87.6 ms and the slowest 357 ms on long synthetic prompts (step 4 and step 5), so the cap bounds memory and does not make search interactive. Unique trait: it is the only option that keeps today's behavior, so it ships with no migration. Validation: Table 1, the P3 figures in step 6, the keystroke figures from #23, and the heap measurement of Table 12 (#27). Falsifier: a capped heap above 0.75 GB on real non-ASCII text, which moves the bound to a byte budget. Measured, it does not fire: 516 MiB (0.54 GB) on 10,000 prompts tiled from local real text and 537 MiB on synthetic multilingual text; a synthetic all-two-byte worst case with longer prompts reaches 717 MiB (0.75 GB), so the bound would be reached by a user whose prompts average about 18.7 k characters and are entirely non-Latin. Reopen it on a heap measure from a real corpus of that shape. A second falsifier is a user report of search lag, which reopens sliced matching over the capped store; a numeric threshold for the slowest keystroke is left unset until real-text figures give a run-to-run spread.

**D2. Cache offsets, never prompt text.** Options: (a) no cache, re-reading everything on first use (19.4 s at 8.2 GB with the original loader, 2.68 s with the byte prefilter and ordered insert, 471 ms locally); (b) a full-text per-file cache (Table 4: 0.42 s warm at 8.2 GB, 17.6 ms locally, 479 MB of prompt text on disk); (c) an offset-only cache holding the step 2 key and the byte offset and timestamp of each prompt line, and no text; (d) a full-text cache encrypted with a key in the OS keychain, unconventional, which adds a per-platform dependency and still leaves a copy whose deletion the user cannot see; (e) a shared in-memory daemon, which pi does not provide. Chosen: (c). It removes the whole-corpus read that dominates load while keeping the README's two privacy guarantees: no prompt text is written outside pi's own session files, and deleting a session removes its prompts. Pros: the footprint is metadata only (paths, sizes, offsets, times); a lost or corrupt cache costs one cold start, not data. Cons: a warm start still reads the cached lines, so it is slower than (b) (603 ms against 416 ms, on different machines and baselines); the file reveals when and in which sessions prompts were typed, though not what, which is why it is owner-only and its head hash is salted. Unique trait: it is correct by construction against session deletion, because nothing it holds can answer a query without the session file. Validation: Table 5 measured it at 603 ms (568-688) for a nothing-changed start at 8.2 GB, inside the 1 s limit, and a 6.2 MB file; the per-line validation of cached lines (step 2) makes a stale position cost time and not prompts. Falsifier: an offset-only nothing-changed warm start above 1 s at 8.2 GB on an idle machine, which reopens (b) as an opt-in.

**D3. No uncapped in-memory path; an opt-in FTS5 archive reaches older prompts.** Options: (a) none, so search covers only the capped store; (b) sliced main-thread matching over every prompt, or (c) the same on a worker, both keeping subsequence matching but holding all prompt text resident (about 1.7 GB estimated on real text) with a folded-scan completion p99 of 315 ms at 35,675 prompts and 915 ms at 131,400; (d) SQLite FTS5 with the trigram tokenizer through the built-in `node:sqlite` (Table 6: top-50 p99 at most 2.5 ms and full-count p99 at most 9.8 ms for 3 or more characters, a 1.6 GB database at 3.4x the text on ASCII, substring matching only, an experimental API); (e) an unconventional on-demand scan that re-reads older prompt lines through the D2 offsets per query, holding nothing, which costs a scattered read of up to 0.5 GB per keystroke and cannot be interactive. Chosen: (a) by default, with (d) behind one opt-in setting that is off by default. Reconciliation with D2: the default writes no prompt text, and turning the setting on is the user's explicit consent to one named file holding a copy; when it is on, the database is the only on-disk copy of prompt text, serving as the text store for prompts beyond the cap. The archive is maintained by the same walk and stat sweep as the D2 cache: appended tails are added, and the prompts of a session file deleted on disk are removed at the next load (with the text itself erased, step 7), so deletion reaches the archive at the next load rather than instantly, which the README states. Archive results whose text is already in the capped store are dropped by the store's dedupe key, so a prompt is listed once. Archive results are listed after the capped store's fuzzy results and marked as substring matches; queries of 1-2 characters search the capped store only. If `node:sqlite` is missing or fails, search stays capped and says why.

Differences from the first draft. Turning the setting off keeps the file rather than deleting it: the archive stops reading and updating it, and shows a one-line notice once per session naming the files, saying they still hold prompts of sessions deleted since, and how to remove them or keep them current, because an environment variable is per shell and a pi started from a shell without it would otherwise silently discard a minutes-long build; keeping it silently was rejected as leaving a stale text copy the user may have forgotten. The rowids moved from milliseconds-encoded to dense (Table 8) and then to seconds-encoded (Table 8a; the decision history is in step 7), and the fill from the main thread to a worker (Table 7).

Pros: the default stays bounded and private; the opt-in is fast at the full 8.2 GB scale and keeps memory in SQLite's page cache. Cons: two matching semantics in one list; a database several times the text (3.61-3.65x as built, Tables 8b and 8c; 3.15-3.38x with dense rowids, Table 8a); a first build of minutes in the background; an experimental API. Unique trait: (d) is the only measured option that is both under the frame budget and memory-bounded at 8.2 GB. (b) and (c) were rejected because they undo D1's memory bound. Validation: Table 6 on Node 22.19.0 and 26.13.1, match counts equal to a substring scan on 5 of 5 queries at both scales; Tables 7 and 8 for the extension and the size experiment. Falsifier, amended after the paged result (the corpora and outcomes are in step 7): on either the ASCII or the multilingual synthetic 8.2 GB corpus, a first-page p99 (20 results, as the overlay fetches them) above 16 ms, or size above 4x (which ships opt-in with the measured size stated); or `node:sqlite` dropping FTS5 or becoming flagged again on a supported Node line; users asking for subsequence matching over old prompts would reopen (c) with a measured stall. Status: the earlier 200-result falsifier tripped twice, for dense rowids (Table 8a) and seconds-encoded rowids (Table 8b), both on latency with size within 4x, where reading each listed prompt's text dominates. Fetched 20 at a time, with the next page prefetched off the keystroke path, the first page's p99 is 9.09 ms on ASCII and 12.83 ms on the multilingual corpus at 3.61-3.65x the text (Table 8c), so D3 holds and the archive ships, opt-in. Reopen trigger: a first-page p99 over 16 ms in a real-text report or after a Node or SQLite upgrade.

**D4. Imported Claude Code prompts are search-only.** Options: (a) do not import; (b) merge them into the shared store, so they appear in Up/Down and count toward the cap; (c) search-only: a read-only source shown in Ctrl+R with a source marker, excluded from Up/Down and outside the cap; (d) snapshot the log into pi's directory, which is a second copy and rejected for the reason in section 4.2. Chosen: (c). Up/Down follows shell history, recalling what was typed into this tool; a Claude Code prompt refers to another tool's context and would surprise a user stepping back through pi prompts, while search is a deliberate act where a marked foreign result is useful. Pros: no new footprint (read in place); bounded cost (555,061 B of text, about 3% of pi's, Table 2); absent file, unchanged output. Cons: one more source to mark in the UI; an undocumented format, handled by skipping unreadable lines; a whole-file synchronous read that is fine at 1.3 MB and untested on a large log. Unique trait: it is the only option that adds the 14 months of log history without changing Up/Down. Validation: Table 2; the 4,015 log prompts and 1,243 pi prompts total 5,258, under the cap, so the cap is not the reason for the choice; 11 tests on synthetic fixtures, each guard (envelope exclusion, dedupe, field type check, failure handling, search-only) failing a named test when removed. Falsifier: users asking for Claude Code prompts in Up/Down, objecting to the default being on, or the log changing shape or being rewritten.

## 8. How to reproduce

Scripts are under `bench/` and print counts and timings only. Corpora, caches, locks and results live under `$BENCH_WORK`, by default `bench/.work` in the repository, which git ignores.

Corpus layout. A corpus is a sessions root: one subdirectory per project, each holding `<timestamp>_<id>.jsonl` session files, which is the layout pi writes and `bench/synth/gen.ts` generates. `run-all.sh` expects synthetic corpora at `$BENCH_WORK/synth-8g/1x` (generated with `--bytes 289177598`, the size of the local corpus) and `$BENCH_WORK/synth-8g/8g` (`--bytes 8290000000`); its "local" scale also reads a real sessions root from `$REAL_SESSIONS`, default `~/.pi/agent/sessions`. The shape file that parametrizes the generator (`bench/synth/profile.json`) holds numbers only and is derived from a real corpus by `bench/baseline/shape.ts`.

Timing discipline. Timed runs take a lock under `$BENCH_WORK` so that two benchmarks never overlap, and record the load average. The optional `idle-cores` helper (a local tool that waits for idle cores and pins a command to them) is used only when it is on the PATH (`bench/probes/run.sh`) or when `BENCH_IDLE_CORES=1` is set (`bench/baseline/run.ts`); without it the commands run directly, and the reader should run them on a quiet machine and discard runs whose recorded load is above 0.8 per core. `bench/baseline/run-all.sh` needs the loader code of each revision extracted with `bench/baseline/extract-core.ts` into `$BENCH_WORK/baseline/rev` first (`b5a4600`, and for the #9 and #10 rows the branch tips of those PRs as they stood before they were squashed; those commits may be unreachable, so use the merged `bc00877` instead). `bench/probes/agg.mjs`, `p3-agg.mjs` and `p6-agg.mjs` turn the JSONL results into tables. The as-built figures of Tables 5, 7, 8 and 11 and of steps 1b, 3 and 4 come from each PR's or issue's own scripts, which are not in this directory.

```sh
node bench/synth/gen.ts --out <dir> --bytes 8290000000 --seed 20261217 --workers 8
node bench/baseline/shape.ts <sessionsRoot> <coreModule> <out.json>
bench/baseline/run-all.sh local        # Table 3; "8g" for the synthetic corpus
node bench/baseline/report.ts <resultsDir> > tables.md
bench/probes/run.sh <label> <outdir> node bench/probes/p1-scan.mjs --dir <corpus> --label L --repeats 10 --modes read,readutf8,bytesearch,bytepre,ext,fullparse
bench/probes/run.sh <label> <outdir> bench/probes/p2-all.sh <label> <clone> <cacheDir> 10 20 5 200 20
bench/probes/run.sh <label> <outdir> node --expose-gc bench/probes/p3-query.mjs --scale 8geq --source real --methods A,A0,B,C --queries 3 --label L --lens <lengths.json>
bench/probes/run.sh <label> <outdir> node bench/probes/p4-sqlite.mjs --cache <cacheDir> --db <db> --label L --scale 8g --queries 20
node bench/probes/p6-bloom.mjs --cache <cacheDir> --label L --scale 1x --queries 100
node bench/probes/p2-cache.mjs --phase build --dir <corpus> --cache <cacheDir> --label L --repeats 0   # builds the cache P4 and P6 read
```

Memory and keystroke probes (#27, #28), each one fresh process per run, printing one JSON line of numbers:

```sh
node --expose-gc bench/heap.ts <ascii|multi|worst|real> <store|plain> [prompts]
node --expose-gc bench/heap-load.ts <sessionsRoot> <cachePath|-> <archivePath|->
node --expose-gc bench/keystroke.ts <sessionsRoot> [passes] [tile]
```

The P2 mutation step runs only on a copy-on-write clone, never on real session files. Raw results are not bundled. Method B of P3 is the character bitmap and method C the in-memory trigram index; P5 has no script.

## 9. Implementation status

The decisions became seven slices, each opened as a draft PR once its shape was stable (the archive's is not yet open), ordered from the simplest change outward so that every slice is measured against the one before. Each slice updates `CHANGELOG.md` and the README where behavior changes and passes `npm run check`. Three differences from the plan: the byte prefilter merged before the fold-case step (they touch different files), the Claude Code import merged before the cache (it turned out not to need it, section 4.2), and the in-order insert came first as planned.

Table 11. Slices.

| Slice | Issue and PR | Status | Measured effect (exploratory; Linux, Node 22.19.0 unless noted; against main before the PR) |
|---|---|---|---|
| Chatter exclusion (step 1) | #11, PR #13 | Done | 1.07% of local prompts removed; load time unchanged |
| Insert in order (step 1b) | #15, PR #21 | Done | Dense 486 MB corpus, 36,000 prompts: full load 4,724 to 1,183 ms, inside `add()` 4,306 to 694 ms; session-shaped 516 MB: 809 to 776 ms. The 8.2 GB check not run |
| Fold case once at ingest (step 4) | #17, PR #23 | Done | 10,000 prompts, 103.5 M characters: median 293.3 to 87.6 ms, slowest 960 to 357 ms; about 2 bytes per character of extra memory for prompts with a capital |
| Byte-level line prefilter (step 3) | #18, PR #22 | Done | 298 MB non-ASCII corpus, Node 24.24: loader 417 to 91 ms (4.6x), loader plus store 443 to 121 ms (3.7x) |
| Claude Code prompts, search-only (D4) | #12, PR #24 | Done | Not timed; 11 tests; 4,015 prompts and 1.3 MB locally |
| Offset-only append cache (step 2, D2) | #19, PR #25; follow-up #26 | Done | 8.2 GB: nothing changed 2.68 s to 603 ms (568-688), one file appended 674 ms, first start 2.38 s; 287 MB: 98 to 55 ms; cache 6.2 MB |
| Opt-in FTS5 archive (step 7, D3) | #20 | In progress; implemented on a branch, no PR. Three measurement rounds: the size experiment (Table 8), dense rowids failing on latency (Table 8a, outcome (c)), and seconds-encoded rowids failing on latency too (Table 8b, outcome (c)) for 200-result searches; fetched 20 at a time, the first page meets the bound (Table 8c): ships, opt-in | Tables 7, 8, 8a, 8b and 8c; first-page p99 9.09 ms ASCII, 12.83 ms multilingual; size 3.61-3.65x; the archive adds no reload stall (step 7) |

Remaining acceptance not yet run: the live pi session of step 0, the 2 s extraction-and-insertion check of step 1b at 8.2 GB, the step 3 bar on a non-ASCII 8.2 GB corpus. The heap measurement for D1 is done (Table 12).

## Sources

1. Node.js, `node:sqlite` documentation (stability and flag history): https://nodejs.org/api/sqlite.html
2. Node.js source, bundled SQLite build flags at v22.19.0 (FTS5 enabled, SQLite 3.50.4) and v22.16.0: https://github.com/nodejs/node/blob/v22.19.0/deps/sqlite/sqlite.gyp
3. git, racy-git (index entry fields and the racy-timestamp rule): https://git-scm.com/docs/racy-git
4. V8 source, string search (single-character search via memchr; SIMD search absent from shipped tags): https://github.com/v8/v8/blob/main/src/strings/string-search.h
5. Node.js source, `Buffer.indexOf` implementation: https://github.com/nodejs/node/blob/main/src/node_buffer.cc
6. Russ Cox, Regular Expression Matching with a Trigram Index: https://swtch.com/~rsc/regexp/regexp4.html
7. zoekt design (positional trigrams, index about 3x corpus): https://github.com/sourcegraph/zoekt/blob/main/doc/design.md
8. SQLite, FTS5 trigram tokenizer: https://www.sqlite.org/fts5.html#the_trigram_tokenizer
9. npm registry metadata for every package in Table 9, read 2026-12-17: https://www.npmjs.com/
10. Bloom filter (space bound and false-positive rate): https://en.wikipedia.org/wiki/Bloom_filter
11. Graf and Lemire, Binary Fuse Filters: https://arxiv.org/abs/2201.01174
12. Langdale and Lemire, Parsing Gigabytes of JSON per Second: https://arxiv.org/abs/1902.08318
13. V8, WebAssembly SIMD: https://v8.dev/features/simd
14. fzf matcher and cache: https://github.com/junegunn/fzf
15. uFuzzy: https://github.com/leeoniya/uFuzzy
16. pelegate, sender envelope: https://github.com/jszaday/pi-pelegate
17. pi coding agent, session format: https://github.com/earendil-works/pi

Unnumbered timings and counts come from the `bench/` scripts (section 8) or, for as-built figures, from the PR and issue named beside them (#13, #21-#25, #20).
