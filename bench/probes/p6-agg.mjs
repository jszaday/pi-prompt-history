// Aggregate P6 JSONL: node p6-agg.mjs --file F
import { readFileSync } from "node:fs";
import { args, summarize } from "./lib.mjs";
const a = args();
const rows = readFileSync(a.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
console.log(JSON.stringify(rows.find((r) => r.phase === "build"), (k, v) => (k === "probe" || k === "load1" ? undefined : v)));
const g = new Map();
for (const r of rows.filter((r) => r.phase === "query")) { const k = r.cls + " | " + r.L; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
const f = (x) => (x === null || x === undefined ? "-" : (100 * x).toFixed(1) + "%");
console.log("| class | L | Bloom pruned files: median (min-max, IQR) | Bloom pruned bytes median | ideal pruned files median | Bloom FP rate median | char-set pruned files median | n |");
console.log("|---|---|---|---|---|---|---|---|");
for (const [k, rs] of g) {
  const s = summarize(rs.map((r) => r.pruned_frac));
  const med = (key) => { const v = rs.map((r) => r[key]).filter((x) => x !== null && x !== undefined); return v.length ? summarize(v).median : null; };
  console.log("| " + k + " | " + f(s.median) + " (" + f(s.min) + "-" + f(s.max) + ", " + f(s.iqr) + ") | " + f(med("pruned_bytes_frac")) + " | " + f(med("ideal_pruned_frac")) + " | " + f(med("fp_rate")) + " | " + f(med("charset_pruned_frac")) + " | " + s.n + " |");
}
