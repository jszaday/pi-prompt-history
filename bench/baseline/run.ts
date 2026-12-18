// Driver: repeats one measurement in fresh processes under the shared benchmark lock; appends JSON lines to <results>.
// usage: node run.ts <resultsFile> <n> <timeoutMs> <mode> <corePath|-> <root> <label> [budgetMs]
// Each run takes the lock (a directory created with mkdir, polled every 0.5 s for up to 40 min). With BENCH_IDLE_CORES=1 the
// command runs under the optional 'idle-cores' helper (waits for idle cores and pins to them); if the helper refuses, as it
// does on macOS where it cannot pin, the command runs directly (pinned:false). Without the variable it always runs directly.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmdirSync, appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [resultsFile, nStr, timeoutStr, mode, corePath, root, label, budget] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
// Scratch root: $BENCH_WORK, default bench/.work in the repository (git-ignored).
const LOCK = join(process.env.BENCH_WORK ?? join(here, "..", ".work"), "bench.lock");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function lock() {
  // A 10 s poll lost every race against another benchmark running back-to-back (its gap between runs is under a second),
  // so the poll is 0.5 s and the wait up to 40 min.
  for (let i = 0; i < 4800; i++) { try { mkdirSync(LOCK); return; } catch { await sleep(500); } }
  throw new Error("bench lock not acquired in 40 minutes; another benchmark holds it. Retry later.");
}
const unlock = () => { try { rmdirSync(LOCK); } catch { /* already gone */ } };
const USE_IDLE = process.env.BENCH_IDLE_CORES === "1";
let skipIdle = 0;

function runOnce(cmd: string[], timeoutMs: number): Promise<{ stdout: string; code: number | null; timedOut: boolean; pinned: boolean }> {
  return new Promise((resolve) => {
    let pinned = false;
    const go = (argv: string[], usedIdle: boolean) => {
      const p = spawn(argv[0], argv.slice(1), { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", timedOut = false;
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stdout += d));
      const to = setTimeout(() => { timedOut = true; try { process.kill(-p.pid!, "SIGKILL"); } catch { /* gone */ } }, timeoutMs);
      p.on("close", (code) => {
        clearTimeout(to);
        if (usedIdle && code !== 0 && !stdout.trimStart().startsWith("{")) { skipIdle = 15; return go(cmd, false); }
        resolve({ stdout, code, timedOut, pinned: usedIdle });
      });
    };
    if (!USE_IDLE) go(cmd, false); else if (skipIdle > 0) { skipIdle--; go(cmd, false); } else go(["idle-cores", "-n", "2", "--wait", "120", "--", ...cmd], true);
    void pinned;
  });
}

const n = Number(nStr), timeoutMs = Number(timeoutStr);
const cmd = ["node", "--expose-gc", join(here, "load.ts"), mode, corePath, root, ...(budget ? [budget] : [])];
const GATE = process.env.BENCH_GATE === "1"; // wait (bounded) for a quiet machine before taking the lock; needs the idle-cores helper
const deadline = Number(process.env.BENCH_DEADLINE) || Date.now() + 1_800_000; // absolute epoch ms, shared by the whole rerun
for (let rep = 0; rep < n; rep++) {
  if (GATE) {
    const g = spawnSync("idle-cores", ["-n", "2", "--wait", String(Math.max(1, Math.floor((deadline - Date.now()) / 1000))), "--check", "--max-load", "0.8"], { encoding: "utf8" });
    if (g.status !== 0) { appendFileSync(resultsFile, JSON.stringify({ label, mode, rep, skipped: "machine not idle within the gate bound", load1: loadavg()[0], result: null }) + "\n"); continue; }
  }
  await lock();
  try {
    const load1 = loadavg()[0];
    const t0 = Date.now();
    const r = await runOnce(cmd, timeoutMs);
    const line = r.stdout.split("\n").find((l) => l.startsWith("{"));
    appendFileSync(resultsFile, JSON.stringify({ label, mode, rep, load1, pinned: r.pinned, wallMs: Date.now() - t0, timedOut: r.timedOut, code: r.code, result: line ? JSON.parse(line) : null, err: line ? undefined : r.stdout.slice(0, 300) }) + "\n");
  } finally { unlock(); }
}
void spawnSync;
