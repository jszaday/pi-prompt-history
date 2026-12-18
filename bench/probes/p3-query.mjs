// P3: per-keystroke query speed. See docs/design-search-index.md, section 8, for run commands.
// --scale 1x|8geq|100x  --source synth|real  --methods A,A0,B,C  --queries N  --label L  --lens FILE(json array of prompt lengths)
import { readFileSync } from "node:fs";
import { collectFiles, extractBytes, fuzzyFilterTimed, fuzzyScore, args, emit, summarize } from "./lib.mjs";
import { readFile } from "node:fs/promises";

const a = args();
const methods = (a.methods ?? "A,A0,B,C").split(",");
const nQueries = Number(a.queries ?? 20);
const lens0 = JSON.parse(readFileSync(a.lens, "utf8"));
const REAL_PROMPTS = lens0.length;
const factor = { "1x": 1, "8geq": a.factor8 ? Number(a.factor8) : 8.2e9 / 289177598, "100x": 100 }[a.scale];
const M = Math.round(REAL_PROMPTS * factor);
const label = a.label;

let s = 12345;
const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

// ---- data ----
let texts = []; // original or lowered per method needs
const needOriginal = methods.includes("A");
const needLower = methods.some((m) => m !== "A");
function synthPool(bytes) {
  const letters = "etaoinshrdlucmfwypvbgkjqxz";
  const w = [12.7, 9.1, 8.2, 7.5, 7.0, 6.7, 6.3, 6.1, 6.0, 4.3, 4.0, 2.8, 2.8, 2.4, 2.2, 2.4, 2.0, 1.9, 1.0, 1.5, 2.0, 0.8, 0.15, 0.1, 0.15, 0.07];
  const cum = []; let c = 0; for (const x of w) cum.push((c += x));
  const pick = () => { const r = rnd() * c; let i = 0; while (cum[i] < r) i++; return letters[i]; };
  const vocab = Array.from({ length: 30000 }, () => { const n = 1 + Math.floor(-Math.log(1 - rnd()) * 4.5); return Array.from({ length: n }, pick).join(""); });
  const zipf = () => vocab[Math.min(vocab.length - 1, Math.floor(Math.pow(vocab.length, rnd()) - 1))];
  const punct = [".", ",", ";", ":", "(", ")", "/", "_", "-", "=", "{", "}", "[", "]", '"', "'", "#"];
  const buf = Buffer.alloc(bytes);
  let o = 0;
  while (o < bytes - 64) {
    const r = rnd();
    let tok;
    if (r < 0.80) tok = zipf(); else if (r < 0.88) tok = String(Math.floor(rnd() * 100000)); else if (r < 0.95) tok = punct[Math.floor(rnd() * punct.length)] + zipf(); else tok = zipf() + "\n";
    if (rnd() < 0.08) tok = tok[0].toUpperCase() + tok.slice(1);
    o += buf.write(tok + " ", o, "latin1");
  }
  return buf.subarray(0, o);
}
const t0 = performance.now();
if (a.source === "real") {
  const real = [];
  for (const f of collectFiles(a.dir)) extractBytes(await readFile(f), (t) => real.push(t));
  for (let i = 0; i < M; i++) {
    const src = real[i % real.length];
    texts.push(Buffer.from(src).toString("utf8")); // fresh string per copy
  }
  if (!needOriginal) texts = texts.map((t) => t.toLowerCase());
} else {
  const pool = synthPool(Math.min(64 * 1048576, 8 * Math.max(...lens0)) + 1048576);
  const poolLower = Buffer.from(pool.toString("latin1").toLowerCase(), "latin1");
  const src = needOriginal ? pool : poolLower;
  for (let i = 0; i < M; i++) {
    const len = lens0[Math.floor(rnd() * lens0.length)];
    const off = Math.floor(rnd() * Math.max(1, src.length - len));
    texts.push(src.latin1Slice(off, Math.min(src.length, off + len)));
  }
}
const totalChars = texts.reduce((x, t) => x + t.length, 0);
emit({ probe: "P3", label, phase: "setup", scale: a.scale, source: a.source ?? "synth", prompts: M, chars: totalChars, ms: performance.now() - t0, methods: methods.join("+") });

// pre-lowered text for A0/B/C (texts is already lowered if !needOriginal)
let lower = needOriginal ? null : texts;
if (needOriginal && needLower) {
  const t = performance.now();
  lower = texts.map((x) => x.toLowerCase());
  emit({ probe: "P3", label, phase: "build", what: "lower-all", ms: performance.now() - t });
}

// ---- queries ----
function pickQuery(cls) {
  const src = lower ?? texts.map((x) => x.toLowerCase());
  if (cls === "miss") return Array.from({ length: 8 }, () => "etaoinshrdlucmfw"[Math.floor(rnd() * 16)]).join("");
  if (cls === "rare") return Array.from({ length: 8 }, (_, i) => (i % 3 === 1 ? "qzxj"[Math.floor(rnd() * 4)] : "etaoinsh"[Math.floor(rnd() * 8)])).join("");
  for (let tries = 0; tries < 200; tries++) {
    const t = src[Math.floor(rnd() * src.length)];
    if (t.length < 12) continue;
    const p = Math.floor(rnd() * (t.length - 8));
    const q = t.slice(p, p + 8);
    if (!/\s/.test(q)) return q;
  }
  return "function";
}
const queries = [];
for (const cls of ["hit", "miss", "rare"]) for (let i = 0; i < nQueries; i++) queries.push({ cls, q: pickQuery(cls) });

// ---- method implementations over lowered texts ----
const BIT = (() => { const t = new Int8Array(65536).fill(-1); return t; })();
function bit(c) { // 64 buckets: a-z, 0-9, 28 hashed others
  if (c >= 97 && c <= 122) return c - 97;
  if (c >= 48 && c <= 57) return 26 + c - 48;
  return 36 + (c % 28);
}
let maskLo, maskHi;
function buildMasks() {
  const t = performance.now();
  maskLo = new Uint32Array(lower.length); maskHi = new Uint32Array(lower.length);
  for (let i = 0; i < lower.length; i++) {
    const x = lower[i]; let lo = 0, hi = 0;
    for (let j = 0; j < x.length; j++) { const b = bit(x.charCodeAt(j)); if (b < 32) lo |= 1 << b; else hi |= 1 << (b - 32); if (lo === -1 && hi === -1) break; }
    maskLo[i] = lo; maskHi[i] = hi;
  }
  emit({ probe: "P3", label, phase: "build", what: "bitmap", ms: performance.now() - t, bytes: maskLo.byteLength * 2 });
}
const queryMask = (tokens) => { let lo = 0, hi = 0; for (const tk of tokens) for (let j = 0; j < tk.length; j++) { const b = bit(tk.charCodeAt(j)); if (b < 32) lo |= 1 << b; else hi |= 1 << (b - 32); } return [lo, hi]; };

function scoreIdx(cands, tokens) { // cands: array of indexes into lower; same scoring as fuzzyFilterTimed
  const res = [];
  for (let n = 0; n < cands.length; n++) {
    const i = cands[n]; const tx = lower[i]; let total = 0, ok = true;
    for (const tk of tokens) { const sc = fuzzyScore(tk, tx); if (sc === null) { ok = false; break; } total += sc; }
    if (ok) res.push({ i, s: total });
  }
  return res;
}
const tok = (q) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
const allIdx = (n) => { const x = new Uint32Array(n); for (let i = 0; i < n; i++) x[i] = i; return x; };

// ---- trigram index (hashed to 17 bits, substring semantics) ----
let tri;
const H = (a, b, c) => (((a & 127) << 10) ^ ((b & 127) << 5) ^ (c & 127));
function buildTrigram() {
  const t = performance.now();
  const NB = 1 << 17; const count = new Uint32Array(NB + 1); const last = new Int32Array(NB).fill(-1);
  let total = 0;
  for (let d = 0; d < lower.length; d++) {
    const x = lower[d]; for (let j = 0; j + 2 < x.length; j++) { const h = H(x.charCodeAt(j), x.charCodeAt(j + 1), x.charCodeAt(j + 2)); if (last[h] !== d) { last[h] = d; count[h + 1]++; total++; } }
  }
  if (total > 1.8e9) { emit({ probe: "P3", label, phase: "build", what: "trigram", skipped: "postings " + total + " exceed 1.8e9 cap" }); return; }
  const start = new Uint32Array(NB + 1); for (let h = 0; h < NB; h++) start[h + 1] = start[h] + count[h + 1];
  const fill = start.slice(0, NB); const post = new Uint32Array(total); last.fill(-1);
  for (let d = 0; d < lower.length; d++) {
    const x = lower[d]; for (let j = 0; j + 2 < x.length; j++) { const h = H(x.charCodeAt(j), x.charCodeAt(j + 1), x.charCodeAt(j + 2)); if (last[h] !== d) { last[h] = d; post[fill[h]++] = d; } }
  }
  tri = { start, post };
  emit({ probe: "P3", label, phase: "build", what: "trigram", ms: performance.now() - t, bytes: post.byteLength + start.byteLength, postings: total });
}
function triQuery(q, pool) { // returns candidate doc ids verified by indexOf, ascending
  if (q.length < 3) return null;
  const hs = new Set(); for (let j = 0; j + 2 < q.length; j++) hs.add(H(q.charCodeAt(j), q.charCodeAt(j + 1), q.charCodeAt(j + 2)));
  const lists = [...hs].map((h) => tri.post.subarray(tri.start[h], tri.start[h + 1])).sort((x, y) => x.length - y.length);
  let cand = lists[0];
  for (let k = 1; k < lists.length && cand.length; k++) {
    const l = lists[k]; const out = [];
    let p = 0;
    for (let n = 0; n < cand.length; n++) { const d = cand[n]; while (p < l.length && l[p] < d) p++; if (p < l.length && l[p] === d) out.push(d); }
    cand = Uint32Array.from(out);
  }
  const res = [];
  for (let n = 0; n < cand.length; n++) if (lower[cand[n]].indexOf(q) >= 0) res.push(cand[n]);
  return res;
}

if (methods.includes("B")) buildMasks();
if (methods.includes("C")) buildTrigram();

// ---- run ----
const key = (r) => r.map((x) => x.i).join(",");
function keystrokes(cls, q, onSample) {
  let prevA = null, prevA0 = null, prevB = null, prevC = null, prevAr = null;
  for (let k = 1; k <= q.length; k++) {
    const qq = q.slice(0, k);
    const tokens = tok(qq);
    const base = { probe: "P3", label, phase: "key", scale: a.scale, cls, k };
    let refKey;
    if (methods.includes("A")) {
      const r = fuzzyFilterTimed(texts, qq, (x) => x);
      onSample({ ...base, method: "A", ms: r.matchMs + r.sortMs, matchMs: r.matchMs, sortMs: r.sortMs, results: r.items.length });
      // A + reuse: filter the previous result set (an extended query can only shrink it)
      const t = performance.now();
      const pool = prevAr ?? texts;
      const rr = fuzzyFilterTimed(pool, qq, (x) => x);
      onSample({ ...base, method: "A-reuse", ms: performance.now() - t, matchMs: rr.matchMs, sortMs: rr.sortMs, results: rr.items.length });
      prevAr = rr.items;
    }
    if (methods.includes("A0")) {
      const t = performance.now();
      const res = scoreIdx(allIdx(lower.length), tokens); const t1 = performance.now(); res.sort((x, y) => x.s - y.s); const t2 = performance.now();
      onSample({ ...base, method: "A0", ms: t2 - t, matchMs: t1 - t, sortMs: t2 - t1, results: res.length });
      refKey = res; 
      const ta = performance.now();
      const cands = prevA0 ? prevA0.map((x) => x.i).sort((p, q) => p - q) : allIdx(lower.length); // index order keeps tie order equal to the full scan
      const rr = scoreIdx(cands, tokens); const tb = performance.now(); rr.sort((x, y) => x.s - y.s); const tc = performance.now();
      onSample({ ...base, method: "A0-reuse", ms: tc - ta, matchMs: tb - ta, sortMs: tc - tb, results: rr.length });
      if (key(rr) !== key(res)) onSample({ ...base, method: "A0-reuse", error: "reuse result differs from full" });
      prevA0 = rr;
    }
    if (methods.includes("B")) {
      const t = performance.now();
      const [ql, qh] = queryMask(tokens);
      const c = []; for (let i = 0; i < maskLo.length; i++) if ((maskLo[i] & ql) === ql && (maskHi[i] & qh) === qh) c.push(i);
      const t1 = performance.now();
      const res = scoreIdx(c, tokens); const t2 = performance.now(); res.sort((x, y) => x.s - y.s); const t3 = performance.now();
      onSample({ ...base, method: "B", ms: t3 - t, maskMs: t1 - t, matchMs: t2 - t1, sortMs: t3 - t2, candidates: c.length, results: res.length });
      if (methods.includes("A0") && key(res) !== key(refKey)) onSample({ ...base, method: "B", error: "bitmap result differs from linear" });
      const ta = performance.now();
      const pc = prevB ? prevB.map((x) => x.i).sort((p, q) => p - q).filter((i) => (maskLo[i] & ql) === ql && (maskHi[i] & qh) === qh) : c;
      const rr = scoreIdx(pc, tokens); rr.sort((x, y) => x.s - y.s);
      onSample({ ...base, method: "B-reuse", ms: performance.now() - ta, results: rr.length });
      if (methods.includes("A0") && key(rr) !== key(refKey)) onSample({ ...base, method: "B-reuse", error: "B reuse result differs from linear" });
      prevB = rr;
    }
    if (methods.includes("C") && tri) {
      const t = performance.now();
      let res = triQuery(qq, null);
      let mode = "index";
      if (res === null) { res = []; for (let i = 0; i < lower.length; i++) if (lower[i].indexOf(qq) >= 0) res.push(i); mode = "scan-fallback"; }
      onSample({ ...base, method: "C", mode, ms: performance.now() - t, results: res.length });
      if (qq.length >= 3 && (k % 3 === 0)) { // oracle check on a sample
        const o = []; for (let i = 0; i < lower.length; i++) if (lower[i].indexOf(qq) >= 0) o.push(i);
        if (o.length !== res.length) onSample({ ...base, method: "C", error: "trigram result differs from indexOf oracle", got: res.length, want: o.length });
      }
      // C + reuse: the previous substring result set filters the extension
      const tr = performance.now();
      const pool = prevC ?? null; let rr;
      if (pool) { rr = []; for (const i of pool) if (lower[i].indexOf(qq) >= 0) rr.push(i); } else rr = res;
      onSample({ ...base, method: "C-reuse", ms: performance.now() - tr, results: rr.length });
      prevC = rr;
    }
  }
}
// warm-up (2 queries, not emitted)
for (const w of queries.slice(0, 2)) keystrokes(w.cls, w.q, () => {});
const samples = [];
for (const { cls, q } of queries) keystrokes(cls, q, (o) => { emit(o); samples.push(o); });
