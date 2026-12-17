// Counts of non-ASCII characters per file/line (numbers only). Matters because V8 stores a string as two-byte as soon as
// it holds one char above U+00FF, which slows split/includes/parse for the whole file string.
// usage: node wide.ts <root> <out.json>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize, table101 } from "./stats.ts";
const [root, outPath] = process.argv.slice(2);
const files: string[] = [];
const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".jsonl")) files.push(p); } };
walk(root);
let bytes = 0, wideBytes = 0, wideFiles = 0, hiFiles = 0, lines = 0, wideLines = 0, promptLines = 0, widePromptLines = 0, wideChars = 0, hiChars = 0;
const widePerWideFile: number[] = [], wideLinesPerWideFile: number[] = [];
const wideRe = /[^\x00-\xff]/g, hiRe = /[\x80-\xff]/g;
for (const f of files) {
  const t = readFileSync(f, "utf8"); bytes += t.length;
  const w = t.match(wideRe)?.length ?? 0; const h = t.match(hiRe)?.length ?? 0;
  wideChars += w; hiChars += h; if (h) hiFiles++;
  let wl = 0;
  for (const l of t.split("\n")) { if (!l) continue; lines++; const isP = l.includes('"role":"user"'); if (isP) promptLines++; const has = /[^\x00-\xff]/.test(l); if (has) { wideLines++; wl++; if (isP) widePromptLines++; } }
  if (w) { wideFiles++; wideBytes += t.length; widePerWideFile.push(w); wideLinesPerWideFile.push(wl); }
}
const result = ({ files: files.length, wideFiles, wideFileShare: wideFiles / files.length, wideFileByteShare: wideBytes / bytes, filesWithLatin1High: hiFiles, lines, wideLines, wideLineShare: wideLines / lines, promptLines, widePromptLines, widePromptLineShare: promptLines ? widePromptLines / promptLines : 0, wideCharsTotal: wideChars, latin1HighChars: hiChars, wideCharsPerWideFile: summarize(widePerWideFile), wideCharsPerWideFileTable: table101(widePerWideFile), wideLinesPerWideFile: summarize(wideLinesPerWideFile), wideLinesPerWideFileTable: table101(wideLinesPerWideFile) });
writeFileSync(outPath, JSON.stringify(result, null, 1));
// optional: merge the numbers the generator needs into a profile.json
const profilePath = process.argv[4];
if (profilePath) {
  const prof = JSON.parse(readFileSync(profilePath, "utf8"));
  prof.wide = { fileShare: result.wideFileShare, linesPerWideFileTable: result.wideLinesPerWideFileTable, charsPerWideLine: wideChars / Math.max(1, wideLines), promptLineShare: result.widePromptLineShare, latin1HighPerWideChar: hiChars / Math.max(1, wideChars) };
  writeFileSync(profilePath, JSON.stringify(prof, null, 1));
}
