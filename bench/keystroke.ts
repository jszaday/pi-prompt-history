// Per-keystroke search probe (#28). One fresh process per run; prints one JSON line of numbers, never text.
// usage: node --expose-gc bench/keystroke.ts <sessionsRoot> [passes=7] [tile]
//   `tile` re-adds the loaded prompts, each with a unique prefix, until the store holds 10,000 (for a small real corpus).
// A pass types each phrase one character at a time (each prefix is one keystroke, 99 in all for the five phrases below) through
// `foldedFilter` over `store.searchEntriesDescending()`, as the overlay does. The stages are timed by a copy of
// the filter's loop: match loop, sort, result map; `rows` is the overlay's per-row work for the 10 rows it draws.
import { performance } from "node:perf_hooks";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { foldedFilter, foldedMatch, fold } from "../extensions/fold-match.ts";
import { buildStore } from "../extensions/session-history.ts";

const [root, passesArg, tile] = process.argv.slice(2);
if (!root) throw new Error("usage: node --expose-gc bench/keystroke.ts <sessionsRoot> [passes] [tile]");
const passes = Number(passesArg ?? 7);
const store = buildStore(root, () => {});
await store.load();
let entries = store.searchEntriesDescending();
if (tile) {
  const base = entries.slice();
  const out = [];
  for (let i = 0; out.length < 10_000; i++) {
    const text = `#${i} ` + base[i % base.length]!.text;
    out.push({ text, timestamp: i, folded: fold(text) });
  }
  entries = out;
}
// Phrases of ordinary lowercase words, one with rare letters, one that matches nothing.
const phrases = ["refactor the parser", "why does this test fail", "explain the quick brown fox", "zq jx kv", "update changelog entry"];
const queries: string[] = [];
for (const p of phrases) for (let i = 1; i <= p.length; i++) queries.push(p.slice(0, i));

function stages(items: typeof entries, query: string) {
  const t0 = performance.now();
  const tokens = query.trim().split(/[\s/]+/).filter((t) => t.length > 0);
  const results: { item: (typeof items)[number]; totalScore: number }[] = [];
  for (const item of items) {
    let totalScore = 0;
    let all = true;
    for (const token of tokens) {
      const m = foldedMatch(token, item.folded);
      if (m.matches) totalScore += m.score;
      else { all = false; break; }
    }
    if (all) results.push({ item, totalScore });
  }
  const t1 = performance.now();
  results.sort((a, b) => a.totalScore - b.totalScore);
  const t2 = performance.now();
  const out = results.map((r) => r.item);
  const t3 = performance.now();
  for (let i = 0; i < Math.min(10, out.length); i++) truncateToWidth(out[i]!.text.replace(/\n/g, " "), 100, "…");
  const t4 = performance.now();
  return { match: t1 - t0, sort: t2 - t1, map: t3 - t2, rows: t4 - t3, hits: out.length };
}

const total: number[] = [];
const parts = { match: [] as number[], sort: [] as number[], map: [] as number[], rows: [] as number[] };
const passMedians: number[] = [];
let hitsSum = 0;
globalThis.gc?.();
for (let pass = 0; pass < passes + 1; pass++) {
  const times: number[] = [];
  for (const q of queries) {
    const t = performance.now();
    const r = foldedFilter(entries, q);
    const dt = performance.now() - t;
    hitsSum += r.length;
    const s = stages(entries, q);
    if (pass === 0) continue; // warm-up pass: JIT and cache state, not reported
    times.push(dt);
    parts.match.push(s.match); parts.sort.push(s.sort); parts.map.push(s.map); parts.rows.push(s.rows);
  }
  if (pass > 0) { total.push(...times); passMedians.push(med(times)); }
}
function med(a: number[]) { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]!; }
function q(a: number[], p: number) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; }
const chars = entries.reduce((n, e) => n + e.text.length, 0);
console.log(JSON.stringify({
  node: process.version, prompts: entries.length, chars, keystrokes: queries.length, passes,
  medianMs: med(total), p90Ms: q(total, 0.9), maxMs: Math.max(...total), passMedianMinMs: Math.min(...passMedians), passMedianMaxMs: Math.max(...passMedians),
  stageMedianMs: { match: med(parts.match), sort: med(parts.sort), map: med(parts.map), rows: med(parts.rows) }, hitsSum,
}));
