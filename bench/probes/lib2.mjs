// Loader for the P2 compact cache (used by P4 and P6). Format: [u32 metaLen][meta JSON][per prompt: u32 byteLen, f64 ts, utf8].
import { readFileSync } from "node:fs";
export function loadCompactCache(file) {
  const buf = readFileSync(file);
  const metaLen = buf.readUInt32LE(0);
  const metas = JSON.parse(buf.toString("utf8", 4, 4 + metaLen));
  let off = 4 + metaLen;
  const files = [];
  for (const m of metas) {
    const prompts = new Array(m.n);
    for (let j = 0; j < m.n; j++) {
      const len = buf.readUInt32LE(off);
      prompts[j] = buf.toString("utf8", off + 12, off + 12 + len);
      off += 12 + len;
    }
    files.push({ size: m.s, prompts });
  }
  return files;
}
let seed = 987654321;
export const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** random whitespace-free substring of length L from a random prompt in 'lowered' (array of strings); null if not found quickly */
export function randomSubstring(lowered, L) {
  for (let tries = 0; tries < 400; tries++) {
    const t = lowered[Math.floor(rnd() * lowered.length)];
    if (t.length < L + 2) continue;
    const p = Math.floor(rnd() * (t.length - L));
    const q = t.slice(p, p + L);
    if (!/\s/.test(q)) return q;
  }
  return null;
}
