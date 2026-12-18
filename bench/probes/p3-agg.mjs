// Aggregate P3 JSONL: node p3-agg.mjs --file F [--byk]
import { readFileSync } from "node:fs";
import { args, summarize } from "./lib.mjs";
const a = args();
const rows = readFileSync(a.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
for (const r of rows.filter((r) => r.phase === "setup" || r.phase === "build")) console.log("-", JSON.stringify({ ...r, probe: undefined, load1: undefined }));
const errs = rows.filter((r) => r.error);
console.log("errors:", errs.length, errs.slice(0, 3).map((e) => e.error + " " + e.method).join("; "));
const kmin = Number(a.kmin ?? 1), kmax = Number(a.kmax ?? 8);
const keys = rows.filter((r) => r.phase === "key" && !r.error && r.k >= kmin && r.k <= kmax);
const g = new Map();
for (const r of keys) {
  const k = [r.method, a.byk ? "k" + r.k : "k1-8", a.cls ? r.cls : "all"].join(" | ");
  if (!g.has(k)) g.set(k, []);
  g.get(k).push(r);
}
const f = (x) => (x === undefined || Number.isNaN(x) ? "-" : x >= 100 ? x.toFixed(0) : x.toFixed(2));
console.log("| method | keys | class | median ms | min | max | IQR | p99 | n | mean match ms | mean sort ms | mean results | mean cands | load1 |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const [k, rs] of g) {
  const s = summarize(rs.map((r) => r.ms));
  const mean = (key) => { const v = rs.map((r) => r[key]).filter((x) => x !== undefined); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : undefined; };
  console.log("| " + k.split(" | ").join(" | ") + " | " + [f(s.median), f(s.min), f(s.max), f(s.iqr), f(s.p99), s.n, f(mean("matchMs")), f(mean("sortMs")), f(mean("results")), f(mean("candidates")), f(mean("load1"))].join(" | ") + " |");
}
