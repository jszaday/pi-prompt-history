// Aggregate JSONL result files into markdown tables.
// Usage: node agg.mjs --files a.jsonl,b.jsonl --by mode,label --val ms [--unit ms]
import { readFileSync } from "node:fs";
import { args, summarize } from "./lib.mjs";
const a = args();
const by = (a.by ?? "mode").split(",");
const val = a.val ?? "ms";
const groups = new Map();
for (const f of a.files.split(",")) {
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (o.warmup || o[val] === undefined || o[val] === null) continue;
    const k = by.map((b) => o[b]).join(" | ");
    if (!groups.has(k)) groups.set(k, { xs: [], loads: [] });
    groups.get(k).xs.push(o[val]);
    groups.get(k).loads.push(o.load1 ?? 0);
  }
}
const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2));
console.log("| " + by.join(" | ") + " | median | min | max | IQR | p99 | n | load1 (mean) |");
console.log("|" + by.map(() => "---").join("|") + "|---|---|---|---|---|---|---|");
for (const [k, g] of groups) {
  const s = summarize(g.xs);
  const l = g.loads.reduce((x, y) => x + y, 0) / g.loads.length;
  console.log("| " + k + " | " + [f(s.median), f(s.min), f(s.max), f(s.iqr), f(s.p99), s.n, l.toFixed(1)].join(" | ") + " |");
}
