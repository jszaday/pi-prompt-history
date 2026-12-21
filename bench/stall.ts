// Warm-reload stall probe (#29). One fresh process per run; prints one JSON line of numbers, never corpus data.
// usage: node bench/stall.ts <sessionsRoot> <cachePath>
// Run once to build the cache (cold), then repeat for warm reloads. The monitor runs until 50 ms after the load
// resolves, so the end-of-load burst is seen. `burstMs` is the span from the first to the last store.add of the
// replay (a lower bound on the longest synchronous stretch when the adds are contiguous). `stallMs` has the 1 ms
// resolution of the event-loop delay monitor, so read it to within about a millisecond.
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { buildStore } from "../extensions/session-history.ts";

const [root, cache] = process.argv.slice(2);
if (!root || !cache) throw new Error("usage: node bench/stall.ts <sessionsRoot> <cachePath>");
const store = buildStore(root, () => {}, cache);
let firstAdd = -1;
let lastAdd = -1;
const add = store.add.bind(store);
store.add = (text: string, timestamp?: number) => {
  const t = performance.now();
  if (firstAdd < 0) firstAdd = t;
  add(text, timestamp);
  lastAdd = performance.now();
};
const eld = monitorEventLoopDelay({ resolution: 1 });
let last = performance.now();
let maxGap = 0;
const tick = setInterval(() => {
  const n = performance.now();
  maxGap = Math.max(maxGap, n - last);
  last = n;
}, 1);
eld.enable();
last = performance.now();
const t0 = performance.now();
await store.load();
const loadMs = performance.now() - t0;
await new Promise((r) => setTimeout(r, 50));
eld.disable();
clearInterval(tick);
console.log(JSON.stringify({ loadMs, stallMs: eld.max / 1e6, maxGapMs: maxGap, burstMs: lastAdd - firstAdd, entries: store.entriesDescending().length }));
