/**
 * Loads this package's TypeScript in a thread that Node will not strip types
 * for: Node refuses native type stripping under node_modules, which is where
 * `pi install` puts the package, and pi's own loader (jiti) does not reach
 * worker threads. Plain JavaScript, so it loads anywhere. Uses module.registerHooks
 * (Node 22.15+) and module.stripTypeScriptTypes (Node 22.13+), both built in.
 */

import { readFileSync } from "node:fs";
import module from "node:module";
import { fileURLToPath } from "node:url";

/** Experimental-feature warnings this package's own use of Node APIs would print; pi would show them in its TUI. */
const QUIET = /\b(SQLite|stripTypeScriptTypes|registerHooks|module\.registerHooks|[Tt]ype [Ss]tripping)\b/;

/** Drops only those ExperimentalWarnings, for the rest of this thread; every other warning is passed on. */
export function quietExperimentalWarnings() {
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const kind = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    const name = warning instanceof Error ? warning.name : kind;
    const message = warning instanceof Error ? warning.message : String(warning);
    if (name === "ExperimentalWarning" && QUIET.test(message)) return;
    original.call(process, warning, ...rest);
  };
}

/** Strips the types of every .ts module under `base` (a directory URL ending in "/") as this thread loads it. */
export function registerTypeStripping(base) {
  module.registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith(base) || !url.endsWith(".ts")) return nextLoad(url, context);
      const source = readFileSync(fileURLToPath(url), "utf8");
      return { format: "module", source: module.stripTypeScriptTypes(source), shortCircuit: true };
    },
  });
}
