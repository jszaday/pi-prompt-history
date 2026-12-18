// Aggregates results/*.jsonl into the tables of docs/design-search-index.md (numbers only).
// usage: node report.ts <resultsDir> > tables.md
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repeats } from "./stats.ts";

const dir = process.argv[2];
const rows: any[] = [];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl") && !f.startsWith("discarded"))) for (const l of readFileSync(join(dir, f), "utf8").split("\n")) if (l) rows.push(JSON.parse(l));
// A run is contaminated when the 1-minute load at its start exceeded MAXLOAD (0.8 per CPU on 10 CPUs); such runs are
// excluded from every median and counted in the cell ("excl").
const MAXLOAD = 8;
for (const r of rows) r.contaminated = r.load1 > MAXLOAD;
const by = new Map<string, any[]>();
for (const r of rows) (by.get(r.label) ?? by.set(r.label, []).get(r.label)!).push(r);
const f0 = (x: number) => (x >= 100 ? x.toFixed(0) : x.toFixed(1));
const cell = (label: string, pick: (r: any) => number, unit = 1) => {
  const rs = by.get(label); if (!rs) return "not run";
  const ok = rs.filter((r) => r.result && !r.timedOut && !r.contaminated);
  const dnf = rs.filter((r) => !r.result || r.timedOut).length;
  const excl = rs.filter((r) => r.contaminated).length;
  if (!ok.length) return dnf ? "DNF (" + dnf + " timed out)" : "contaminated, not run clean (" + excl + " runs excluded, load1 > " + MAXLOAD + ")";
  const s = repeats(ok.map((r) => pick(r.result) / unit));
  return f0(s.median) + " (" + f0(s.min) + "-" + f0(s.max) + ", IQR " + f0(s.iqr) + ", n=" + s.n + (dnf ? ", " + dnf + " DNF" : "") + (excl ? ", " + excl + " excl" : "") + ")";
};
const corpora = [["real", "real"], ["synth1x", "synthetic 1x"], ["synth8g", "synthetic 8.2 GB"]] as const;
const revs = [["b5a4600", "b5a4600 (sync at session_start)"], ["848e078", "848e078 (lazy, sync on first use)"], ["f799c67", "f799c67 (async, live results)"]] as const;
const MB = 1048576;
const tbl = (title: string, pick: (r: any) => number, unit = 1, only?: string) => {
  let s = "**" + title + "**\n\n| revision | " + corpora.map((c) => c[1]).join(" | ") + " |\n|---|" + corpora.map(() => "---").join("|") + "|\n";
  for (const [rv, name] of revs) { if (only && rv !== only) continue; s += "| " + name + " | " + corpora.map(([c]) => cell(rv + "/" + c, pick, unit)).join(" | ") + " |\n"; }
  return s + "\n";
};
const loadavg = (label: string) => { const rs = by.get(label); if (!rs) return "-"; const v = rs.map((r) => r.load1); const s = repeats(v); return s.median.toFixed(1) + " (" + s.min.toFixed(1) + "-" + s.max.toFixed(1) + ")"; };
let o = "";
o += tbl("Build the store: wall time, ms (median (min-max, IQR, n); load until the store is complete)", (r) => r.loadMs);
o += tbl("Time to first search result, ms (sync revisions: equals the full load; f799c67: first live notification with at least one entry)", (r) => r.firstResultMs);
o += tbl("Longest event-loop stall during the load, ms (sync revisions: the whole load; f799c67: monitorEventLoopDelay max, 1 ms resolution)", (r) => r.stallMs);
o += tbl("Peak RSS of the process, MB (maxRSS)", (r) => r.maxRss, MB);
o += tbl("Heap growth at end of load, MB (heapUsed after minus before, no forced gc)", (r) => r.heapDeltaEnd, MB);
o += "**Phase split of the load (phases harness, f799c67 helper functions, sync reads), ms**\n\n| corpus | walk | read | split + prefilter | JSON.parse | extract + add | total | n |\n|---|---|---|---|---|---|---|---|\n";
for (const [c, name] of corpora) {
  const rs = by.get("phases/" + c); if (!rs) { o += "| " + name + " | not run |||||||\n"; continue; }
  const ok = rs.filter((r) => r.result && !r.timedOut && !r.contaminated); if (!ok.length) { o += "| " + name + " | contaminated, not run clean |||||||\n"; continue; } const m = (k: string) => f0(repeats(ok.map((r) => r.result[k])).median);
  const tot = repeats(ok.map((r) => r.result.totalMs));
  o += "| " + name + " | " + ["walk", "read", "split", "parse", "extract"].map(m).join(" | ") + " | " + f0(tot.median) + " (" + f0(tot.min) + "-" + f0(tot.max) + ", IQR " + f0(tot.iqr) + ") | " + ok.length + (ok.some((r) => r.result.partial) ? " (partial: budget hit)" : "") + " |\n";
}
o += "\n**Warm-start costs, ms**\n\n| corpus | readdir walk | fs.stat of every file | read last 1% of every file |\n|---|---|---|---|\n";
for (const [c, name] of corpora) o += "| " + name + " | " + cell("stat/" + c, (r) => r.walkMs) + " | " + cell("stat/" + c, (r) => r.statMs) + " | " + cell("tail/" + c, (r) => r.tailMs) + " |\n";
o += "\n**1-minute load average at the start of each run, median (min-max)**\n\n| label | load1 |\n|---|---|\n";
for (const k of [...by.keys()].sort()) o += "| " + k + " | " + loadavg(k) + " |\n";
console.log(o);
