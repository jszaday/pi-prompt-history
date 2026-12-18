// P2: per-file cache of extracted prompts. Phases: build | load | warm | mem. See docs/design-search-index.md, section 8, for the run commands.
// Cache entry key: (path, size, mtimeMs, ino, tailOffset, crc32 of first 4 KiB). Never prints paths or text.
import { readFileSync, writeFileSync, statSync, openSync, readSync, closeSync, existsSync } from "node:fs";
import { crc32 } from "node:zlib";
import { collectFiles, extractBytes, args, emit } from "./lib.mjs";

const a = args();
const HEAD = 4096;
const headBuf = Buffer.alloc(HEAD);

function headHash(path) {
  const fd = openSync(path, "r");
  try {
    const n = readSync(fd, headBuf, 0, HEAD, 0);
    return crc32(headBuf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** Extract from the complete lines of buf; returns prompts and the offset after the last newline. */
function extractComplete(buf) {
  const end = buf.lastIndexOf(10) + 1;
  const prompts = [];
  extractBytes(buf.subarray(0, end), (text, ts) => prompts.push({ text, ts }));
  return { prompts, end };
}

function buildEntry(path) {
  const st = statSync(path);
  const buf = readFileSync(path);
  const { prompts, end } = extractComplete(buf);
  return { path, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, tailOffset: end, head: headHash(path), prompts };
}

function updateEntry(e, st) {
  // Appended: size grew and the head is unchanged. Otherwise rebuild.
  if (st.size < e.tailOffset || headHash(e.path) !== e.head) return { entry: buildEntry(e.path), rebuilt: true };
  const fd = openSync(e.path, "r");
  let tail;
  try {
    tail = Buffer.allocUnsafe(st.size - e.tailOffset);
    readSync(fd, tail, 0, tail.length, e.tailOffset);
  } finally {
    closeSync(fd);
  }
  const { prompts, end } = extractComplete(tail);
  return { entry: { ...e, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, tailOffset: e.tailOffset + end, prompts: (e.prompts ?? []).concat(prompts) }, rebuilt: false };
}

// ---- formats ----
const metaOf = (e) => ({ p: e.path, s: e.size, m: e.mtimeMs, i: e.ino, t: e.tailOffset, h: e.head, n: e.prompts.length });

function saveJson(entries, file) {
  writeFileSync(file, JSON.stringify(entries));
}
function saveJsonl(entries, file) {
  const parts = [];
  for (const e of entries) parts.push(JSON.stringify(e));
  writeFileSync(file, parts.join("\n"));
}
/** [u32 metaLen][meta JSON][per prompt: u32 byteLen, f64 ts, utf8 bytes]. */
function saveCompact(entries, file) {
  const meta = Buffer.from(JSON.stringify(entries.map(metaOf)));
  const chunks = [Buffer.alloc(4), meta];
  chunks[0].writeUInt32LE(meta.length);
  for (const e of entries) {
    for (const p of e.prompts) {
      const b = Buffer.from(p.text);
      const h = Buffer.alloc(12);
      h.writeUInt32LE(b.length, 0);
      h.writeDoubleLE(p.ts, 4);
      chunks.push(h, b);
    }
  }
  writeFileSync(file, Buffer.concat(chunks));
}
function loadJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}
function loadJsonl(file) {
  return readFileSync(file, "utf8").split("\n").map((l) => JSON.parse(l));
}
/** decode=true builds JS strings (what the extension's store needs); false keeps one Buffer plus offsets. */
function loadCompact(file, decode) {
  const buf = readFileSync(file);
  const metaLen = buf.readUInt32LE(0);
  const metas = JSON.parse(buf.toString("utf8", 4, 4 + metaLen));
  let off = 4 + metaLen;
  const entries = [];
  let offsets;
  if (!decode) offsets = new Float64Array(metas.reduce((s, m) => s + m.n, 0) * 2);
  let k = 0;
  for (const m of metas) {
    const prompts = decode ? new Array(m.n) : null;
    for (let j = 0; j < m.n; j++) {
      const len = buf.readUInt32LE(off);
      const ts = buf.readDoubleLE(off + 4);
      off += 12;
      if (decode) prompts[j] = { text: buf.toString("utf8", off, off + len), ts };
      else { offsets[k++] = off; offsets[k++] = len; }
      off += len;
    }
    entries.push({ path: m.p, size: m.s, mtimeMs: m.m, ino: m.i, tailOffset: m.t, head: m.h, prompts });
  }
  return { entries, buf, offsets };
}

const cacheDir = a.cache;
const F = { json: cacheDir + "/cache.json", jsonl: cacheDir + "/cache.jsonl", compact: cacheDir + "/cache.bin" };
const reps = Number(a.repeats ?? 10);
const label = a.label;
const phase = a.phase;

function timed(fn) {
  const t0 = performance.now();
  const r = fn();
  return [performance.now() - t0, r];
}
const sizeOf = (f) => (existsSync(f) ? statSync(f).size : -1);

if (phase === "build") {
  // Full cold scan of the corpus into entries, then persist in each format.
  for (let rep = 0; rep < reps + 1; rep++) {
    const [tWalk, files] = timed(() => collectFiles(a.dir));
    const [tScan, entries] = timed(() => files.map(buildEntry));
    const out = { probe: "P2", label, phase: "build", rep, warmup: rep === 0, files: files.length, prompts: entries.reduce((s, e) => s + e.prompts.length, 0), chars: entries.reduce((s, e) => s + e.prompts.reduce((x, p) => x + p.text.length, 0), 0) };
    emit({ ...out, step: "walk", ms: tWalk });
    emit({ ...out, step: "scan", ms: tScan });
    for (const [fmt, fn] of [["jsonl", saveJsonl], ["compact", saveCompact], ["json", saveJson]]) {
      try {
        const [t] = timed(() => fn(entries, F[fmt]));
        emit({ ...out, step: "save-" + fmt, ms: t, bytes: sizeOf(F[fmt]) });
      } catch (e) {
        emit({ ...out, step: "save-" + fmt, error: String(e.message).slice(0, 120) });
      }
    }
  }
} else if (phase === "load") {
  for (let rep = 0; rep < reps + 1; rep++) {
    for (const [fmt, fn] of [["jsonl", () => loadJsonl(F.jsonl)], ["compact-strings", () => loadCompact(F.compact, true)], ["compact-blob", () => loadCompact(F.compact, false)], ["json", () => loadJson(F.json)]]) {
      try {
        const [t, r] = timed(fn);
        emit({ probe: "P2", label, phase: "load", fmt, rep, warmup: rep === 0, ms: t, entries: (Array.isArray(r) ? r : r.entries).length });
      } catch (e) {
        emit({ probe: "P2", label, phase: "load", fmt, rep, warmup: rep === 0, error: String(e.message).slice(0, 120) });
      }
    }
  }
} else if (phase === "warm") {
  // Warm start: load the persisted cache, walk, stat every file, optionally verify the 4 KiB head, read changed tails.
  const tag = a.tag ?? "warm";
  for (let rep = 0; rep < reps + 1; rep++) {
    for (const [verifyHead, decode] of [[false, true], [true, true], [false, false], [true, false]]) {
      const t0 = performance.now();
      const { entries } = loadCompact(F.compact, decode);
      const t1 = performance.now();
      const files = collectFiles(a.dir);
      const t2 = performance.now();
      const known = new Map(entries.map((e) => [e.path, e]));
      const changed = [];
      const fresh = [];
      for (const f of files) {
        const e = known.get(f);
        if (!e) { fresh.push(f); continue; }
        const st = statSync(f, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.size !== e.size || st.mtimeMs !== e.mtimeMs || st.ino !== e.ino) changed.push([e, st]);
        else if (verifyHead && headHash(f) !== e.head) changed.push([e, st]);
      }
      const t3 = performance.now();
      let rebuilt = 0;
      for (const [e, st] of changed) rebuilt += updateEntry(e, st).rebuilt ? 1 : 0;
      for (const f of fresh) buildEntry(f);
      const t4 = performance.now();
      emit({ probe: "P2", label, phase: tag, verifyHead, decode, rep, warmup: rep === 0, files: files.length, changed: changed.length, fresh: fresh.length, rebuilt,
        ms_load: t1 - t0, ms_walk: t2 - t1, ms_stat: t3 - t2, ms_changed: t4 - t3, ms: t4 - t0, ms_excl_load: t4 - t1 });
    }
  }
} else if (phase === "mem") {
  // Fresh process: resident cost of holding every extracted prompt. fmt = strings | blob | store (extension-shaped Map+array).
  const gc = globalThis.gc;
  gc(); gc();
  const m0 = process.memoryUsage();
  let hold;
  if (a.fmt === "blob") hold = loadCompact(F.compact, false);
  else if (a.fmt === "strings") hold = loadCompact(F.compact, true);
  else {
    const cap = a.fmt === "store-cap" ? 10000 : Infinity; // the extension keeps only the newest MAX_HISTORY=10,000
    // The extension's shape: Map by text + dedupe key set + array of entries.
    const { entries } = loadCompact(F.compact, true);
    const byText = new Map(); const keys = new Set(); const asc = [];
    for (const e of entries) for (const p of e.prompts) {
      const t = p.text.trim();
      if (byText.has(t)) continue;
      const en = { text: t, timestamp: p.ts };
      byText.set(t, en); keys.add(t.replace(/\n/g, "")); asc.push(en);
    }
    if (asc.length > cap) { asc.sort((x, y) => x.timestamp - y.timestamp); for (const old of asc.splice(0, asc.length - cap)) { byText.delete(old.text); keys.delete(old.text.replace(/\n/g, "")); } }
    hold = { byText, keys, asc };
  }
  gc(); gc();
  const m1 = process.memoryUsage();
  const mb = (x) => Math.round(x / 1048576);
  emit({ probe: "P2", label, phase: "mem", fmt: a.fmt, rss_before_mb: mb(m0.rss), rss_after_mb: mb(m1.rss), rss_delta_mb: mb(m1.rss - m0.rss), heap_delta_mb: mb(m1.heapUsed - m0.heapUsed), external_delta_mb: mb(m1.external - m0.external), arraybuf_delta_mb: mb(m1.arrayBuffers - m0.arrayBuffers), cache_bytes: sizeOf(F.compact) });
  void hold;
}
