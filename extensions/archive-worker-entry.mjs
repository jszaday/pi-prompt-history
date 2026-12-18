/**
 * The archive worker's entry (history-archive.ts starts it). Plain JavaScript:
 * it makes this package's TypeScript loadable in the worker thread, wherever the
 * package is installed, then runs archive-worker.ts.
 */

import { quietExperimentalWarnings, registerTypeStripping } from "./type-strip-hooks.mjs";

quietExperimentalWarnings();
registerTypeStripping(new URL("./", import.meta.url).href);
await import("./archive-worker.ts");
