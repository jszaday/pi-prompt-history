// One measurement in a fresh process. Prints one JSON line of numbers (ms, bytes, counts). Never prints corpus data.
// usage: node [--expose-gc] load.ts <mode> <corePath|-> <root> [budgetMs]
//   mode total-<sync|lazy|async> : the revision's own loader, verbatim (core module extracted by extract-core.ts)
//   mode phases                  : walk / read / split+prefilter / JSON.parse / extract+add, per-file timers
//   mode stat                    : readdir walk, then statSync of every file
//   mode tail                    : open+read the last 1% of every file (sizes from stat, not timed)
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

const [mode, corePath, root, budgetArg] = process.argv.slice(2);
const MB = 1024 * 1024;
const mem = () => { const m = process.memoryUsage(); return { rssEnd: m.rss, heapUsedEnd: m.heapUsed, maxRss: process.resourceUsage().maxRSS * 1024 }; };
const out = (o: object) => console.log(JSON.stringify(o));

if (mode.startsWith("total-")) {
  const core = await import(corePath);
  const kind = mode.slice(6);
  const baseHeap = process.memoryUsage().heapUsed;
  if (kind === "sync") { // b5a4600: synchronous scan at session_start
    const t0 = performance.now();
    const store = core.buildStore(root);
    const tLoad = performance.now() - t0;
    const first = store.entriesDescending();
    const tFirst = performance.now() - t0;
    out({ loadMs: tLoad, firstResultMs: tFirst, stallMs: tLoad, entries: first.length, ...mem(), heapDeltaEnd: process.memoryUsage().heapUsed - baseHeap });
  } else if (kind === "lazy") { // 848e078: loader runs synchronously inside the first entriesDescending()
    const store = core.buildStore(root);
    const t0 = performance.now();
    const first = store.entriesDescending();
    const tFirst = performance.now() - t0;
    out({ loadMs: tFirst, firstResultMs: tFirst, stallMs: tFirst, entries: first.length, ...mem(), heapDeltaEnd: process.memoryUsage().heapUsed - baseHeap });
  } else { // f799c67: async load with live results
    const store = core.buildStore(root);
    const eld = monitorEventLoopDelay({ resolution: 1 });
    let last = performance.now(), maxGap = 0;
    const tick = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 1);
    let firstResultMs = -1, notifications = 0, firstEntries = 0;
    const t0 = performance.now();
    const unsub = store.subscribe(() => { notifications++; if (firstResultMs < 0) { const e = store.entriesDescending(); if (e.length) { firstResultMs = performance.now() - t0; firstEntries = e.length; } } });
    eld.enable();
    last = performance.now();
    await store.load();
    const tLoad = performance.now() - t0;
    eld.disable(); clearInterval(tick); unsub();
    const e = store.entriesDescending();
    out({ loadMs: tLoad, firstResultMs, firstEntries, stallMs: eld.max / 1e6, stallP99Ms: eld.percentile(99) / 1e6, stallMaxGapMs: maxGap, notifications, entries: e.length, ...mem(), heapDeltaEnd: process.memoryUsage().heapUsed - baseHeap });
  }
} else if (mode === "phases") {
  const core = await import(corePath);
  const budget = Number(budgetArg || 0);
  const ph = { walk: 0, read: 0, split: 0, parse: 0, extract: 0 };
  const t00 = performance.now();
  let t = performance.now();
  const files: string[] = core.collectSessionFiles(root);
  ph.walk = performance.now() - t;
  const store = new core.PromptHistoryStore();
  let bytes = 0, done = 0, cand = 0, partial = false;
  const progress: [number, number, number][] = []; // [filesDone, bytesDone, elapsedMs]
  const step = Math.max(1, Math.floor(files.length / 20));
  for (const f of files) {
    t = performance.now();
    const content = readFileSync(f, "utf8");
    ph.read += performance.now() - t; bytes += content.length;
    t = performance.now();
    const keep: string[] = [];
    for (const line of content.split("\n")) if (line.includes('"role":"user"')) keep.push(line);
    ph.split += performance.now() - t;
    t = performance.now();
    const parsed: unknown[] = [];
    for (const l of keep) { try { parsed.push(JSON.parse(l)); } catch { /* skip */ } }
    ph.parse += performance.now() - t; cand += keep.length;
    t = performance.now();
    for (const o of parsed) { const p = core.extractUserPrompt(o); if (p) store.add(p.text, p.timestamp); }
    ph.extract += performance.now() - t;
    done++;
    if (done % step === 0) progress.push([done, bytes, performance.now() - t00]);
    if (budget && performance.now() - t00 > budget) { partial = true; break; }
  }
  const total = performance.now() - t00;
  out({ totalMs: total, ...ph, files: files.length, filesDone: done, charsRead: bytes, candidateLines: cand, entries: store.entriesDescending().length, partial, progress, ...mem() });
} else if (mode === "stat") {
  const files: string[] = [];
  let t = performance.now();
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".jsonl")) files.push(p); } };
  walk(root);
  const walkMs = performance.now() - t;
  t = performance.now();
  let sz = 0;
  for (const f of files) sz += statSync(f).size;
  const statMs = performance.now() - t;
  out({ walkMs, statMs, files: files.length, bytes: sz, ...mem() });
} else if (mode === "tail") {
  const files: string[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".jsonl")) files.push(p); } };
  walk(root);
  const sizes = files.map((f) => statSync(f).size);
  const t = performance.now();
  let read = 0, keep = 0;
  for (let i = 0; i < files.length; i++) {
    const n = Math.max(1, Math.ceil(sizes[i] * 0.01));
    const buf = Buffer.allocUnsafe(n);
    const fd = openSync(files[i], "r");
    try { read += readSync(fd, buf, 0, n, sizes[i] - n); } finally { closeSync(fd); }
    keep += buf.toString("utf8").lastIndexOf("\n"); // decode + newline search, as a tail reader would
  }
  out({ tailMs: performance.now() - t, files: files.length, bytesRead: read, totalBytes: sizes.reduce((a, b) => a + b, 0), ...mem(), _k: keep > -2 });
} else throw new Error("unknown mode " + mode);
