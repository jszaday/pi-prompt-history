# Design: an incremental search index for prompt history

pi-prompt-history rebuilds its history by reading every pi session file on first use. Measurements show that this raw JSONL read and parse is the cost of loading at every scale, and that per-keystroke matching becomes a second cost only at the 8.2 GB target. The recommendation is an experimental ladder in which each step changes one variable and is useful alone: keep the lazy, asynchronous loading shell of PRs #9 and #10; drop pelegate inter-agent messages at ingest by their envelope tag; add a per-file append cache keyed like a git index entry, so a warm start stats every file and reads only appended tails (17.6 ms instead of about 470 ms locally, about 0.4 s instead of about 19 s on a synthetic 8.2 GB corpus); prefilter lines at the byte level with `Buffer.indexOf`; and fold case once at ingest. At 8.2 GB two further problems remain: keystroke matching misses a 16 ms frame, which needs bounded work, a worker thread or an index (a director decision; bounded work is recommended first), and resident prompts reach an estimated 1.7 GB, for which an on-disk SQLite FTS5 trigram index is the candidate, pending a running measurement. Bloom-filter hierarchies [10, 11], WebAssembly or native SIMD kernels and third-party search libraries were evaluated and are not recommended at this scale; section 7 states what would change each verdict. Three parts of the lead's provisional direction failed measurement: a per-prompt character bitmap and reuse of the previous result set gave no gain, an in-memory scan alone does not meet the frame budget at 8.2 GB, and the byte prefilter gains only 1.12x at 8.2 GB (step 3, 4).

Terms. A **prompt** is the text of one `role: "user"` message in a session file. **Ingest** is everything between a file on disk and a prompt in memory. **Chatter** is a user-role message written by another agent. A **warm start** reuses saved state; a **cold start** has none. **Synthetic 8.2 GB** is a generated corpus of 19,793 files drawn from the local corpus's measured shape, with random words for text. Timings are from a 10-core Apple M1 Max laptop with a warm page cache unless stated; probes ran on Node v26.13.1. No run was pinned to cores (the pinning tool cannot pin on macOS); each took a shared lock and recorded the load average, and runs above 0.8 load per core are flagged. Placeholders name a running measurement, its expected value and basis; later commits fill them.

## 1. Uncertainty ledger

Ranked by how much the answer could change the design. Retired: settled by measurement or source; scheduled: experiment named; accepted: risk safe to carry.

| Unknown | Why it matters | Status | Evidence or scheduled experiment |
|---|---|---|---|
| Keystroke latency at 8.2 GB | Whether an index is needed for queries, not just loading | Scheduled | Scan of pre-lowered text: median 29-30 ms, p99 243-315 ms at 35,675 prompts (n=72 real-tiled, n=192 synthetic) against a 16 ms frame. Bitmap and reuse do not help; an in-memory trigram index has p99 459-502 ms. `TBD: p99 with top-K selection and recency early exit, expected under 16 ms median and 30-60 ms p99, since the full sort alone costs 5-13 ms` |
| Memory for the full 8.2 GB history | An uncapped in-heap store may be too large | Scheduled | Synthetic ASCII: 437 MB heap uncapped, 129 MB at the current 10,000-entry cap. Real text costs about 3.5 bytes per character (V8 stores non-ASCII strings as two-byte). `TBD: uncapped heap on non-ASCII text at 8.2 GB, expected about 1.7 GB (3.5 B times 473.5 M characters)` |
| Cold start at 8.2 GB | Paid on first run and after cache loss | Scheduled | Warm page cache: current loader 19.4 s (19.2-30.5, n=3), scan alone 6.6 s (6.4-6.7, n=3). `TBD: scan with the page cache dropped, expected 8-15 s (2-8 s of NVMe read on top of the warm scan)` |
| Enterprise corpus shape | All 8.2 GB figures extrapolate one user's 289 MB | Scheduled | Prompt text is 6% of local bytes. `TBD: counts-only shape of the enterprise corpus, expected 30-40 k prompts and 0.4-0.6 G characters if the local ratio holds` |
| FTS5 on Node 22.19 | Step 5 depends on it | Retired by source | 22.19.0 bundles SQLite 3.50.4 with FTS5; 22.16.0 is the first tag with it [1, 2]. Still experimental (stability 1.1) [1]. `TBD: P4 run on Node 22.19.0, expected to work with an experimental warning, per the source check` |
| Chatter-marker reliability | A wrong marker drops typed prompts or leaks chatter | Retired locally | Three independent markers select the same 14 prompts in 8 files; the tag contract is unversioned and fails open (section 4.1) |
| Four prompts in an `agent-message` tag | Possibly chatter from an unknown tool | Accepted | 4 of 1,314 prompts (0.3%); pelegate does not produce it. Not filtered until the source is known |
| Whether hierarchical filters prune | The director named fuzzy hierarchical Bloom filters | Retired | Per-file trigram Bloom filters prune 0% of files at query length 2 and a median 44% at length 3 (real hit queries, n=100); character-set filters, the only sound kind for subsequence matching, under 12% |
| Whether SIMD beyond the runtime pays | Needs a build step or binary | Retired | Mask scan is under 1% of keystroke time at 8.2 GB scale; the byte marker search dominates only the one-time cold scan |
| Claude Code log retention | The import reads it in place | Scheduled | 14 months, no age gap; rule undocumented; the adapter checks append-only growth |
| Matcher fidelity | Probes re-implemented pi's `fuzzyFilter` | Accepted | Gates passed; re-time in the extension at step 4 |

## 2. Scale and sources

Table 1 compares the local corpus with the synthetic 8.2 GB one. Both are append-mostly JSONL: a session file gains lines as the session runs and is rarely rewritten.

Table 1. Corpus shape (prompts are occurrences, before de-duplication).

| Measure | Local | Synthetic 8.2 GB |
|---|---|---|
| Session files (directories) | 684 (67) | 19,793 (1,459) |
| Bytes on disk | 289,177,598 | 8,228,250,527 |
| Prompts | 1,314 | 35,675 (34,066 unique) |
| Prompt text | 18.3 M characters, about 6% of bytes | 473.5 M characters |
| Prompts per file | median 1, max 26 | median 1, max 26 |
| Prompt length | median 1.4 k, p90 56 k, max 130 k characters | drawn from the local lengths |

Prompts are a small slice of the bytes, so ingest mostly skips assistant and tool output, and they are long, so most contain nearly every common character. The synthetic text is ASCII, while 99% of local files hold a character above U+00FF, which makes V8 store strings as two bytes per character; real text scans about 2x slower per byte (473 against 221 ms at 1x scale), so synthetic timings are lower bounds.

Table 2 sizes each source after chatter exclusion, measured locally.

Table 2. Sizing per source ("unique" is exact-text unique).

| Source | Raw bytes | Files | Indexed after exclusion (unique) |
|---|---|---|---|
| pi sessions | 289,177,598 | 684 | 1,243 prompts, 18,137,275 B (14 chatter prompts, 16,935 B, removed) |
| Claude Code `history.jsonl` | 1,322,913 | 1 | 4,015 prompts, 555,061 B |
| Claude Code main transcripts, human-origin | 221,483,824 | 29 | 712 prompts, 167,449 B (652 also in the log) |
| Claude Code subagent transcripts | 1,543,846,445 | 1,117 | 0 (all agent traffic) |
| Recommended: pi plus Claude Code log | 290,500,511 | 685 | 5,258 prompts, 18,692,336 B (cross-source duplicates not measured) |

Chatter is 1.07% of local pi prompts; a delegation-heavy host will have more. The Claude Code log quadruples the prompt count but adds 3% to indexed bytes. Scaled to 8.2 GB by bytes (factor 28.4, assuming the local ratios hold), pi yields about 35,200 unique prompts and 514 MB of prompt text, close to the synthetic corpus's 34,066, which is why it stands in for the target.

## 3. Recommended architecture as an experimental ladder

Each step changes one variable, is measured against the step before, and is worth shipping alone. Table 3 is the baseline: the extension's own loader at three revisions, run unchanged.

Table 3. Load time of the current loaders (median, range, n).

| Revision | Local | Synthetic 8.2 GB |
|---|---|---|
| `b5a4600`, synchronous at start | 471 ms (467-486, n=10) | 19.4 s (19.2-30.5, n=3) |
| `848e078` (#9), lazy | 482 ms (473-486, n=10) | `TBD: first-use load, expected about 19-20 s since the scan is unchanged (clean runs 19.9 and 33.7 s; a third ran under load)` |
| `f799c67` (#10), asynchronous | total 531 ms (523-566), first result 57 ms, longest stall 9 ms (n=10) | `TBD: total, first result and longest stall, expected about 1.1x the synchronous total (local ratio) and first result under 0.35 s; all runs were at load 63-89, so 64-91 s, 0.23-0.35 s and 0.17-0.26 s are upper bounds only` |

The lead's premise that cost is JSONL input and parse, not scoring, holds for loading at every scale. It fails for querying at 8.2 GB, where matching every prompt per keystroke misses a 16 ms frame. So steps 1-3 address loading and steps 4-5 querying; the Claude Code import (section 4.2) reuses step 2 and can land after it independently.

### Step 0: keep the loading shell of PRs #9 and #10

The lazy, asynchronous loader is the frame later steps plug into (measured locally: first results at 57 ms, no stall above 9 ms). Acceptance: a live pi session, which neither PR has had. Falsifier: longest stall above 50 ms, or total above 1.5x synchronous, at 8.2 GB.

### Step 1: exclude chatter at ingest (#11)

The extraction function drops a user-role prompt whose trimmed text starts with pelegate's envelope open tag. Variable: the admitted prompt set. Expected: 14 prompts (1.07%) leave the local history; load time unchanged. Acceptance: fixtures for an enveloped prompt and a typed one mentioning the tag mid-text. Falsifier: a typed prompt starting with the tag in a real corpus, or missed chatter above 1% of prompts.

### Step 2: a per-file append cache

Each session file's extracted prompts are saved under a key modelled on a git index entry [3]: path, inode, size, modification time, the offset past the last complete line, and a hash of the first 4 KiB. A warm start lists directories and stats every file. An unchanged key reuses the cached prompts; a larger size with the same inode and head hash reads only the bytes after the saved offset; a smaller size, new inode or changed head re-reads the file; a vanished file drops its prompts. The head hash is read only when the stat changed, since reading it for every file costs 0.7 s at 8.2 GB, and following git's racy-timestamp rule an entry modified within the clock granularity of the cache write is treated as changed [3]. Variable: where prompts come from on a warm start. The cache is derived data in one visible file, rebuilt when absent or unreadable.

Table 4. Warm start with the per-file cache (P2 probe; median, range, n).

| Case | Local | Synthetic 8.2 GB |
|---|---|---|
| Cold scan, no cache | 240 ms (238-245, n=10) | 9.3 s (8.7-12.3, n=3) |
| Warm, nothing changed | 17.6 ms (14.9-18.9, n=10) | 416 ms (381-607, n=3) |
| Warm, head hash read for every file | 32.6 ms (30.1-40.1, n=10) | 1.11 s (1.09-1.45, n=3) |
| Warm, 20-25 files appended, 5 new | 19.1 ms (17.6-22.3, n=10) | 516 ms (370-615, n=3) |
| Cache size | 18.5 MB | 479 MB |

The 8.2 GB rows ran at load 10-26 on 10 cores, above the 0.8-per-core bar of the baseline harness, and will be rerun. At 8.2 GB, listing directories (about 150 ms) and statting files (about 100 ms) dominate; going below 100 ms needs a change journal or directory-mtime shortcut, a follow-up. A compact length-prefixed binary format loads in 75 ms at 8.2 GB against 323 ms for one JSON document, which would also exceed V8's string length limit a little above 9 GB of sessions. Acceptance: nothing-changed warm start under 50 ms locally and 1 s at 8.2 GB, with identical prompt sets from cold and warm paths on a mutation fixture. Falsifier: above 1 s at 8.2 GB on an idle machine, which pulls the change journal into this step.

### Step 3: a byte-level line prefilter

Ingest searches the raw `Buffer` for the user-message marker with `Buffer.indexOf` and decodes and parses only matching lines, instead of decoding the whole file and splitting it. Variable: how a buffer becomes candidate lines. Measured (P1): 224 against 473 ms for the current string prefilter on local real text (2.1x; n=10, IQR 5 and 17 ms), but 5.9 against 6.6 s on synthetic 8.2 GB (1.12x; n=3), because ASCII decodes cheaply; counts were identical in every mode. So it does not earn a first step on its own merit; after the cache it speeds only cold starts and appended tails, and it may be folded into step 2. `Buffer.indexOf` reaches SIMD only via libc `memchr`; V8 and Node have no SIMD substring search of their own in shipped versions [4, 5]. Acceptance: 1.5x on real text. Falsifier: under 1.3x on a non-ASCII 8.2 GB corpus, which drops the step.

### Step 4: query side, case-folded text plus a structure for 8.2 GB

The lead proposed a per-prompt 64-bit character bitmap, content-hash deduplication and reuse of the previous result set; the P3 probe contradicts two of three and shows the step as proposed is not sufficient at 8.2 GB. The bitmap rejects almost nothing, because a 14 k-character average prompt holds nearly every letter (the mask scan is about 0.2 of about 30 ms per keystroke). Reuse saves nothing, because a short subsequence query matches 70-95% of prompts and sorting that set (5-13 ms) remains. Deduplication already exists in the store's key set, and duplicates are 4% of local prompts (1,314 occurrences, 1,257 unique). What works is folding case once at ingest, since the current matcher lowercases every prompt per keystroke: the median falls from 19.9 to 1.08 ms locally (n=288 keystrokes) and from 558 to 29 ms at the 8.2 GB prompt count (n=72). That settles the local case, but at 8.2 GB the median is still 29-30 ms and p99 243-315 ms, above a 16 ms frame.

The 8.2 GB query path therefore needs one of three structures, a decision for the director. (a) Bounded work on the main thread: top-K selection instead of a full sort, early exit after the newest screenful, and yielding between slices; no new mechanism, but its p99 is unmeasured. (b) Matching on a `worker_threads` worker with results streamed to the overlay as they arrive, the pattern #10 uses for loading; keystrokes never wait on the match, at the cost of a second copy of the prompts or a shared buffer, which adds to the memory problem in step 5. (c) An index that proposes candidates for the subsequence matcher to verify: sound only for substring-like queries, because a subsequence query has no required trigrams, so it changes semantics for the queries it serves. Recommendation: (a) first, as the cheapest and semantics-preserving, then (b) if its p99 misses; (c) only together with step 5. Expected for (a): `TBD: keystroke p99 at 35,675 prompts with top-K selection and early exit, expected under 16 ms median and 30-60 ms p99, since the sort costs 5-13 ms and the exit bounds the scan to one screen`. Falsifier: p99 above 100 ms after (a), which moves to (b).

### Step 5: memory at 8.2 GB, an on-disk trigram index

Memory binds at 8.2 GB even after steps 2-4: resident prompts are 0.46 GB on synthetic ASCII text and extrapolate to about 1.7 GB on real two-byte text (section 1). So this step is expected to be needed at the target, though not locally. A **trigram** is three consecutive characters; a trigram index maps each to the prompts containing it, so a substring query reads only prompts holding all its trigrams [6, 7]. The candidate is SQLite's **FTS5** full-text module with its trigram tokenizer, via Node's built-in `node:sqlite`, with a scan for queries under 3 characters, which the tokenizer cannot serve [8]. Memory is bounded by SQLite's page cache, not the JS heap. Two measured caveats: an in-memory trigram index had p99 459-502 ms at the 8.2 GB prompt count, because common-trigram queries still verify most prompts; and trigrams answer substring, not subsequence, queries. FTS5 loaded unflagged on Node 26 in the probe; Node 22.19 is verified by source only. Expected: `TBD: P4 build time, database size, query p99 and memory at 8.2 GB, expected minutes to build, 2-4x the text (zoekt reports about 3x [7]), 5-50 ms per query and flat memory`. P4 and a 100x-scale P3 run did not start because machine load starved the benchmark lock.

## 4. Ingest filters

### 4.1 Chatter exclusion (#11)

Applied in the extraction function, before text reaches the store, cache or index. The rule drops a user-role prompt whose trimmed text starts with `<pelegate from="`. It imports nothing from pelegate and reads none of its files; without pelegate the tag never occurs and output is unchanged.

Contract relied on: pelegate wraps every user-role message it injects in one envelope from a single formatter, which escapes the tag inside bodies, and a pelegate test pins the format [16]. pi records no input source in the session file [17], so the envelope is the only in-file marker. Rejected: pelegate's run records (swept, and coupling to pelegate's data directory), its custom entry types (never user-role) and session headers (no marker). Locally the envelope, run-record and first-prompt markers select the same 14 prompts in 8 files.

Failure mode: if the tag changes, chatter reappears in search; nothing is lost or breaks. Dropping a typed prompt that starts with the literal tag is accepted as negligible. The contract is documented and tested but unversioned. An optional pelegate issue, framed as pelegate's own need: other tools need to tell injected user messages from typed ones, and the envelope tag is the only marker in a session file, so declare it a stable contract, add a version attribute, and keep a test that fails when its shape changes. Step 1 does not depend on it.

### 4.2 Claude Code import (#12)

A second source adapter reads `~/.claude/history.jsonl` in place, taking the typed text (`display`), timestamp and project. Without Claude Code the file is absent and the source contributes nothing. No contract is documented, so the adapter skips unreadable lines and never throws.

Why this source: typed prompts only, 14 months against about 6 weeks of transcripts, and 1.3 MB against 1.77 GB of mostly subagent transcripts that would add 60 prompts. Why read-through, not a copy: a copy goes stale and puts the user's prompts in a second file they must know to clear. The adapter reuses step 2's key and offset, re-reading the whole file if it shrinks or its head changes, since append-only growth is observed, not documented. Pasted content is not searchable (`display` holds placeholders). Failure mode: if Claude Code expires the log, old prompts leave search; the remedy is an explicit user-run snapshot command, never a silent copy.

## 5. Relation to PRs #9 and #10

Land both as they are, #9 then #10, once each has been exercised in a live pi session; do not fold them into the cache work or supersede them. They change when loading happens, while steps 1-3 change what the loader does; the asynchronous overlay is needed anyway because an 8.2 GB cold start takes seconds; and #10's 13% longer load removes a 471 ms freeze. #10 says it closes #8, but #8's remainder, the size-and-mtime cache, is step 2, so #8 should stay open until then. One caution: #10's only 8.2 GB runs, all under heavy load, peaked at 0.75-1.16 GB resident (n=3) against 0.60-0.61 GB synchronous (n=3); the rerun decides whether that is real.

## 6. Not-invented-here evaluation

Each candidate is judged against the repository's policy of no runtime dependencies and no build step on Node 22.19 or later; "Yes" in the last column means adopting it needs the director to change that policy or accept an experimental API. Versions, licences and sizes are from the npm registry on 2026-12-17 [9].

Table 5. Dependency and build candidates.

| Candidate | Verdict | Size | Maintenance | Portability | Build step | Licence | Benefit | Director |
|---|---|---|---|---|---|---|---|---|
| `node:sqlite` FTS5 trigram | Adopt candidate, step 5 | Built in | Node core, experimental | FTS5 from 22.16 | None | MIT, public domain | `TBD: P4 p99 and memory at 8.2 GB, expected 5-50 ms and flat memory` | Yes: experimental, substring semantics |
| MiniSearch 7.2.0, FlexSearch 0.8.212, Orama 3.1.18 | Reject | 0.8, 2.3, 2.2 MB | Active | Pure JS | None | MIT, Apache-2.0 | Word and typo search, not subsequence; index in the JS heap | Yes |
| uFuzzy 1.0.19 [15] | Reject; borrow survivor-only ranking | 134 KB | Last release 2025-08 | Pure JS | None | MIT | Does not remove folding or sort cost | Yes |
| fzf-style matcher [14] | Build: pi's `fuzzyFilter` on folded text | Peer dependency | Ours and pi | Any | None | n/a | 19x median from folding | No |
| `bloom-filters`, `bloomfilter`, `binary-fuse-filter` | Reject; build in 20-40 lines if needed | 581, 26, 32 KB | Mixed | Pure JS | None | MIT, BSD-3, Apache-2.0 | P6: 0% pruning at length 2, 44% at 3 | No |
| `simdjson` 0.9.2 bindings [12] | Reject | 39 MB | Last release 2022-05 | Native | Compile or prebuilds | Apache-2.0 | Parse is not dominant after prefiltering | Yes |
| WASM SIMD kernel [13] | Reject | 1-40 KB | Ours | Node 22+ | Toolchain or checked-in binary | n/a | Mask scan under 1% of keystroke time | Yes |
| Native addon (N-API) | Reject | Per platform | Ours | Six or more builds | Yes | n/a | Nothing a built-in lacks | Yes |
| `Buffer.indexOf` prefilter | Adopt, step 3 | Built in | Node core | Any | None | MIT | 2.1x real, 1.12x at 8.2 GB | No |
| tantivy bindings | Reject | Native or WASM | Active | Per platform | Yes | MIT | Fuzzy terms, needs binaries | Yes |

## 7. Decisions and falsifiers

Thresholds use a 16 ms frame at 60 Hz, the smallest delay a typist perceives as lag. Workloads are the local and synthetic 8.2 GB corpora on a 10-core Apple M1 Max laptop.

Table 6. Decisions.

| Decision | Reason | Falsifier |
|---|---|---|
| Cache before indexing | P1, P2: the load cost is ingest; the cache cuts warm start 16x at 8.2 GB | Nothing-changed warm start above 1 s at 8.2 GB on an idle machine |
| Land #9 and #10 as the shell | Separates when loading happens from what it does | #10 stall above 50 ms or total above 1.5x synchronous at 8.2 GB |
| Envelope-tag chatter filter | The only in-file marker; fails open | A typed prompt starting with the tag, or missed chatter above 1% |
| Fold case; no bitmap or result reuse | P3: folding 19x, bitmap and reuse within noise | Either cutting median keystroke time by more than the P3 IQR (about 40 ms at 8.2 GB) on short-prompt corpora |
| 8.2 GB query path: bounded work first, then a worker | Cheapest, keeps subsequence semantics (director decision) | `TBD: p99 of bounded work at 35,675 prompts, expected 30-60 ms; above 100 ms moves to the worker` |
| FTS5 for 8.2 GB memory | Built in, page-cache-bounded memory | `TBD: P4 p99 at 8.2 GB, expected 5-50 ms; above 100 ms or a database over 4x the text drops it` |
| No Bloom or hierarchical filters | P6: 44% median pruning at length 3 (real), 55% at 8.2 GB scale | Median above 75% for length 3-4 hit queries on the enterprise corpus |
| No SIMD beyond the runtime | P5: mask scan under 1%; marker search is one-time after the cache | Cold ingest recurring, with the marker search above 50% of it |
| Claude Code via its history log, read in place | Typed only, small, longest retention | The log found rewritten or expired |

## 8. How to reproduce

Scripts are under `bench/` and print counts and timings only. Timed runs take a shared lock and refuse to start above a load of 0.8 per core.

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
```

The P2 mutation step runs only on a copy-on-write clone, never on real session files. Raw results are not bundled; reruns of these commands fill the placeholders.

## Sources

1. Node.js, `node:sqlite` documentation (stability and flag history): https://nodejs.org/api/sqlite.html
2. Node.js source, bundled SQLite build flags at v22.19.0 (FTS5 enabled, SQLite 3.50.4) and v22.16.0: https://github.com/nodejs/node/blob/v22.19.0/deps/sqlite/sqlite.gyp
3. git, racy-git (index entry fields and the racy-timestamp rule): https://git-scm.com/docs/racy-git
4. V8 source, string search (single-character search via memchr; SIMD search absent from shipped tags): https://github.com/v8/v8/blob/main/src/strings/string-search.h
5. Node.js source, `Buffer.indexOf` implementation: https://github.com/nodejs/node/blob/main/src/node_buffer.cc
6. Russ Cox, Regular Expression Matching with a Trigram Index: https://swtch.com/~rsc/regexp/regexp4.html
7. zoekt design (positional trigrams, index about 3x corpus): https://github.com/sourcegraph/zoekt/blob/main/doc/design.md
8. SQLite, FTS5 trigram tokenizer: https://www.sqlite.org/fts5.html#the_trigram_tokenizer
9. npm registry metadata for every package in Table 5, read 2026-12-17: https://www.npmjs.com/
10. Bloom filter (space bound and false-positive rate): https://en.wikipedia.org/wiki/Bloom_filter
11. Graf and Lemire, Binary Fuse Filters: https://arxiv.org/abs/2201.01174
12. Langdale and Lemire, Parsing Gigabytes of JSON per Second: https://arxiv.org/abs/1902.08318
13. V8, WebAssembly SIMD: https://v8.dev/features/simd
14. fzf matcher and cache: https://github.com/junegunn/fzf
15. uFuzzy: https://github.com/leeoniya/uFuzzy
16. pelegate, sender envelope: https://github.com/jszaday/pi-pelegate
17. pi coding agent, session format: https://github.com/earendil-works/pi

Unnumbered timings and counts come from the `bench/` scripts (section 8).
