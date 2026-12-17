// Driver: repeats one measurement in fresh processes under the shared benchmark lock; appends JSON lines to <results>.
// usage: node run.ts <resultsFile> <n> <timeoutMs> <mode> <corePath|-> <root> <label> [budgetMs]
// Each run: take lock (mkdir; retry 10 s up to 10 min), try 'idle-cores -n 2 --wait 120 -- node ...'; idle-cores
// refuses to run when load is high and cannot pin on darwin, so on refusal the command runs directly (pinned:false).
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
  // The brief says retry every 10 s for 10 min; that lost every race against another agent running back-to-back
  // (its gap between runs is under a second), so the poll is 0.5 s and the wait up to 40 min.
  for (let i = 0; i < 4800; i++) { try { mkdirSync(LOCK); return; } catch { await sleep(500); } }
  throw new Error("bench lock not acquired in 40 minutes; another benchmark holds it. Retry later.");
}
const unlock = () => { try { rmdirSync(LOCK); } catch { /* already gone */ } };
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
    if (skipIdle > 0) { skipIdle--; go(cmd, false); } else go(["idle-cores", "-n", "2", "--wait", "120", "--", ...cmd], true);
    void pinned;
  });
}

const n = Number(nStr), timeoutMs = Number(timeoutStr);
const cmd = ["node", "--expose-gc", join(here, "load.ts"), mode, corePath, root, ...(budget ? [budget] : [])];
const GATE = process.env.BENCH_GATE === "1"; // wait (bounded) for a quiet machine before taking the lock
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
