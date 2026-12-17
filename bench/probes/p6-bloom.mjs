// P6: per-file trigram Bloom filters (10 bits/trigram, k=7) for file pruning. Counts only.
// Usage: node p6-bloom.mjs --cache DIR --label L --scale S --queries N
import { args, emit } from "./lib.mjs";
import { loadCompactCache, randomSubstring, rnd } from "./lib2.mjs";
const a = args();
const label = a.label, scale = a.scale;
const files = loadCompactCache(a.cache + "/cache.bin");
const lowered = files.map((f) => f.prompts.map((t) => t.toLowerCase()));
const flat = lowered.flat();
const K = 7, BPT = 10;
const mix = (x) => { x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };
const tri = (c0, c1, c2) => mix(Math.imul(c0, 0x9e3779b1) ^ Math.imul(c1 + 0x7f4a7c15, 0x85ebca6b) ^ Math.imul(c2 + 0x165667b1, 0xc2b2ae35));
const t0 = performance.now();
const filt = [];
let totalBits = 0, distinctTotal = 0;
const maskLo = new Uint32Array(files.length), maskHi = new Uint32Array(files.length);
const bit = (c) => (c >= 97 && c <= 122 ? c - 97 : c >= 48 && c <= 57 ? 26 + c - 48 : 36 + (c % 28));
for (let f = 0; f < files.length; f++) {
  const set = new Set();
  let lo = 0, hi = 0;
  for (const t of lowered[f]) {
    for (let j = 0; j < t.length; j++) {
      const b = bit(t.charCodeAt(j)); if (b < 32) lo |= 1 << b; else hi |= 1 << (b - 32);
      if (j + 2 < t.length) set.add(tri(t.charCodeAt(j), t.charCodeAt(j + 1), t.charCodeAt(j + 2)));
    }
  }
  maskLo[f] = lo; maskHi[f] = hi;
  const m = Math.max(64, set.size * BPT);
  const bits = new Uint8Array((m + 7) >> 3);
  for (const h of set) { const h2 = mix(h ^ 0x5bd1e995) | 1; for (let i = 0; i < K; i++) { const p = ((h + Math.imul(i, h2)) >>> 0) % m; bits[p >> 3] |= 1 << (p & 7); } }
  filt.push({ m, bits });
  totalBits += m; distinctTotal += set.size;
}
emit({ probe: "P6", label, scale, phase: "build", files: files.length, prompts: flat.length, distinct_trigrams_total: distinctTotal, filter_bytes: totalBits >> 3, ms: performance.now() - t0 });
const has = (fl, h) => { const h2 = mix(h ^ 0x5bd1e995) | 1; for (let i = 0; i < K; i++) { const p = ((h + Math.imul(i, h2)) >>> 0) % fl.m; if (!(fl.bits[p >> 3] & (1 << (p & 7)))) return false; } return true; };
const totalBytes = files.reduce((s, f) => s + f.size, 0);
const nQ = Number(a.queries ?? 100);
const classes = ["hit", "miss"];
for (const cls of classes) for (let L = 2; L <= 8; L++) for (let r = 0; r < nQ; r++) {
  let q;
  if (cls === "hit") q = randomSubstring(flat, L);
  else q = Array.from({ length: L }, () => "etaoinshrdlucmfw"[Math.floor(rnd() * 16)]).join("");
  if (!q) continue;
  const qt = [];
  for (let j = 0; j + 2 < q.length; j++) qt.push(tri(q.charCodeAt(j), q.charCodeAt(j + 1), q.charCodeAt(j + 2)));
  let qlo = 0, qhi = 0; for (let j = 0; j < q.length; j++) { const b = bit(q.charCodeAt(j)); if (b < 32) qlo |= 1 << b; else qhi |= 1 << (b - 32); }
  let pass = 0, passBytes = 0, truth = 0, truthBytes = 0, csPass = 0, csBytes = 0, fp = 0;
  for (let f = 0; f < files.length; f++) {
    let exact = false;
    for (const t of lowered[f]) if (t.indexOf(q) >= 0) { exact = true; break; }
    let bp = true;
    for (const h of qt) if (!has(filt[f], h)) { bp = false; break; }
    if (exact && !bp) throw new Error("bloom false negative (bug)");
    if (exact) { truth++; truthBytes += files[f].size; }
    if (bp) { pass++; passBytes += files[f].size; if (!exact) fp++; }
    if ((maskLo[f] & qlo) === qlo && (maskHi[f] & qhi) === qhi) { csPass++; csBytes += files[f].size; }
  }
  const n = files.length;
  emit({ probe: "P6", label, scale, phase: "query", cls, L, files: n,
    pruned_frac: L < 3 ? 0 : 1 - pass / n, pruned_bytes_frac: L < 3 ? 0 : 1 - passBytes / totalBytes,
    ideal_pruned_frac: 1 - truth / n, ideal_pruned_bytes_frac: 1 - truthBytes / totalBytes,
    fp_rate: n - truth > 0 && L >= 3 ? fp / (n - truth) : null,
    charset_pruned_frac: 1 - csPass / n });
}
