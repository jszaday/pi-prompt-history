// Deterministic synthetic pi session corpus. Mimics pi's JSONL entry format (field names, entry types, nesting) with
// random pseudo-words; sizes and mixes come from profile.json (numbers only, measured on a real corpus).
// No real text, vocabulary or file names are embedded here or in the profile.
// usage: node gen.ts --out <dir> --bytes <total> --seed <int> [--workers 4] [--profile profile.json]
// Determinism: the plan comes from one seeded RNG, each file from an RNG seeded by (seed, file index), so output
// does not depend on the worker count.
import { mkdirSync, readFileSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";

type Table = number[]; // 101-point quantile table
interface Profile {
  fileSizeTable: Table;
  promptsByFileSizeDecile: { sizeMin: number; sizeMax: number; promptsPerFile: Table }[];
  classes: Record<string, { count: number; byteShare: number; lineBytesTable: Table }>;
  contentBlockSignatures: Record<string, Record<string, number>>;
  promptLengthTable: Table;
  duplicateShare: number;
  dirs: number;
  filesPerDirTable: Table;
  spanDays: number;
  wide: { fileShare: number; linesPerWideFileTable: Table; charsPerWideLine: number; promptLineShare: number; latin1HighPerWideChar: number };
}

// ---------- seeded RNG ----------
function hash32(...parts: (string | number)[]): number {
  let h = 1779033703 ^ parts.length;
  for (const p of parts) {
    const s = String(p);
    for (let i = 0; i < s.length; i++) { h = Math.imul(h ^ s.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    h = Math.imul(h ^ 0x9e3779b9, 2246822507);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}
function rng(seed: number) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
type Rng = () => number;
const sample = (t: Table, r: Rng): number => { const x = r() * 100; const i = Math.min(99, Math.floor(x)); return t[i] + (t[i + 1] - t[i]) * (x - i); };
const pickW = <T,>(items: [T, number][], r: Rng): T => { let tot = 0; for (const [, w] of items) tot += w; let x = r() * tot; for (const [v, w] of items) { x -= w; if (x < 0) return v; } return items[items.length - 1][0]; };
const hex = (r: Rng, n: number) => { let s = ""; for (let i = 0; i < n; i++) s += "0123456789abcdef"[Math.floor(r() * 16)]; return s; };
const uuid = (r: Rng) => hex(r, 8) + "-" + hex(r, 4) + "-4" + hex(r, 3) + "-a" + hex(r, 3) + "-" + hex(r, 12);

// ---------- pseudo-word text pool (random syllables, no real vocabulary) ----------
function makePool(seed: number): string {
  const r = rng(hash32("pool", seed));
  const C = "bcdfghjklmnpqrstvwxz", V = "aeiou";
  const words: string[] = [];
  for (let i = 0; i < 6000; i++) { let w = ""; const syl = 1 + Math.floor(r() * 4); for (let s = 0; s < syl; s++) w += C[Math.floor(r() * C.length)] + V[Math.floor(r() * V.length)] + (r() < 0.3 ? C[Math.floor(r() * C.length)] : ""); words.push(w); }
  const parts: string[] = [];
  let len = 0;
  while (len < 4_000_000) { const w = words[Math.floor(Math.pow(r(), 1.7) * words.length)]; parts.push(w); len += w.length + 1; }
  return parts.join(" ");
}
const textAt = (pool: string, r: Rng, n: number): string => {
  if (n <= 0) return "";
  let out = "";
  while (out.length < n) { const off = Math.floor(r() * (pool.length - 1000)); out += pool.slice(off, off + Math.min(n - out.length, 200_000)); }
  return out.slice(0, n);
};

// ---------- plan ----------
interface FilePlan { idx: number; dir: string; name: string; target: number; t0: number; prompts: { canon: number }[] }
interface Plan { files: FilePlan[]; promptLen: number[]; totalPrompts: number; uniquePrompts: number; estBytes: number }
const ANCHOR_END = Date.parse("2026-12-16T12:00:00.000Z"); // fixed so output does not depend on today's date
const PROMPT_ENVELOPE = 230;

function makePlan(p: Profile, seed: number, totalBytes: number): Plan {
  const r = rng(hash32("plan", seed));
  const files: FilePlan[] = [];
  const promptLen: number[] = [];
  let est = 0, dupCount = 0;
  const spanMs = p.spanDays * 86_400_000;
  // directories: weights follow the measured files-per-dir distribution; dir count scales with corpus size
  const scale = totalBytes / 289_177_598;
  const nDirs = Math.max(1, Math.round(p.dirs * Math.max(scale, 1 / p.dirs)));
  const dirW = Array.from({ length: nDirs }, () => Math.max(1, sample(p.filesPerDirTable, r)));
  const dirNames = Array.from({ length: nDirs }, (_, i) => "--synth-proj-" + String(i).padStart(5, "0") + "--");
  const dirItems = dirNames.map((d, i) => [d, dirW[i]] as [string, number]);
  const cum: number[] = []; let acc = 0; for (const w of dirW) { acc += w; cum.push(acc); }
  while (est < totalBytes) {
    const idx = files.length;
    const target = Math.max(300, Math.round(sample(p.fileSizeTable, r)));
    const dec = Math.min(9, p.promptsByFileSizeDecile.findIndex((d) => target <= d.sizeMax) < 0 ? 9 : p.promptsByFileSizeDecile.findIndex((d) => target <= d.sizeMax));
    const nPrompts = Math.max(0, Math.round(sample(p.promptsByFileSizeDecile[dec].promptsPerFile, r)));
    const prompts: { canon: number }[] = [];
    let pbytes = 0;
    for (let k = 0; k < nPrompts; k++) {
      const id = promptLen.length;
      let canon = id;
      if (id > 0 && r() < p.duplicateShare) canon = Math.floor(r() * id), dupCount++;
      if (canon === id) {
        let len = Math.max(1, Math.round(sample(p.promptLengthTable, r)));
        for (let t = 0; t < 5 && len + PROMPT_ENVELOPE > 0.9 * target; t++) len = Math.max(1, Math.round(sample(p.promptLengthTable, r)));
        promptLen.push(len);
      } else promptLen.push(promptLen[canon]);
      // canon of a dup of a dup resolves to the root, so text equality is transitive
      prompts.push({ canon: resolveCanon(promptLen, prompts, canon) });
      pbytes += promptLen[id] + PROMPT_ENVELOPE;
    }
    const dirI = (() => { const x = r() * acc; let lo = 0, hi = cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] > x) hi = m; else lo = m + 1; } return lo; })();
    const t0 = ANCHOR_END - Math.floor(r() * spanMs);
    const fr = rng(hash32("name", seed, idx));
    const stamp = new Date(t0).toISOString().replace(/[:.]/g, "-");
    files.push({ idx, dir: dirNames[dirI], name: stamp + "_" + uuid(fr) + ".jsonl", target: Math.max(target, pbytes), t0, prompts });
    est += Math.max(target, pbytes);
  }
  void dirItems;
  return { files, promptLen, totalPrompts: promptLen.length, uniquePrompts: promptLen.length - dupCount, estBytes: est };
}
// canon is tracked through a side table so that a duplicate of a duplicate points at the original id
const canonOf: number[] = [];
function resolveCanon(promptLen: number[], _p: unknown, canon: number): number {
  const id = promptLen.length - 1;
  const root = canon === id ? id : canonOf[canon];
  canonOf[id] = root;
  return root;
}

// ---------- line builders ----------
interface Ctx { pool: string; r: Rng; sizes: Record<string, Table>; overhead: Record<string, number> }
const TOOLS = ["tool_a", "tool_b", "tool_c", "tool_d", "tool_e"];

function envelope(type: string, id: string, parent: string | null, ts: number) { return { type, id, parentId: parent, timestamp: new Date(ts).toISOString() }; }

function buildLine(cls: string, sig: string, body: string, id: string, parent: string | null, ts: number, ctx: Ctx, state: { lastCall: string }): any {
  const r = ctx.r;
  switch (cls) {
    case "session": return { type: "session", version: 3, id, timestamp: new Date(ts).toISOString(), cwd: "/synth/" + hex(r, 6) };
    case "model_change": return { ...envelope("model_change", id, parent, ts), provider: "synth", modelId: "synth-model-" + (1 + Math.floor(r() * 3)) };
    case "thinking_level_change": return { ...envelope("thinking_level_change", id, parent, ts), thinkingLevel: "medium" };
    case "session_info": return { ...envelope("session_info", id, parent, ts), name: body };
    case "context_edit": return { ...envelope("context_edit", id, parent, ts), note: body };
    case "custom": return { ...envelope("custom", id, parent, ts), customType: "synth-ext", data: { ref: hex(r, 8), sessionId: uuid(r), note: body } };
    case "custom_message": return { ...envelope("custom_message", id, parent, ts), customType: "synth-ext", content: body, display: true, details: { status: "ok", runId: hex(r, 8) } };
    case "message:system": return { ...envelope("message", id, parent, ts), message: { role: "system", content: body, sections: { preamble: hex(r, 8), cwd: "/synth" }, timestamp: ts } };
    case "message:user": return { ...envelope("message", id, parent, ts), message: { role: "user", content: [{ type: "text", text: body }], timestamp: ts } };
    case "message:toolResult": return { ...envelope("message", id, parent, ts), message: { role: "toolResult", toolCallId: state.lastCall || "call_" + hex(r, 12), toolName: TOOLS[Math.floor(r() * TOOLS.length)], content: [{ type: "text", text: body }], isError: false, timestamp: ts, durationMs: Math.floor(r() * 5000) } };
    case "message:assistant": {
      const kinds = sig === "" ? [] : sig.split(",");
      const w = kinds.map((k) => (k === "thinking" ? 0.5 : k === "text" ? 0.3 : 0.2));
      const tw = w.reduce((a, b) => a + b, 0) || 1;
      let off = 0;
      const content = kinds.map((k, i) => {
        const n = i === kinds.length - 1 ? body.length - off : Math.floor((body.length * w[i]) / tw);
        const part = body.slice(off, off + n); off += n;
        if (k === "thinking") return { type: "thinking", thinking: part, thinkingSignature: hex(r, 64) };
        if (k === "text") return { type: "text", text: part };
        const cid = "call_" + hex(r, 12); state.lastCall = cid;
        return { type: "toolCall", id: cid, name: TOOLS[Math.floor(r() * TOOLS.length)], arguments: { input: part } };
      });
      const inTok = Math.floor(r() * 50000), outTok = Math.floor(r() * 2000);
      return { ...envelope("message", id, parent, ts), message: { role: "assistant", content, api: "openai-completions", provider: "synth", model: "synth-model-1", usage: { input: inTok, output: outTok, cacheRead: Math.floor(r() * 40000), cacheWrite: 0, reasoning: Math.floor(r() * 500), totalTokens: inTok + outTok, cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 } }, stopReason: kinds.includes("toolCall") ? "toolUse" : "stop", timestamp: ts, durationMs: Math.floor(r() * 30000), thinkingLevel: "medium", responseId: "resp_" + hex(r, 16) } };
    }
  }
  throw new Error("unknown class " + cls);
}

// V8 keeps a string one-byte until it holds a char above U+00FF; the measured corpus has such chars in 99% of files,
// which makes read/split/parse slower, so the generator injects generic BMP code points (arrows, box drawing, CJK
// block) at the measured density. Only code points, no real text.
const WIDE_CP = [0x2192, 0x2500, 0x2502, 0x2022, 0x2713, 0x4e2d, 0x6587, 0x65e5, 0x3042, 0x1f4a, 0x00e9, 0x00fc];
function injectWide(text: string, r: Rng, k: number, hiShare: number): string {
  const n = Math.min(k, Math.floor(text.length / 2));
  if (n <= 0) return text;
  const a = text.split("");
  for (let i = 0; i < n; i++) {
    const hi = r() < hiShare / (1 + hiShare);
    const cp = hi ? 0x00c0 + Math.floor(r() * 0x3f) : WIDE_CP[Math.floor(r() * 10)];
    a[Math.floor(r() * a.length)] = String.fromCharCode(cp);
  }
  return a.join("");
}
const promptText = (pool: string, seed: number, canon: number, len: number, w: Profile["wide"]): string => {
  const tok = "q" + canon.toString(36) + "x ";
  const r = rng(hash32("prompt", seed, canon));
  const text = tok + textAt(pool, r, Math.max(0, len - tok.length));
  // wide-ness is a function of the canonical id so duplicates stay byte-identical
  const wr = rng(hash32("pw", seed, canon));
  return wr() < w.promptLineShare ? injectWide(text, wr, Math.max(1, Math.round(w.charsPerWideLine)), w.latin1HighPerWideChar) : text;
};

function genFile(p: Profile, plan: Plan, f: FilePlan, seed: number, pool: string, outDir: string, overheadCache: Record<string, number>) {
  const r = rng(hash32("file", seed, f.idx));
  const ctx: Ctx = { pool, r, sizes: {}, overhead: overheadCache };
  const state = { lastCall: "" };
  const header: { cls: string; sig: string; body: number }[] = [{ cls: "session", sig: "", body: 0 }];
  if (r() < 707 / 684) header.push({ cls: "model_change", sig: "", body: 0 });
  if (r() < 683 / 684) header.push({ cls: "thinking_level_change", sig: "", body: 0 });
  if (r() < 617 / 684) header.push({ cls: "session_info", sig: "", body: 12 });
  const bodyClasses: [string, number][] = ["custom", "custom_message", "message:assistant", "message:system", "message:toolResult", "context_edit"].filter((c) => p.classes[c]).map((c) => [c, p.classes[c].count] as [string, number]);
  const sigs: Record<string, [string, number][]> = {};
  for (const [c, m] of Object.entries(p.contentBlockSignatures)) sigs[c] = Object.entries(m).map(([k, n]) => [k === "none" || k === "string" || k === "text" && c !== "message:assistant" ? "" : k, n] as [string, number]);
  const promptBytes = f.prompts.reduce((a, q) => a + plan.promptLen[q.canon] + PROMPT_ENVELOPE, 0);
  let budget = f.target - promptBytes - header.length * 150;
  const body: { cls: string; sig: string; text: string }[] = [];
  while (budget > 0) {
    const cls = pickW(bodyClasses, r);
    const sig = cls === "message:assistant" ? pickW(sigs[cls], r) : "";
    const ov = overheadFor(cls, sig, overheadCache, ctx);
    // the last line is clamped to the remaining budget so file sizes follow the measured distribution
    // instead of overshooting by about half of a (heavy-tailed) line
    const size = Math.max(ov, 60, Math.min(Math.round(sample(p.classes[cls].lineBytesTable, r)), Math.max(budget, 0)));
    const text = textAt(pool, r, Math.max(0, size - ov));
    body.push({ cls, sig, text });
    budget -= Math.max(size, ov);
  }
  // user prompts at random positions after the header
  const seq: { cls: string; sig: string; text: string }[] = body;
  const slots = f.prompts.map(() => Math.floor(r() * (seq.length + 1))).sort((a, b) => a - b);
  f.prompts.forEach((q, k) => seq.splice(slots[k] + k, 0, { cls: "message:user", sig: "", text: promptText(pool, seed, q.canon, plan.promptLen[q.canon], p.wide) }));
  if (r() < p.wide.fileShare) {
    const idxs = seq.map((s, i) => (s.cls === "message:user" ? -1 : i)).filter((i) => i >= 0);
    const promptsWide = f.prompts.filter((q) => rng(hash32("pw", seed, q.canon))() < p.wide.promptLineShare).length;
    const want = Math.min(idxs.length, Math.max(0, Math.round(sample(p.wide.linesPerWideFileTable, r)) - promptsWide));
    for (let i = 0; i < want; i++) { // partial Fisher-Yates pick of distinct lines
      const j = i + Math.floor(r() * (idxs.length - i)); [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
      const s = seq[idxs[i]];
      s.text = injectWide(s.text, r, 1 + Math.floor(r() * 2 * p.wide.charsPerWideLine), p.wide.latin1HighPerWideChar);
    }
  }
  let ts = f.t0, parent: string | null = null;
  const lines: string[] = [];
  const emit = (cls: string, sig: string, text: string) => {
    ts += 1 + Math.floor(r() * 40_000);
    const id = cls === "session" ? uuid(r) : hex(r, 8);
    lines.push(JSON.stringify(buildLine(cls, sig, text, id, parent, ts, ctx, state)));
    parent = id;
  };
  for (const h of header) emit(h.cls, h.sig, h.body ? textAt(pool, r, h.body) : "");
  for (const s of seq) emit(s.cls, s.sig, s.text);
  const path = join(outDir, f.dir, f.name);
  mkdirSync(dirname(path), { recursive: true });
  const data = lines.join("\n") + "\n";
  writeFileSync(path, data);
  const mt = new Date(Math.min(ts, ANCHOR_END + 3_600_000));
  utimesSync(path, mt, mt);
  return { bytes: Buffer.byteLength(data), lines: lines.length };
}
function overheadFor(cls: string, sig: string, cache: Record<string, number>, ctx: Ctx): number {
  const k = cls + "|" + sig;
  if (cache[k] === undefined) cache[k] = JSON.stringify(buildLine(cls, sig, "", "abcdef01", "abcdef02", ANCHOR_END, { ...ctx, r: rng(1) }, { lastCall: "" })).length + 40;
  return cache[k];
}

// ---------- entry ----------
function arg(name: string, d?: string): string { const i = process.argv.indexOf("--" + name); if (i >= 0) return process.argv[i + 1]; if (d === undefined) throw new Error("missing --" + name); return d; }

if (isMainThread) {
  const out = arg("out"), bytes = Number(arg("bytes")), seed = Number(arg("seed", "1")), nW = Number(arg("workers", "4"));
  const profilePath = arg("profile", join(dirname(fileURLToPath(import.meta.url)), "profile.json"));
  const p: Profile = JSON.parse(readFileSync(profilePath, "utf8"));
  const t0 = Date.now();
  const plan = makePlan(p, seed, bytes);
  mkdirSync(out, { recursive: true });
  const chunks: number[][] = Array.from({ length: nW }, () => []);
  plan.files.forEach((f, i) => chunks[i % nW].push(f.idx));
  const results = await Promise.all(chunks.map((c) => new Promise<{ bytes: number; lines: number; files: number }>((res, rej) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { plan, profile: p, seed, out, idxs: c } });
    w.on("message", res); w.on("error", rej); w.on("exit", (code) => code && rej(new Error("worker exit " + code)));
  })));
  const tot = results.reduce((a, b) => ({ bytes: a.bytes + b.bytes, lines: a.lines + b.lines, files: a.files + b.files }), { bytes: 0, lines: 0, files: 0 });
  const manifest = { seed, targetBytes: bytes, files: tot.files, bytes: tot.bytes, lines: tot.lines, promptsExpected: plan.totalPrompts, uniquePromptsExpected: plan.uniquePrompts, dirs: new Set(plan.files.map((f) => f.dir)).size, genSeconds: (Date.now() - t0) / 1000, command: "node bench/synth/gen.ts --out <dir> --bytes " + bytes + " --seed " + seed + " --workers " + nW };
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  console.log(JSON.stringify(manifest));
} else {
  const { plan, profile, seed, out, idxs } = workerData as { plan: Plan; profile: Profile; seed: number; out: string; idxs: number[] };
  const pool = makePool(seed);
  const cache: Record<string, number> = {};
  let bytes = 0, lines = 0;
  for (const i of idxs) { const r = genFile(profile, plan, plan.files[i], seed, pool, out, cache); bytes += r.bytes; lines += r.lines; }
  parentPort!.postMessage({ bytes, lines, files: idxs.length });
}
void existsSync;
