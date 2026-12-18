// Extracts the store/loader code of one revision VERBATIM (from "interface HistoryEntry" up to the
// search UI) into a standalone module, so the harness times the extension's own functions without pi imports.
// usage: node --experimental-transform-types extract-core.ts <srcfile> <outfile>
import { readFileSync, writeFileSync } from "node:fs";
const [src, out] = process.argv.slice(2);
const lines = readFileSync(src, "utf8").split("\n");
const a = lines.findIndex((l) => l.startsWith("interface HistoryEntry"));
const b = lines.findIndex((l) => l.startsWith("class HistorySearchComponent"));
if (a < 0 || b < 0) throw new Error("anchors not found in " + src);
const header = [
  'import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";',
  'import { readFile } from "node:fs/promises";',
  'import { basename, dirname, join } from "node:path";',
  "",
].join("\n");
const footer = "\nexport { PromptHistoryStore, buildStore, collectSessionFiles, extractUserPrompt, dedupeKey };\n" +
  (lines.some((l) => l.startsWith("async function loadSessionPrompts")) ? "export { loadSessionPrompts };\n" : "");
// Only transform: node's strip-only mode rejects TS parameter properties, so the one constructor that uses
// one is rewritten to the equivalent field + assignment. Everything else is byte-identical to the revision.
let body = lines.slice(a, b).join("\n");
body = body.replace(
  /constructor\(private readonly loader: (.*?)\) \{\}/,
  (_m, t) => "private readonly loader: " + t.replace(/ = .*$/, "") + ";\n  constructor(loader: " + t + ") { this.loader = loader; }",
);
writeFileSync(out, header + body + footer);
