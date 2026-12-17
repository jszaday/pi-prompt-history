// P1: where the scan cost is. Usage: node p1-scan.mjs --dir D --label L --modes read,readutf8,ext,fullparse,bytepre --repeats N
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { collectFiles, extractBytes, extractUserPrompt, MARKER, args, emit } from "./lib.mjs";
const a = args();
const files = collectFiles(a.dir);
const bytes = files.reduce((s, f) => s + statSync(f).size, 0);
const modes = (a.modes ?? "read,readutf8,ext,fullparse,bytepre").split(",");
const reps = Number(a.repeats ?? 10);

async function run(mode) {
  let hits = 0, prompts = 0, chars = 0;
  for (const f of files) {
    if (mode === "read") { chars += (await readFile(f)).length; continue; }
    if (mode === "bytesearch") { // marker search only, no parse: the floor of the byte prefilter
      const buf = await readFile(f);
      let p = 0;
      for (;;) { const at = buf.indexOf(MARKER, p); if (at < 0) break; hits++; const e = buf.indexOf(10, at); if (e < 0) break; p = e + 1; }
      continue;
    }
    if (mode === "bytepre") {
      const r = extractBytes(await readFile(f), () => {});
      hits += r.hits; prompts += r.prompts; continue;
    }
    const content = await readFile(f, "utf8");
    if (mode === "readutf8") { chars += content.length; continue; }
    for (const line of content.split("\n")) {
      if (mode === "ext" && !line.includes('"role":"user"')) continue;
      if (mode === "fullparse" && !line) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      hits++;
      if (extractUserPrompt(parsed)) prompts++;
    }
  }
  return { hits, prompts, chars };
}

const seen = new Map();
const agree = (key, v, mode) => {
  if (!seen.has(key)) seen.set(key, v);
  else if (seen.get(key) !== v) { emit({ error: key + " mismatch between modes", mode, got: v, want: seen.get(key) }); process.exit(2); }
};
for (let rep = 0; rep < reps + 1; rep++) { // rep 0 is a warm-up and is flagged
  for (const mode of modes) {
    const t0 = performance.now();
    const r = await run(mode);
    const ms = performance.now() - t0;
    emit({ probe: "P1", label: a.label, mode, rep, warmup: rep === 0, ms, files: files.length, bytes, ...r });
    // Every mode that finds prompts must agree on the counts; fullparse counts all parsed lines in "hits", so only prompts are compared for it.
    if (["ext", "bytepre", "bytesearch"].includes(mode)) agree("hits", r.hits, mode);
    if (["ext", "bytepre", "fullparse"].includes(mode)) agree("prompts", r.prompts, mode);
  }
}
