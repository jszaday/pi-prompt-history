# Design: an incremental search index for prompt history

pi-prompt-history rebuilds its history by reading every pi session file on first use. Measurements show that this raw JSONL read and parse is the cost of loading at every scale, and that per-keystroke matching becomes a second cost only when the whole 8.2 GB target is searched rather than the newest 10,000 prompts the extension keeps today. The recommendation is an experimental ladder in which each step changes one variable and is useful alone: keep the lazy, asynchronous loading of PRs #9 and #10; drop inter-agent messages at ingest by their envelope tag; add a per-file append cache keyed like a git index entry, so a warm start stats every file and reads only appended tails; prefilter lines at the byte level; and fold case once at ingest. Against one baseline, the extension's current synchronous loader, the cache's warm start is 17.6 ms against 471 ms locally and 0.42 s against 19.4 s on a synthetic 8.2 GB corpus (the latter noisy). Four decisions follow from the measurements and are recorded in section 7.1: keep the 10,000-prompt cap for the resident history that Up/Down and default search use; cache only file keys and byte offsets, never prompt text; reach prompts beyond the cap only through an opt-in SQLite FTS5 trigram archive, which is the one place prompt text may be copied to disk and only with the user's consent; and make imported Claude Code prompts search-only. Section 9 orders the implementation into draft-PR slices. Bloom-filter hierarchies [10, 11], WebAssembly or native SIMD kernels and third-party search libraries were evaluated and are not recommended at this scale (section 7). Three parts of the initial direction failed measurement: a per-prompt character bitmap and reuse of the previous result set gave no gain, an in-memory scan alone cannot meet the frame budget for the uncapped corpus, and the byte prefilter gains only 1.12x at 8.2 GB.

Terms. A **prompt** is the text of one `role: "user"` message in a session file. **Ingest** is everything between a file on disk and a prompt in memory. **Chatter** is a user-role message written by another agent; on this machine it comes from **pelegate**, an extension that runs delegated child agents and carries messages between them. A **warm start** reuses saved state; a **cold start** has none. **Synthetic 8.2 GB** is a generated corpus of 19,793 files drawn from the local corpus's measured shape, with random words for text. **P1-P6** are the probe scripts in `bench/probes`: P1 scan cost, P2 per-file cache, P3 query speed, P4 SQLite FTS5, P5 WASM SIMD, P6 Bloom filters. **IQR** is the interquartile range. Memory figures are in MiB (2^20 bytes) as the probes report them, unless given as GB. Unless a cell names another platform, timings are from a 10-core Apple M1 Max laptop (macOS, arm64) with a warm page cache; probes ran on Node v26.13.1. The Node 22.19.0 run of P4 used an idle Linux x86_64 machine with 32 cores (load 0.4-1.0) and kept its database on tmpfs. Every measured 8.2 GB cell uses the synthetic corpus; "local" cells use the 289 MB real corpus, counts and timings only. Cells with n below 3 are marked thin. No run was pinned to cores (the pinning tool cannot pin on macOS); each took a shared lock and recorded the load average, and figures from runs above 0.8 load per core are marked noisy. Placeholders name a pending measurement, its expected value and basis; later commits fill them.

## 1. Uncertainty ledger

Ranked by design impact.

| Unknown | Why it matters | Status | Evidence or scheduled experiment |
|---|---|---|---|
| Keep or remove the 10,000-prompt cap | Decides whether an in-memory uncapped path (step 6) is needed | Decided (section 7.1, D1) | Kept for the resident store; prompts beyond it are reachable only through the opt-in archive (D3) |
| Keystroke cost at 10,000 prompts (capped) | Whether the capped store meets a 16 ms frame | Scheduled | Not measured. `TBD: P3 at 10,000 prompts, expected median about 8 ms and slowest queries about 100 ms, scaling the 35,675-prompt figures by 0.28 since cost tracks total characters` |
| Keystroke cost at 35,675 prompts (uncapped) | Whether the full history needs a query structure | Measured | Folded-text scan: median 29 ms, p99 315 ms (n=72, real-tiled text, clean); rare-letter queries median 106 ms, max 399 ms. Bitmap and reuse do not help |
| Memory (uncapped) | An in-heap store may be too large | Scheduled | Synthetic ASCII: 437 MiB heap uncapped, 129 MiB capped. Real text costs about 3.5 bytes per character (V8 stores non-ASCII strings as two-byte). `TBD: uncapped heap on non-ASCII text at 8.2 GB, expected about 1.7 GB (3.5 bytes times 473.5 M characters)` |
| Cold start at 8.2 GB | Paid on first run and after cache loss | Scheduled | Warm page cache: current loader 19.4 s (19.2-30.5, n=3). `TBD: loader with the page cache dropped, expected 21-28 s, adding 2-8 s of NVMe read time` |
| Shape of a real 8.2 GB corpus | All 8.2 GB figures extrapolate one user's 289 MB | Scheduled | `TBD: counts-only shape of a real 8.2 GB corpus, expected 30-40 k prompts and 0.4-0.6 G characters if the local ratio holds` |
| FTS5 on Node 22.19 | Step 7 depends on it | Retired by measurement | 22.19.0 bundles SQLite 3.50.4 with FTS5; 22.16.0 is the first tag with it [1, 2]; still experimental [1]. Expected: works with an experimental warning. Measured (P4; Linux x86_64, Node 22.19.0, SQLite 3.50.4; synthetic 289 MB and 8.2 GB corpora): `node:sqlite` loads with no flag and prints the ExperimentalWarning, an FTS5 trigram table builds, and match counts equal a substring scan on 5 of 5 queries at each scale (Table 5) |
| Chatter-marker reliability | A wrong marker drops typed prompts or leaks chatter | Retired locally | Three independent markers select the same 14 prompts in 8 files; the contract is unversioned and fails open |
| Four prompts in an `agent-message` tag | Possibly chatter from an unknown tool | Accepted | 4 of 1,314 prompts (0.3%); not pelegate's. Not filtered until the source is known |
| Whether hierarchical filters prune | Bloom-filter hierarchies were an early candidate | Retired | Per-file trigram Bloom filters prune 0% of files at query length 2 and a median 44% at length 3 (P6, n=100) |
| Whether SIMD beyond the runtime pays | Needs a build step or binary | Retired | The character-mask scan is 0.2 ms of about 30 ms per keystroke; the byte marker search dominates only the one-time cold scan |
| Why the loader is 3x the scan at 8.2 GB | Locally they match (471 and 473 ms) | Suspected | Phase split on the synthetic 8.2 GB corpus (macOS, n=3, total 21.4 s, range 18.3-24.2): 6.5 s in extraction and store insertion, against 38 ms locally (n=10); the other phases are read 6.2 s, split and prefilter 8.0 s. The store re-sorts its whole array on every insert, which grows superlinearly with 35,675 inserts. The cause is not isolated |
| Matcher fidelity | Probes re-implemented pi's `fuzzyFilter` | Accepted | Gates passed; re-time in the extension at step 4 |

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
| Recommended: pi plus Claude Code log | 290,500,511 | 685 | 5,258 prompts, 18,692,336 B |

Chatter is 1.07% of local pi prompts; a delegation-heavy host will have more. Scaled to 8.2 GB by bytes (factor 28.4, assuming the local ratios hold), pi yields about 35,200 unique prompts, close to the synthetic corpus's 34,066.

## 3. Recommended architecture as an experimental ladder

Each step changes one variable, is measured against the step before, and is worth shipping alone. All speedups are against one baseline, the current synchronous loader (`b5a4600`, Table 3).

Table 3. Load time of the current loaders (median, range, n).

| Revision | Local | Synthetic 8.2 GB |
|---|---|---|
| `b5a4600`, synchronous (baseline) | 471 ms (467-486, n=10) | 19.4 s (19.2-30.5, n=3) |
| `848e078` (#9), lazy | 482 ms (473-486, n=10) | 26.8 s (19.9-33.7, n=2, thin: 2 runs excluded for load); expected 19-20 s, so the lower end only |
| `f799c67` (#10), asynchronous | total 531 ms (523-566), first result 57 ms, longest stall 9 ms (n=10) | total 23.8 s (23.1-24.5), first result 165 ms (160-170), longest stall 17.0 ms (15.7-18.3); n=2, thin (4 runs excluded for load). Expected about 1.1x the baseline and a first result under 0.35 s: measured 1.2x and 0.17 s |

### Step 0: keep the loading shell of #9 and #10 (landed)

The lazy, asynchronous loader is the frame later steps plug into. It landed as #10 (which absorbed #9) with the review fixes of #16. Acceptance still owed: a live pi session. Falsifier: longest stall above 50 ms, or total above 1.5x the baseline, at 8.2 GB.

### Step 1: exclude chatter at ingest (#11, landed in #13)

Variable: the admitted prompt set. Expected: 14 prompts (1.07%) leave the local history; load time unchanged. Falsifier: a typed prompt starting with the tag, or missed chatter above 1% of prompts. Section 4.1 has the rule and contract.

### Step 2: a per-file append cache (decided: offsets only, D2)

Each session file's extracted prompts are saved under a key modelled on a git index entry [3]: path, inode, size, modification time, the offset past the last complete line, and a hash of the first 4 KiB. A warm start lists directories and stats every file: an unchanged key reuses cached prompts; a larger size with the same inode and head hash reads only bytes after the saved offset; a smaller size, new inode or changed head re-reads the file; a missing file drops its prompts. The head hash is read only when the stat changed (reading it for every file costs 0.7 s at 8.2 GB), and an entry modified within the clock granularity of the cache write is treated as changed, per git's racy-timestamp rule [3]. Variable: where prompts come from on a warm start.

Table 4. Warm start with the per-file cache (P2; median, range, n; speedup against the baseline).

| Case | Local | Synthetic 8.2 GB (noisy, load 10-26) |
|---|---|---|
| Baseline loader | 471 ms | 19.4 s |
| Warm, nothing changed | 17.6 ms (14.9-18.9, n=10), 27x | 416 ms (381-607, n=3), 47x |
| Warm, 20-25 files appended, 5 new | 19.1 ms (17.6-22.3, n=10), 25x | 516 ms (370-615, n=3), 38x |
| Cache size | 18.5 MB | 479 MB |

At 8.2 GB, listing directories (about 150 ms) and statting files (about 100 ms) dominate; going lower needs a change journal, a follow-up. Acceptance: nothing-changed warm start under 50 ms locally and 1 s at 8.2 GB. Falsifier: above 1 s at 8.2 GB on an idle machine.

Decision D2 (section 7.1): the cache holds keys, byte offsets and timestamps only, no prompt text, and a warm start re-reads the cached prompt lines in place. The full-text variant measured in Table 4 is the bound the offset-only cache is judged against, not a shipped option. A full-text cache would write prompt text to disk, contradicting the README's promise that nothing is written and that deleting a session removes its prompts, and it is the same second copy section 4.2 argues against for Claude Code. Location and lifecycle: one file beside pi's sessions directory (for example `~/.pi/agent/prompt-history.cache`), named in the README, written by atomic rename so two pi sessions cannot interleave writes, and cleared by deleting it. A session file deleted on disk drops its entries at the next load, and because the file holds no text, no prompt outlives its session file. The implementing PR changes the README's "nothing is written" sentence to say that a file of positions, holding no prompt text, is written. With the cap kept (D1), a warm start reads prompt lines newest-first only until it has 10,000 unique prompts, so the estimate below is an upper bound. Expected cost of the offset-only warm start: `TBD: warm start reading cached offsets at 8.2 GB, expected 0.6-1.5 s, the stat sweep plus about 0.5 GB of scattered reads`.

### Step 3: a byte-level line prefilter

A separate step, not folded into step 2, so the cache and the prefilter are measured apart. Ingest searches the raw `Buffer` for the user-message marker with `Buffer.indexOf` and parses only matching lines, instead of decoding and splitting the whole file. Variable: how a buffer becomes candidate lines. P1 measured 224 ms against 473 ms for the current string scan on local real text (2.1x; n=10, IQR 5 and 17 ms), but 5.9 s against 6.6 s on synthetic 8.2 GB (1.12x; n=3), because ASCII decodes cheaply. After the cache it speeds only cold starts and appended tails. `Buffer.indexOf` reaches SIMD only via libc `memchr`; V8 and Node have no SIMD substring search of their own in shipped versions [4, 5]. Falsifier: under 1.3x on a non-ASCII 8.2 GB corpus, which drops the step.

### Step 4: fold case once at ingest

The current matcher lowercases every prompt on every keystroke, which dominates on two-byte text. Storing folded text beside the original cuts the P3 median from 19.9 to 1.08 ms locally (n=288 keystrokes) and from 558 to 29 ms at 35,675 prompts (n=72). Variable: the text the matcher reads. Two other proposals were measured and dropped: a 64-bit character bitmap per prompt rejects almost nothing, because a 14 k-character average prompt holds nearly every letter (the mask scan is 0.2 ms of about 30 ms per keystroke); and reusing the previous result set saves nothing, because a short subsequence query matches 70-95% of prompts. Content deduplication already exists in the store, and duplicates are 4% of local prompts. Falsifier: folded matching less than 2x faster than the current matcher at median on real text at 10,000 or more prompts.

### Step 5: keep or remove the 10,000-prompt cap (decided: keep, D1)

Variable: how many prompts are resident and searched (today the newest 10,000). With the cap, the claims that hold are a 129 MiB heap on synthetic text (about 0.46 GB expected on real text at 3.5 bytes per character) and the keystroke placeholder in section 1 (median about 8 ms expected), and step 6 is not needed. The 35,675-prompt keystroke figures and the 1.7 GB memory estimate describe the uncapped store that D1 rejects; prompts beyond the cap are reached only through the opt-in archive of step 7. Loading is unaffected either way. Decision D1 (section 7.1): keep the cap. Falsifier for keeping it: users reporting misses for prompts older than the newest 10,000, or the capped slowest query above the threshold in `TBD: slowest capped query and its run-to-run spread, expected about 100 ms; threshold the larger of a multiple of that spread and the smallest significant delay`.

### Step 6: an uncapped in-memory query path (not planned, D3)

At 35,675 prompts the folded scan still has median 29 ms and p99 315 ms; at 131,400 prompts (1.84 G characters, synthetic, P3 at 100x, n=120 keystrokes, load 5.3) it has median 112 ms and p99 915 ms, about 4x for 3.7x the prompts, so cost follows total characters. The slow queries are not those with large result sets but those with rare letters: they match about half the prompts yet must scan deep into each long prompt (median 106 ms, max 399 ms). A query that matches nothing costs at least as much, since every prompt is scanned to its end. So no early exit bounds the worst case; what can be bounded is how long the main thread blocks. Options considered: (a) match on the main thread in slices that yield to input, listing newest-first matches as they are found; (b) match on a `worker_threads` worker and stream results, at the cost of a second copy of the prompts; (c) an index proposing candidates for the matcher to verify, sound only for substring-like queries because a subsequence query has no required trigrams. Decision D3 (section 7.1) plans none of these: all three need every prompt resident (an estimated 1.7 GB on real text), which the cap exists to avoid. Kept for reference, expected for (a): `TBD: longest input stall and time to complete results at 35,675 prompts, expected a stall under 16 ms by construction and completion p99 of 300-400 ms, the full-scan cost of rare-letter queries`. Falsifier: a stall above 16 ms, or completion p99 above 1 s.

### Step 7: an on-disk trigram archive (opt-in, D3)

A **trigram** is three consecutive characters; a trigram index maps each to the prompts containing it, so a substring query reads only prompts holding all its trigrams [6, 7]. The candidate is SQLite's **FTS5** full-text module with its trigram tokenizer, via Node's built-in `node:sqlite`, with a scan for queries under 3 characters [8]. Memory is bounded by SQLite's page cache, not the JS heap. Caveats: an in-memory trigram index had p99 459-502 ms at 35,675 prompts, because common-trigram queries still verify most prompts, and trigrams answer substring, not subsequence, queries. Table 5 gives the P4 results on the synthetic 8.2 GB corpus (35,675 prompts, 473.5 M characters), each beside its prior expectation. Queries are the newest 50 matches (top-50) and a full match count; n=20 per query length at 8.2 GB, one build per platform, no flags.

Table 5. P4: SQLite FTS5 trigram at 8.2 GB (median, p99 where given).

| Measure | macOS arm64, Node 26.13.1, SQLite 3.54.1 | Linux x86_64, Node 22.19.0, SQLite 3.50.4, tmpfs | Expected |
|---|---|---|---|
| Build: insert, then optimize | 51.5 s + 7.3 s (n=1, load 5.8) | 30.8 s + 2.3 s (n=1, load 1.0) | minutes |
| Database size | 1.6 GB, 3.4x the text | 1.6 GB (1,595,887,616 bytes), 3.4x | 2-4x |
| Query of 3 or more characters, top-50 | 0.03-0.15 ms, p99 at most 0.20 | 0.02-0.08 ms, p99 at most 2.5 | 5-50 ms |
| Query of 3 or more characters, full count | 0.44 ms at 3 characters, 2.0-4.3 ms at 4-8; p99 at most 9.8 | 0.29 ms at 3, 1.2-2.3 ms at 4-8; p99 at most 5.5 | 5-50 ms |
| Query of 1-2 characters (LIKE, top-50) | 0.16-0.22 ms, p99 at most 0.57 | 0.07-0.09 ms; p99 147 ms at 1 character and 12 ms at 2 (one slow query each in 20) | not predicted |
| Resident memory | 1,069 MB after build, 1,540 MB after queries; the harness holds the prompts, so SQLite's share is about 480 MB | 1,209 MB after build, 1,127 MB after queries against 1,202 MB before the build; no growth measured | flat |
| Match counts equal a substring scan | 5 of 5 | 5 of 5 | all |

Limits: one build per platform; the 1-2 character rows stop after 50 hits, so they are not full scans; the only full scan under 3 characters was measured on the 289 MB real corpus (macOS, n=30): median 14.1 ms, about 0.4 s at 8.2 GB by linear extrapolation, not measured. Linux used tmpfs, so its build times exclude disk writes. The synthetic text is ASCII, so the real-text figure is not measured at 8.2 GB; at 289 MB real text the database was 3.5x the text and top-50 queries took 0.03-0.11 ms.

Decision D3 (section 7.1): with the cap kept, FTS5 is the only path to prompts older than the newest 10,000, and it is off by default. The measured p99 is under 10 ms against a 5-50 ms expectation and a 315 ms folded scan, for queries of 3 or more characters, with substring rather than subsequence matching for archive results. Falsifier: p99 above 16 ms on a real, non-ASCII 8.2 GB corpus, or a database over 4x the text. The database is an on-disk copy of prompt text outside pi's session files, which is why it is opt-in (D2 and D3 reconcile this); an in-memory database would put the 1.6 GB back in process memory.

## 4. Ingest filters

### 4.1 Chatter exclusion (#11)

The extraction function drops a user-role prompt whose trimmed text starts with `<pelegate from="`, before text reaches the store, cache or index. It imports nothing from pelegate; without pelegate the tag never occurs and output is unchanged. Contract relied on: pelegate wraps every user-role message it injects in one envelope from a single formatter, which escapes the tag inside bodies, and a pelegate test pins the format [16]. pi records no input source in the session file [17], so the envelope is the only in-file marker; run records, custom entry types and session headers were rejected. Failure mode: if the tag changes, chatter reappears in search and nothing breaks. A typed prompt starting with the literal tag would be dropped, which is accepted as negligible. An optional pelegate issue, framed as its own need: other tools must tell injected user messages from typed ones, so declare the envelope tag a stable contract, add a version attribute, and keep a test that fails when its shape changes.

### 4.2 Claude Code import (#12)

A second source adapter reads `~/.claude/history.jsonl` in place, taking the typed text, timestamp and project; without Claude Code the file is absent and nothing is added. No contract is documented, so it skips unreadable lines and never throws. The log holds typed prompts only, covers 14 months against about 6 weeks of transcripts, and is 1.3 MB against 1.77 GB of mostly subagent transcripts. It is read through, not copied, because a copy goes stale and is a second file the user must know to clear. The adapter reuses step 2's key and offset and re-reads the file if it shrinks or its head changes. Pasted content is not searchable. Imported prompts are search-only (D4): they appear in Ctrl+R with a source marker, never in Up/Down, and do not count toward the cap. If Claude Code expires the log, old prompts leave search; the remedy is an explicit snapshot command, never a silent copy.

## 5. Relation to PRs #9 and #10

Both have landed: #10 absorbed #9 and merged with the review fixes of #16, and the chatter filter merged as #13. They change when loading happens, while steps 2-4 change what the loader does; the asynchronous overlay is needed anyway because an 8.2 GB cold start takes seconds; and #10's 13% longer load removes a 471 ms freeze. #8 was closed with #10; its remainder, the cache, is the offset-only cache slice in section 9. One caution, now measured on the synthetic 8.2 GB corpus (macOS): #10 peaks at 838 MB resident (794-881, n=2, thin) against 578 MB (574-581, n=3) for the baseline, about 1.45x, so the extra residency is not a load artifact of the earlier runs.

## 6. Not-invented-here evaluation

Each candidate is judged against the repository's policy of no runtime dependencies and no build step on Node 22.19 or later; "Yes" in the last column means adopting it needs that policy changed or an experimental API accepted; "Accepted" marks the one case this document accepts. Versions, licences and sizes are from the npm registry on 2026-12-17 [9].

Table 6. Dependency and build candidates.

| Candidate | Verdict | Size | Maintenance | Portability | Build step | Licence | Benefit | Policy change |
|---|---|---|---|---|---|---|---|---|
| `node:sqlite` FTS5 trigram | Adopt, opt-in only (D3) | Built in | Node core, experimental | FTS5 from 22.16 | None | MIT, public domain | Table 5: p99 under 10 ms at 8.2 GB for 3 or more characters, 1.6 GB database (expected 5-50 ms) | Accepted: experimental API, opt-in only |
| MiniSearch 7.2.0, FlexSearch 0.8.212, Orama 3.1.18 | Reject | 0.8, 2.3, 2.2 MB | Active | Pure JS | None | MIT, Apache-2.0 | Word search, not subsequence; index in the heap | Yes |
| uFuzzy 1.0.19 [15] | Reject | 134 KB | Last release 2025-08 | Pure JS | None | MIT | Does not remove folding or scan cost | Yes |
| fzf-style matcher [14] | Build: a matcher with pi's `fuzzyFilter` scoring on pre-folded text | Peer dependency | Ours and pi | Any | None | n/a | 19x median from folding | No |
| `bloom-filters`, `bloomfilter`, `binary-fuse-filter` | Reject; build in 20-40 lines if needed | 581, 26, 32 KB | Mixed | Pure JS | None | MIT, BSD-3, Apache-2.0 | P6: 0% pruning at length 2, 44% at 3 | Yes, if adopted |
| `simdjson` 0.9.2 bindings [12] | Reject | 39 MB | Last release 2022-05 | Native | Compile or prebuilds | Apache-2.0 | Parse is not dominant after prefiltering | Yes |
| WASM SIMD kernel [13] | Reject | 1-40 KB | Ours | Node 22+ | Toolchain or checked-in binary | n/a | Mask scan under 1% of keystroke time | Yes |
| Native addon (N-API) | Reject | Per platform | Ours | Six or more builds | Yes | n/a | Nothing a built-in lacks | Yes |
| `Buffer.indexOf` prefilter | Adopt, step 3 | Built in | Node core | Any | None | MIT | 2.1x real, 1.12x at 8.2 GB | No |
| tantivy bindings | Reject | Native or WASM | Active | Per platform | Yes | MIT | Fuzzy terms, needs binaries | Yes |

NIH decision. The package ships with no runtime dependency beyond its pi peer dependencies and no build step, so each candidate had to beat building on what Node and pi already provide. Only built-ins are adopted: `Buffer.indexOf` for the prefilter, a small matcher that keeps the scoring of pi's `fuzzyFilter` but reads pre-folded text (pi-tui's `fuzzyMatch` lowercases both strings on every call, so folding at ingest saves nothing unless the matcher skips that step; a parity test against pi-tui keeps the rankings equal), and `node:sqlite` only behind D3's opt-in, feature-detected so that a Node without it keeps capped search. Every npm candidate is rejected on measured grounds, not by policy alone: the search libraries index words, not subsequences, and keep their index in the heap; uFuzzy does not remove the folding or scan cost that dominates; the Bloom-filter packages prune too little (P6) to pay for any code, borrowed or ours; `simdjson`, WASM and native addons speed up parts (parsing, the character-mask scan) that P1 and P5 show are not dominant, at the price of a build step or binaries per platform. Building our own is limited to code with no mature equivalent that fits: the append cache key, which follows git's index-entry precedent [3] rather than a library. Falsifier: a candidate shown to beat the built-in path by 2x or more on a step's own metric, with no build step, reopens its row.

## 7. Decisions and falsifiers

Thresholds use a 16 ms frame at 60 Hz, the smallest delay a typist perceives as lag. Workloads are the local and synthetic 8.2 GB corpora on a 10-core Apple M1 Max laptop; speedups are against the baseline loader.

Table 7. Decisions.

| Decision | Reason | Falsifier |
|---|---|---|
| Cache before indexing | P1, P2: load cost is ingest; warm start 27x faster locally, 47x at 8.2 GB (noisy) | Nothing-changed warm start above 1 s at 8.2 GB on an idle machine |
| D2: cache offsets only, no prompt text | Keeps prompt text out of new files; Table 4 bounds the cost | Offset-only nothing-changed warm start above 1 s at 8.2 GB on an idle machine |
| Land #9 and #10 as the shell | Separates when loading happens from what it does | #10 stall above 50 ms or total above 1.5x the baseline at 8.2 GB |
| Envelope-tag chatter filter | The only in-file marker; fails open | A typed prompt starting with the tag, or missed chatter above 1% |
| Fold case; no bitmap or result reuse | P3: folding 19x; bitmap and reuse within noise | Folding under 2x, or bitmap or reuse cutting the folded median by 25% or more on a corpus of short prompts |
| D1: keep the 10,000-prompt cap | Bounds memory and keystroke work | Capped heap on real text above 0.75 GB, or capped slowest query above the step 5 threshold |
| D3: no uncapped in-memory path; opt-in FTS5 archive for queries of 3 or more characters | Built in; Table 5: p99 under 10 ms against 5-50 ms expected, a database 3.4x the text | p99 above 16 ms on a real 8.2 GB corpus (not yet measured), or a database over 4x the text |
| No Bloom or hierarchical filters | P6: median 44% pruning at length 3 (real), 55% at 8.2 GB | Median above 75% for length 3-4 hit queries on a real 8.2 GB corpus |
| No SIMD beyond the runtime | P5: mask scan under 1%; marker search one-time after the cache | Cold ingest recurring, with the marker search above 50% of it |
| Claude Code via its history log, read in place | Typed only, small, longest retention | The log found rewritten or expired |
| D4: Claude Code prompts search-only | Up/Down recalls what was typed into pi | Users asking for them in Up/Down |

### 7.1 Decision records

Each record lists the options weighed, proven and less conventional, the choice and why it beats the others, its pros, cons and unique traits, the measurements that support it, and the result that would reopen it. Figures are medians with p99 as labelled, macOS and synthetic unless stated. **D1** to **D4** are the record labels used elsewhere in this document.

**D1. Keep the 10,000-prompt cap for the resident history.** Options: (a) keep the count cap, which is what Up/Down and search use today; (b) remove it and hold every prompt; (c) a byte budget instead of a count, an unconventional bound that tracks memory directly because prompt length varies from a median 1.4 k to a p90 of 56 k characters; (d) a cap for Up/Down only, with uncapped in-memory search. Chosen: (a). It follows shell precedent (`HISTSIZE` in bash and zsh bounds history by entries), keeps the behavior users already have, and is the only option whose memory and keystroke costs stay bounded without new machinery: 129 MiB of heap on synthetic text, about 0.46 GB expected on real text. Removing the cap, (b) or (d), puts an estimated 1.7 GB of prompt text in the heap and moves the folded scan to median 29 ms and p99 315 ms at 35,675 prompts, so the typical keystroke, not only the tail, misses the 16 ms frame; it would need step 6, whose stall and completion are unmeasured. The capped store's slowest queries are expected near 100 ms and also miss a frame, but that tail is today's behavior and D1 does not change it. The byte budget (c) bounds memory better but makes "how far back" unpredictable and changes a visible behavior for no measured gain. Cons: on the synthetic 8.2 GB corpus about 70% of the 34,066 unique prompts fall outside the cap; D3 is the answer for them. Unique trait: it is the only option that keeps today's behavior, so it ships with no migration. Validation: Table 1, the P3 figures in step 6 and the memory row of section 1; the capped keystroke cost and heap on real text are still placeholders, filled by the fold-case slice. Falsifier: a capped heap above 0.75 GB on real non-ASCII text, which moves the bound to a byte budget; 0.75 GB is about 1.6x the 0.46 GB estimate, the point at which the estimate's 3.5 bytes per character would be clearly wrong, and it is provisional until the slice measures the heap. A second falsifier is the capped slowest query above the step 5 threshold, which stays TBD until its run-to-run spread is measured, since a threshold set before the spread is known would be guesswork; until then, a user report of search lag reopens it.

**D2. Cache offsets, never prompt text.** Options: (a) no cache, re-reading everything on first use (19.4 s at 8.2 GB, 471 ms locally); (b) a full-text per-file cache (Table 4: 0.42 s warm at 8.2 GB, 17.6 ms locally, 479 MB of prompt text on disk); (c) an offset-only cache holding the step 2 key, the byte offset, length and timestamp of each prompt line, and no text; (d) a full-text cache encrypted with a key in the OS keychain, unconventional, which adds a per-platform dependency and still leaves a copy whose deletion the user cannot see; (e) a shared in-memory daemon, which pi does not provide. Chosen: (c). It removes the whole-corpus read that dominates load (P1: read and split are most of the 8.2 GB phase split in section 1) while keeping the README's two privacy guarantees: no prompt text is written outside pi's own session files, and deleting a session removes its prompts. Pros: the footprint is metadata only (paths, sizes, offsets, times); a lost or corrupt cache costs one cold start, not data. Cons: a warm start still reads the cached lines, so it is slower than (b); the file reveals when and in which sessions prompts were typed, though not what. Unique trait: it is correct by construction against session deletion, because nothing it holds can answer a query without the session file. Validation: Table 4 bounds it from below: of the 416 ms full-text warm start at 8.2 GB, the directory listing (about 150 ms) and stat sweep (about 100 ms) are common to (b) and (c), and the rest is reading the cache and reusing its prompts, which (c) replaces with re-reading the cached lines (the step 2 placeholder). Falsifier: an offset-only nothing-changed warm start above 1 s at 8.2 GB on an idle machine, the step 2 acceptance limit, which reopens (b) as an opt-in.

**D3. No uncapped in-memory path; an opt-in FTS5 archive reaches older prompts.** Options: (a) none, so search covers only the capped store; (b) sliced main-thread matching over every prompt, or (c) the same on a worker, both keeping subsequence matching but holding all prompt text resident (about 1.7 GB estimated on real text) with a folded-scan completion p99 of 315 ms at 35,675 prompts and 915 ms at 131,400; (d) SQLite FTS5 with the trigram tokenizer through the built-in `node:sqlite` (Table 5: top-50 p99 at most 2.5 ms and full-count p99 at most 9.8 ms for 3 or more characters, a 1.6 GB database at 3.4x the text, a one-time 33-59 s build, substring matching only, an experimental API); (e) an unconventional on-demand scan that re-reads older prompt lines through the D2 offsets per query, holding nothing, which costs a scattered read of up to 0.5 GB per keystroke and cannot be interactive. Chosen: (a) by default, with (d) behind one opt-in setting that is off by default. Reconciliation with D2: the default writes no prompt text, and turning the setting on is the user's explicit consent to one named file holding a copy; when it is on, the database is the only on-disk copy, serving as the text store for prompts beyond the cap, and turning it off deletes the file. The archive is maintained by the same stat sweep as the D2 cache: appended tails are added, and the prompts of a session file deleted on disk are removed at the next load, so deletion reaches the archive at the next load rather than instantly, which the README states. Archive results whose text is already in the capped store are dropped by the store's dedupe key, so a prompt is listed once. Archive results are listed after the capped store's fuzzy results and marked as substring matches; queries of 1-2 characters search the capped store only. If `node:sqlite` is missing or fails, the setting reports that and search stays capped. Pros: the default stays bounded and private; the opt-in is fast at the full 8.2 GB scale and keeps memory in SQLite's page cache. Cons: two matching semantics in one list; a 1.6 GB file for opted-in users; an experimental API. Unique trait: (d) is the only measured option that is both under the frame budget and memory-bounded at 8.2 GB. (b) and (c) were rejected because they undo D1's memory bound. Validation: Table 5 on Node 22.19.0 and 26.13.1, match counts equal to a substring scan on 5 of 5 queries at both scales. Falsifier: archive p99 above 16 ms on a real non-ASCII corpus, a database over 4x the text, or `node:sqlite` dropping FTS5 or becoming flagged again on a supported Node line; users asking for subsequence matching over old prompts would reopen (c) with a measured stall.

**D4. Imported Claude Code prompts are search-only.** Options: (a) do not import; (b) merge them into the shared store, so they appear in Up/Down and count toward the cap; (c) search-only: a read-only source shown in Ctrl+R with a source marker, excluded from Up/Down and outside the cap; (d) snapshot the log into pi's directory, which is a second copy and rejected for the reason in section 4.2. Chosen: (c). Up/Down follows shell history, recalling what was typed into this tool; a Claude Code prompt refers to another tool's context and would surprise a user stepping back through pi prompts, while search is a deliberate act where a marked foreign result is useful. Pros: no new footprint (read in place); bounded cost (555,061 B of text, about 3% of pi's, Table 2); absent file, unchanged output. Cons: one more source to mark in the UI; an undocumented format, handled by skipping unreadable lines. Unique trait: it is the only option that adds the 14 months of log history without changing Up/Down. Validation: Table 2; the 4,015 log prompts and 1,243 pi prompts total 5,258, under the cap, so the cap is not the reason for the choice. Falsifier: users asking for Claude Code prompts in Up/Down, or the log changing shape or being rewritten (the section 7 table row).

## 8. How to reproduce

Scripts are under `bench/` and print counts and timings only. Corpora, caches, locks and results live under `$BENCH_WORK`, by default `bench/.work` in the repository, which git ignores. Timed runs take a shared lock and refuse to start above a load of 0.8 per core.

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
node bench/probes/p2-cache.mjs --phase build --dir <corpus> --cache <cacheDir> --label L --repeats 0   # builds the cache P4 reads
```

The P2 mutation step runs only on a copy-on-write clone, never on real session files. Raw results are not bundled; reruns of these commands fill the placeholders.

## 9. Implementation plan

The decisions become six slices, each one draft PR, ordered from the simplest change outward so that every slice is measured against the one before. Each slice owns the files listed, updates `CHANGELOG.md` and the README where behavior changes, and passes `npm run check` as part of its done check. Slices 1 and 5 reuse the existing issues #15 and #12; the other four issues were filed for this plan.

1. **Insert without re-sorting the store** (#15). Owns `extensions/history-store.ts` and `test/history-store.test.ts`. Done: `npm run check`, order and dedupe tests unchanged, and the loader's extraction and insertion phase on the synthetic 8.2 GB corpus under 2 s (n=3), against 6.5 s measured and about 1.1 s if it scaled linearly from the local 38 ms. Risk: low; the newest-wins dedupe order is the invariant to keep.
2. **Fold case once at ingest** (step 4; #17). Owns a new `extensions/fold-match.ts` (a matcher with pi-tui's `fuzzyFilter` scoring that reads pre-folded text, since pi-tui lowercases on every call), the folded field in `extensions/history-store.ts`, the matcher call in `extensions/prompt-history.ts` and their tests. Done: `npm run check`; a parity test that rankings equal pi-tui's `fuzzyFilter` on mixed-case and non-ASCII fixtures; P3 re-run in the extension at 10,000 prompts with a median at least 2x faster, which also fills the capped keystroke and heap placeholders that D1 depends on. Risk: low to medium; a scoring drift from pi-tui changes result order, which the parity test pins. After slice 1, which also changes `extensions/history-store.ts`.
3. **Byte-level line prefilter** (step 3; #18). Owns `extensions/session-prompts.ts`, `extensions/session-loader.ts` and their tests. Done: `npm run check`; fixtures with the marker under varied JSON spacing, or escaped inside a prompt, give the same prompts as the full parse; P1 at least 1.3x on non-ASCII text. Risk: medium; a marker variant the prefilter misses silently drops prompts. Independent of slices 1 and 2.
4. **Offset-only append cache** (step 2, D2; #19). Owns a new `extensions/history-cache.ts`, its wiring in `extensions/session-loader.ts`, its test and the README sentence on what is written. Done: `npm run check`; tests for appended, truncated, replaced, deleted and racily modified files; a test that the cache file contains no fixture prompt text; a nothing-changed warm start under 1 s on the synthetic 8.2 GB corpus, which fills the step 2 placeholder and tests the D2 falsifier. Risk: medium; stale keys after racy writes, and two pi sessions writing at once (handled by atomic rename). After slice 3, which changes the same loader.
5. **Claude Code prompts, search-only** (D4; #12). Owns a new `extensions/claude-code-source.ts`, its test and the source marker in the search overlay in `extensions/prompt-history.ts`. Done: `npm run check`; an absent log leaves output unchanged; unreadable lines are skipped; imported prompts appear in search but never in Up/Down. Risk: low to medium; the log format is undocumented. After slice 4 (it reuses the cache key and offsets) and slice 2 (both change `extensions/prompt-history.ts`).
6. **Opt-in FTS5 archive** (D3; #20). Owns a new `extensions/history-archive.ts`, the opt-in setting, its test and the README section on the archive file. Done: `npm run check` on Node 22.19 and 26; with the setting off no database file is created; with it on, archive match counts equal a substring scan, a deleted session's prompts leave the archive at the next load, and no prompt is listed twice; a Node without `node:sqlite` keeps capped search and says so; P4 re-run on non-ASCII text checks the D3 falsifier. Risk: highest; an experimental API, a 1.6 GB file and a 33-59 s background build. After slice 4, whose stat sweep adds and prunes archive entries, and after slice 5 if both edit the overlay at once.

## Sources

1. Node.js, `node:sqlite` documentation (stability and flag history): https://nodejs.org/api/sqlite.html
2. Node.js source, bundled SQLite build flags at v22.19.0 (FTS5 enabled, SQLite 3.50.4) and v22.16.0: https://github.com/nodejs/node/blob/v22.19.0/deps/sqlite/sqlite.gyp
3. git, racy-git (index entry fields and the racy-timestamp rule): https://git-scm.com/docs/racy-git
4. V8 source, string search (single-character search via memchr; SIMD search absent from shipped tags): https://github.com/v8/v8/blob/main/src/strings/string-search.h
5. Node.js source, `Buffer.indexOf` implementation: https://github.com/nodejs/node/blob/main/src/node_buffer.cc
6. Russ Cox, Regular Expression Matching with a Trigram Index: https://swtch.com/~rsc/regexp/regexp4.html
7. zoekt design (positional trigrams, index about 3x corpus): https://github.com/sourcegraph/zoekt/blob/main/doc/design.md
8. SQLite, FTS5 trigram tokenizer: https://www.sqlite.org/fts5.html#the_trigram_tokenizer
9. npm registry metadata for every package in Table 6, read 2026-12-17: https://www.npmjs.com/
10. Bloom filter (space bound and false-positive rate): https://en.wikipedia.org/wiki/Bloom_filter
11. Graf and Lemire, Binary Fuse Filters: https://arxiv.org/abs/2201.01174
12. Langdale and Lemire, Parsing Gigabytes of JSON per Second: https://arxiv.org/abs/1902.08318
13. V8, WebAssembly SIMD: https://v8.dev/features/simd
14. fzf matcher and cache: https://github.com/junegunn/fzf
15. uFuzzy: https://github.com/leeoniya/uFuzzy
16. pelegate, sender envelope: https://github.com/jszaday/pi-pelegate
17. pi coding agent, session format: https://github.com/earendil-works/pi

Unnumbered timings and counts come from the `bench/` scripts (section 8).
