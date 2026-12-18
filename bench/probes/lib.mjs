// Shared helpers for the search-index probes. Prints counts and timings only, never prompt text or file names.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadavg } from "node:os";

export const MARKER = Buffer.from('"role":"user"');

/** Same traversal as collectSessionFiles in extensions/prompt-history.ts. */
export function collectFiles(dir, seen = new Set()) {
  const out = [];
  let entries;
  try {
    const real = realpathSync(dir);
    if (seen.has(real)) return out;
    seen.add(real);
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) out.push(...collectFiles(full, seen));
    else if (isFile && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => !!b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

/** Copy of extractUserPrompt in the extension. */
export function extractUserPrompt(e) {
  if (!e || e.type !== "message") return undefined;
  if (!e.message || e.message.role !== "user") return undefined;
  const text = extractText(e.message.content).trim();
  if (!text) return undefined;
  let timestamp = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : 0;
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    timestamp = typeof e.message.timestamp === "number" ? e.message.timestamp : 0;
  }
  return { text, timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0 };
}

/**
 * Byte-level extraction: search the raw buffer for the marker, parse only the
 * enclosing line. Calls onPrompt(text, timestamp). Returns {hits, prompts}.
 */
export function extractBytes(buf, onPrompt) {
  let hits = 0;
  let prompts = 0;
  let p = 0;
  for (;;) {
    const at = buf.indexOf(MARKER, p);
    if (at < 0) break;
    const start = buf.lastIndexOf(10, at) + 1;
    let end = buf.indexOf(10, at);
    if (end < 0) end = buf.length;
    hits++;
    try {
      const pr = extractUserPrompt(JSON.parse(buf.toString("utf8", start, end)));
      if (pr) {
        prompts++;
        onPrompt(pr.text, pr.timestamp);
      }
    } catch {}
    p = end + 1;
  }
  return { hits, prompts };
}

export function quantile(sorted, q) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** median / min / max / IQR / n of a numeric sample. */
export function summarize(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return {
    n: s.length,
    median: quantile(s, 0.5),
    min: s[0],
    max: s[s.length - 1],
    iqr: quantile(s, 0.75) - quantile(s, 0.25),
    p99: quantile(s, 0.99),
  };
}

export const load1 = () => Number(loadavg()[0].toFixed(2));

export function emit(obj) {
  console.log(JSON.stringify({ ...obj, load1: load1() }));
}

/** Parse --k v / --flag argv into an object. */
export function args(argv = process.argv.slice(2)) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      o[k] = v;
    }
  }
  return o;
}

/**
 * Re-implementation of pi-tui's fuzzyFilter, written from memory because
 * @earendil-works/pi-tui is not available outside pi's bundled binary.
 * Fidelity to the shipped matcher is UNVERIFIED; semantics: whitespace-split
 * tokens, each a case-insensitive SUBSEQUENCE of the text, scored by gaps,
 * consecutive runs and word boundaries; results sorted by ascending score.
 */
const BOUNDARY = /[\s\-_./:]/;
export function fuzzyScore(token, textLower) {
  if (token.length === 0) return 0;
  if (token.length > textLower.length) return null;
  let qi = 0;
  let score = 0;
  let last = -1;
  let consecutive = 0;
  for (let i = 0; i < textLower.length && qi < token.length; i++) {
    if (textLower.charCodeAt(i) === token.charCodeAt(qi)) {
      const boundary = i === 0 || BOUNDARY.test(textLower[i - 1]);
      if (last === i - 1) {
        consecutive++;
        score -= consecutive * 5;
      } else {
        consecutive = 0;
        if (last >= 0) score += (i - last - 1) * 2;
      }
      if (boundary) score -= 10;
      score += i * 0.1;
      last = i;
      qi++;
    }
  }
  return qi < token.length ? null : score;
}

/** getText(item) -> string. Returns {items, matchMs, sortMs}. */
export function fuzzyFilterTimed(items, query, getText) {
  const t0 = performance.now();
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const res = [];
  for (const item of items) {
    const lower = getText(item).toLowerCase();
    let total = 0;
    let ok = true;
    for (const tk of tokens) {
      const s = fuzzyScore(tk, lower);
      if (s === null) {
        ok = false;
        break;
      }
      total += s;
    }
    if (ok) res.push({ item, s: total });
  }
  const t1 = performance.now();
  res.sort((a, b) => a.s - b.s);
  const t2 = performance.now();
  return { items: res.map((r) => r.item), matchMs: t1 - t0, sortMs: t2 - t1 };
}
