// Corpus shape of a pi sessions directory: counts and distributions only. Never prints or stores text,
// file names or paths of the corpus. Uses the extension's own extraction (f799c67 core, extracted verbatim).
// usage: node shape.ts <sessionsRoot> <coreModule> <out.json> [profileOut.json]
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize, table101 } from "./stats.ts";

const [root, corePath, outPath, profilePath] = process.argv.slice(2);
const core = await import(corePath);
const NOW = Date.now();
const DAY = 86_400_000;

const dirs = new Map<string, string[]>();
const walk = (d: string, depth: number) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p, depth + 1);
    else if (e.name.endsWith(".jsonl")) { (dirs.get(d) ?? dirs.set(d, []).get(d)!).push(p); }
  }
};
walk(root, 0);

type Cls = { count: number; bytes: number; sizes: number[] };
const classes = new Map<string, Cls>();
const combos = new Map<string, Map<string, number>>(); // class -> content block signature -> count
const fileRows: { size: number; lines: number; prompts: number; userLines: number; mtime: number }[] = [];
const promptLens: number[] = [];
const promptFormCounts = { string: 0, arrayOfBlocks: 0 };
const promptBlockCounts: number[] = [];
const seenTrim = new Map<string, number>();
const seenKey = new Set<string>();
let lines = 0, bytes = 0, promptLineBytes = 0, prefilterHits = 0, prefilterFalse = 0, parseFail = 0, promptsTotal = 0, emptyLines = 0, fileNameMatch = 0;
const idLens: number[] = []; let idHex = 0, idN = 0;
const growthBytes = new Map<number, number>(), growthPrompts = new Map<number, number>();
let minTs = Infinity, maxTs = 0;
const tsFmtOk = { iso: 0, other: 0 };
const byDay = (ts: number) => Math.floor((NOW - ts) / DAY);

for (const [, files] of dirs) {
  for (const f of files) {
    const st = statSync(f);
    if (/^\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{8,40}\.jsonl$/.test(f.slice(f.lastIndexOf("/") + 1))) fileNameMatch++;
    const text = readFileSync(f, "utf8");
    let fl = 0, fp = 0, fu = 0, fileLastTs = 0;
    for (const line of text.split("\n")) {
      if (!line) { emptyLines++; continue; }
      const lb = Buffer.byteLength(line) + 1;
      fl++; lines++; bytes += lb;
      let o: any;
      try { o = JSON.parse(line); } catch { parseFail++; continue; }
      const cls = o.type === "message" ? "message:" + (o.message?.role ?? "?") : String(o.type);
      const c = classes.get(cls) ?? classes.set(cls, { count: 0, bytes: 0, sizes: [] }).get(cls)!;
      c.count++; c.bytes += lb; c.sizes.push(lb);
      const content = o.message?.content;
      const sig = typeof content === "string" ? "string" : Array.isArray(content) ? content.map((b: any) => b?.type ?? "?").join(",") : o.type === "custom_message" ? typeof o.content : "none";
      const cm = combos.get(cls) ?? combos.set(cls, new Map()).get(cls)!;
      cm.set(sig, (cm.get(sig) ?? 0) + 1);
      if (typeof o.id === "string") { idLens.push(o.id.length); idN++; if (/^[0-9a-f]+$/.test(o.id)) idHex++; }
      let ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : 0;
      if (typeof o.timestamp === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(o.timestamp)) tsFmtOk.iso++; else tsFmtOk.other++;
      if (ts > 0) { minTs = Math.min(minTs, ts); maxTs = Math.max(maxTs, ts); fileLastTs = Math.max(fileLastTs, ts); const d = byDay(ts); if (d >= 0 && d < 30) growthBytes.set(d, (growthBytes.get(d) ?? 0) + lb); }
      if (line.includes('"role":"user"')) {
        prefilterHits++;
        const p = core.extractUserPrompt(o);
        if (!p) { prefilterFalse++; continue; }
        fp++; promptsTotal++; fu++; promptLineBytes += lb;
        promptLens.push(p.text.length);
        if (typeof content === "string") promptFormCounts.string++; else { promptFormCounts.arrayOfBlocks++; promptBlockCounts.push(Array.isArray(content) ? content.length : 0); }
        const t = p.text; seenTrim.set(t, Math.max(seenTrim.get(t) ?? 0, p.timestamp));
        seenKey.add(core.dedupeKey(t));
        if (p.timestamp > 0) { const d = byDay(p.timestamp); if (d >= 0 && d < 30) growthPrompts.set(d, (growthPrompts.get(d) ?? 0) + 1); }
      }
    }
    fileRows.push({ size: st.size, lines: fl, prompts: fp, userLines: fu, mtime: st.mtimeMs });
  }
}

const sizes = fileRows.map((r) => r.size);
const sortedIdx = fileRows.map((_, i) => i).sort((a, b) => fileRows[a].size - fileRows[b].size);
// prompts-per-file by file-size decile (joint distribution for the generator)
const deciles: any[] = [];
for (let d = 0; d < 10; d++) {
  const sl = sortedIdx.slice(Math.floor((d * sortedIdx.length) / 10), Math.floor(((d + 1) * sortedIdx.length) / 10));
  deciles.push({ sizeMin: fileRows[sl[0]].size, sizeMax: fileRows[sl[sl.length - 1]].size, promptsPerFile: table101(sl.map((i) => fileRows[i].prompts)), n: sl.length });
}
const classOut: any = {};
for (const [k, c] of [...classes].sort()) classOut[k] = { count: c.count, bytes: c.bytes, byteShare: c.bytes / bytes, lineBytes: summarize(c.sizes), lineBytesTable: table101(c.sizes) };
const comboOut: any = {};
for (const [k, m] of combos) comboOut[k] = Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, 12));
const growth = (m: Map<number, number>) => Array.from({ length: 30 }, (_, d) => m.get(d) ?? 0);
const mt = fileRows.map((r) => r.mtime);
const filesPerDir = [...dirs.values()].map((v) => v.length);
const uniqueTrim = seenTrim.size;
const shape = {
  generatedFor: "numbers only",
  root: { dirs: dirs.size, filesPerDir: summarize(filesPerDir), fileNameMatchesTimestampUuidPattern: fileNameMatch },
  files: { count: fileRows.length, bytes, bytesSizeSummary: summarize(sizes), linesPerFile: summarize(fileRows.map((r) => r.lines)), promptsPerFile: summarize(fileRows.map((r) => r.prompts)), filesWithZeroPrompts: fileRows.filter((r) => r.prompts === 0).length, modifiedLast24h: mt.filter((m) => NOW - m < DAY).length, modifiedLast7d: mt.filter((m) => NOW - m < 7 * DAY).length, modifiedLast30d: mt.filter((m) => NOW - m < 30 * DAY).length },
  lines: { total: lines, emptyLines, parseFail, bytesPerLine: bytes / lines },
  entryClasses: classOut,
  contentBlockSignatures: comboOut,
  prompts: { extracted: promptsTotal, uniqueAfterTrimDedupe: uniqueTrim, uniqueByDedupeKey: seenKey.size, duplicateShare: 1 - uniqueTrim / Math.max(1, promptsTotal), storeSizeAfterCap10000: Math.min(10000, uniqueTrim), prefilterHits, prefilterFalsePositives: prefilterFalse, lengthChars: summarize(promptLens), lengthTable: table101(promptLens), form: promptFormCounts, blocksPerArrayPrompt: summarize(promptBlockCounts), userPromptLineBytes: promptLineBytes, userPromptLineByteShare: promptLineBytes / bytes, nonPromptByteShare: 1 - promptLineBytes / bytes, promptTextChars: promptLens.reduce((a, b) => a + b, 0) },
  fileSizeTable: table101(sizes),
  promptsByFileSizeDecile: deciles,
  ids: { idLength: summarize(idLens), idHexShare: idN ? idHex / idN : 0 },
  timestamps: { isoMsZ: tsFmtOk.iso, other: tsFmtOk.other, spanDays: (maxTs - minTs) / DAY, oldestDaysAgo: (NOW - minTs) / DAY, newestDaysAgo: (NOW - maxTs) / DAY },
  growthLast30DaysBytesByDaysAgo: growth(growthBytes),
  growthLast30DaysPromptsByDaysAgo: growth(growthPrompts),
  growthLast30Totals: { bytes: [...growthBytes.values()].reduce((a, b) => a + b, 0), prompts: [...growthPrompts.values()].reduce((a, b) => a + b, 0) },
};
writeFileSync(outPath, JSON.stringify(shape, null, 1));
if (profilePath) writeFileSync(profilePath, JSON.stringify({ note: "numbers only; derived from shape", fileSizeTable: shape.fileSizeTable, promptsByFileSizeDecile: deciles, classes: Object.fromEntries(Object.entries(classOut).map(([k, v]: any) => [k, { count: v.count, byteShare: v.byteShare, lineBytesTable: v.lineBytesTable }])), contentBlockSignatures: comboOut, promptLengthTable: shape.prompts.lengthTable, promptForm: promptFormCounts, blocksPerArrayPrompt: shape.prompts.blocksPerArrayPrompt, duplicateShare: shape.prompts.duplicateShare, dirs: shape.root.dirs, filesPerDirTable: table101(filesPerDir), spanDays: shape.timestamps.spanDays, idLength: shape.ids.idLength.p50 }, null, 1));
console.log("done files=" + fileRows.length);
