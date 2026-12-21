// Resident memory after a real load through buildStore (#27), optionally with the opt-in archive. One fresh process per
// run; prints one JSON line of numbers. Worker threads share the process, so rss includes the archive worker and SQLite's cache.
// usage: node --expose-gc bench/heap-load.ts <sessionsRoot> <cachePath|-> <archivePath|->
import { buildStore } from "../extensions/session-history.ts";
import type { PromptArchive } from "../extensions/history-archive.ts";

const [root, cacheArg, archiveArg] = process.argv.slice(2);
if (!root || !cacheArg || !archiveArg || typeof globalThis.gc !== "function") throw new Error("usage: node --expose-gc bench/heap-load.ts <sessionsRoot> <cachePath|-> <archivePath|->");
let archive: PromptArchive | undefined;
const store = buildStore(root, (m) => console.error(m), cacheArg === "-" ? undefined : cacheArg, archiveArg === "-" ? undefined : { path: archiveArg, enabled: true, onOpen: (a) => { archive = a; } });
const t0 = performance.now();
await store.load();
const loadMs = performance.now() - t0;
const peakAfterLoadMiB = process.resourceUsage().maxRSS / 1024; // KiB -> MiB
await archive?.settled();
const settleMs = performance.now() - t0;
globalThis.gc!(); globalThis.gc!();
const m = process.memoryUsage();
const MiB = 1024 * 1024;
const entries = store.entriesDescending();
let chars = 0;
for (const e of entries) chars += e.text.length;
console.log(JSON.stringify({ node: process.version, archive: archiveArg !== "-", cache: cacheArg !== "-", entries: entries.length, chars, loadMs, settleMs, heapMiB: m.heapUsed / MiB, externalMiB: m.external / MiB, rssMiB: m.rss / MiB, peakRssMiB: process.resourceUsage().maxRSS / 1024, peakRssAfterLoadMiB: peakAfterLoadMiB }));
await archive?.close();
store.dispose();
