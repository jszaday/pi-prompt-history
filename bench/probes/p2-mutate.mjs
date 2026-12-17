// P2: simulate a day of use on a CLONE of the corpus: append synthetic lines to K existing files and add N new files.
// Usage: node p2-mutate.mjs --dir CLONE --k 20 --new 5 --lines 50 --seed 1
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { collectFiles, args, emit } from "./lib.mjs";
const a = args();
let s = Number(a.seed ?? 1) >>> 0;
const rnd = () => ((s = (s + 0x6d2b79f5) >>> 0), ((((s ^ (s >>> 15)) * (s | 1)) ^ (((s ^ (s >>> 15)) * (s | 1)) >>> 7) * 61) >>> 0) / 4294967296);
const words = Array.from({ length: 500 }, () => Array.from({ length: 2 + Math.floor(rnd() * 8) }, () => "etaoinshrdlucmfw"[Math.floor(rnd() * 16)]).join(""));
const text = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(" ");
const files = collectFiles(a.dir);
const lines = (n) => {
  const out = [];
  for (let i = 0; i < n; i++) {
    const user = i % 10 === 0;
    out.push(JSON.stringify({ type: "message", id: "x" + i, timestamp: new Date(1.7e12 + i).toISOString(), message: { role: user ? "user" : "assistant", content: [{ type: "text", text: text(user ? 40 : 200) }] } }));
  }
  return out.join("\n") + "\n";
};
const k = Math.min(Number(a.k ?? 20), files.length);
const picked = new Set();
while (picked.size < k) picked.add(Math.floor(rnd() * files.length));
for (const i of picked) appendFileSync(files[i], lines(Number(a.lines ?? 50)));
const nNew = Number(a.new ?? 5);
for (let i = 0; i < nNew; i++) writeFileSync(join(dirname(files[Math.floor(rnd() * files.length)]), "zz-synthetic-" + i + ".jsonl"), lines(Number(a.lines ?? 50)));
emit({ probe: "P2", phase: "mutate", appended: k, created: nNew });
