// Counts-only shape of a session corpus: files, sizes, prompt counts and prompt length quantiles. Output: JSON.
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { collectFiles, extractBytes, quantile, args } from "./lib.mjs";
const a = args();
const files = collectFiles(a.dir);
const sizes = files.map((f) => statSync(f).size).sort((x, y) => x - y);
const lens = [];
const perFile = [];
let hits = 0;
for (const f of files) {
  const buf = await readFile(f);
  let n = 0;
  const r = extractBytes(buf, (t) => { lens.push(t.length); n++; });
  hits += r.hits;
  perFile.push(n);
}
lens.sort((x, y) => x - y);
perFile.sort((x, y) => x - y);
const qs = (s) => Object.fromEntries([0, 0.5, 0.9, 0.99, 1].map((q) => ["q" + q, quantile(s, q)]));
console.log(JSON.stringify({
  files: files.length, bytes: sizes.reduce((x, y) => x + y, 0), sizeQ: qs(sizes),
  markerHits: hits, prompts: lens.length, totalChars: lens.reduce((x, y) => x + y, 0),
  lenQ: qs(lens), promptsPerFileQ: qs(perFile), filesWithZeroPrompts: perFile.filter((n) => n === 0).length,
  lens: a.lens ? lens : undefined,
}));
