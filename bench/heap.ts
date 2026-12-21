// Resident-heap probe for D1's 0.75 GB falsifier (#27). One fresh process per run; prints one JSON line of numbers, never text.
// usage: node --expose-gc bench/heap.ts <corpus> <mode> [prompts=10000]
//   corpus: ascii | multi | worst | real   (real tiles the local pi sessions' prompt lengths and text; numbers only are printed)
//   mode:   store (PromptHistoryStore: text + folded copy) | plain (same Map/Set/array without the folded copy)
// Lengths of the synthetic corpora come from bench/synth/profile.json (`worst` multiplies them by 1.35, to a mean of
// about 18.7 k characters, all text two-byte with capitals). Every prompt gets a unique prefix, so none is deduplicated; each text is
// built as a fresh flat string (JSON.parse), as the loader's decode produces, never a slice of a shared parent.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PromptHistoryStore } from "../extensions/history-store.ts";
import { buildStore } from "../extensions/session-history.ts";

const [corpus, mode, nArg] = process.argv.slice(2);
const N = Number(nArg ?? 10_000);
if (!corpus || !mode || typeof globalThis.gc !== "function") throw new Error("usage: node --expose-gc bench/heap.ts <ascii|multi|worst|real> <store|plain> [prompts]");

let s = 12345;
const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
const here = dirname(fileURLToPath(import.meta.url));
const table: number[] = JSON.parse(readFileSync(join(here, "synth/profile.json"), "utf8")).promptLengthTable;
const sampleLen = () => { const x = rnd() * 100; const i = Math.min(99, Math.floor(x)); return table[i]! + (table[i + 1]! - table[i]!) * (x - i); };

const syll = (alphabet: string, n: number) => { let w = ""; for (let i = 0; i < n; i++) w += alphabet[Math.floor(rnd() * alphabet.length)]; return w; };
const LAT = "abcdefghijklmnopqrstuvwxyz";
const CYR = "абвгдежзийклмнопрстуфхцчшщыэюя";
const CJK = Array.from({ length: 400 }, (_, i) => String.fromCharCode(0x4e00 + i * 7)).join("");
const ACC = "éèàüöñçå";
function wordMaker(kind: string) {
  return (): string => {
    const r = rnd();
    let w: string;
    if (kind === "ascii") w = syll(LAT, 2 + Math.floor(rnd() * 8));
    else if (kind === "multi") w = r < 0.6 ? syll(LAT + (rnd() < 0.1 ? ACC : ""), 2 + Math.floor(rnd() * 8)) : r < 0.8 ? syll(CYR, 3 + Math.floor(rnd() * 7)) : syll(CJK, 1 + Math.floor(rnd() * 4));
    else w = r < 0.5 ? syll(CYR, 3 + Math.floor(rnd() * 7)) : syll(CJK, 1 + Math.floor(rnd() * 4));
    return rnd() < 0.12 ? w[0]!.toUpperCase() + w.slice(1) : w;
  };
}

let realTexts: string[] = [];
if (corpus === "real") {
  const store = buildStore(join(homedir(), ".pi", "agent", "sessions"), () => {});
  await store.load();
  realTexts = store.entriesDescending().map((e) => e.text);
  if (realTexts.length === 0) throw new Error("no local prompts to tile");
}

function makeText(i: number): string {
  if (corpus === "real") return JSON.parse(JSON.stringify(`#${i} ` + realTexts[i % realTexts.length]!));
  const target = Math.max(8, Math.round(sampleLen() * (corpus === "worst" ? 1.35 : 1)));
  const word = wordMaker(corpus);
  const parts: string[] = [`#${i} `];
  let len = parts[0]!.length;
  while (len < target) { const w = word(); parts.push(w); len += w.length + 1; }
  return JSON.parse(JSON.stringify(parts.join(" ") + "A")); // "A": a capital in every prompt, the case that doubles under folding
}

// Only the 8 bytes of the recorded text length leave the generator loop; the texts live in the store under test.
const sink = new Map<string, { text: string; timestamp: number }>();
const plainOrder: { text: string; timestamp: number }[] = [];
const store = new PromptHistoryStore(async () => {});
let chars = 0;
let twoByte = 0;
const base = Date.now() - N * 1000;
globalThis.gc!(); globalThis.gc!();
const before = process.memoryUsage();
for (let i = 0; i < N; i++) {
  const text = makeText(i);
  chars += text.length;
  // eslint-disable-next-line no-control-regex
  if (/[^\u0000-\u00ff]/.test(text)) twoByte++;
  if (mode === "store") store.add(text, base + i * 1000);
  else { const e = { text, timestamp: base + i * 1000 }; sink.set(text, e); plainOrder.push(e); }
}
globalThis.gc!(); globalThis.gc!();
const after = process.memoryUsage();
const MiB = 1024 * 1024;
console.log(JSON.stringify({
  corpus, mode, node: process.version, prompts: N, entries: mode === "store" ? store.entriesDescending().length : plainOrder.length,
  chars, meanChars: Math.round(chars / N), twoBytePromptShare: twoByte / N,
  heapMiB: (after.heapUsed - before.heapUsed) / MiB, externalMiB: (after.external - before.external) / MiB,
  rssMiB: after.rss / MiB, rssDeltaMiB: (after.rss - before.rss) / MiB, heapTotalMiB: after.heapTotal / MiB,
}));
