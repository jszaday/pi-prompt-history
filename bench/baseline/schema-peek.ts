// Structural peek: prints field NAMES and enum-like discriminators only, never values of free text.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2];
const files: string[] = [];
const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".jsonl")) files.push(p); } };
walk(root);
const sig = new Map<string, number>();
const bump = (k: string) => sig.set(k, (sig.get(k) ?? 0) + 1);
const ENUM = new Set(["type", "role", "stopReason", "api", "level"]);
const visit = (o: any, path: string, depth: number) => {
  if (o === null || typeof o !== "object") return;
  if (Array.isArray(o)) { bump(path + "[]"); for (const x of o.slice(0, 3)) visit(x, path + "[]", depth + 1); return; }
  for (const [k, v] of Object.entries(o)) {
    if (depth >= 4) continue;
    bump(path + "." + k + ":" + (Array.isArray(v) ? "array" : v === null ? "null" : typeof v) + (ENUM.has(k) && typeof v === "string" && v.length < 24 ? "=" + v : ""));
    visit(v, path + "." + k, depth + 1);
  }
};
for (const f of files) { for (const line of readFileSync(f, "utf8").split("\n")) { if (!line) continue; let o; try { o = JSON.parse(line); } catch { bump("BADJSON"); continue; } visit(o, o.type ?? "?", 0); } }
const out = [...sig.entries()].filter(([, n]) => n >= 500).sort();
console.log(out.map(([k, n]) => k + " " + n).join("\n"));
