// P4: node:sqlite FTS5 trigram. Usage: node p4-sqlite.mjs --cache DIR (holding cache.bin from p2-cache build) --db PATH --label L --scale S --queries N
import { DatabaseSync } from "node:sqlite";
import { statSync, rmSync } from "node:fs";
import { args, emit } from "./lib.mjs";
import { loadCompactCache, randomSubstring, rnd } from "./lib2.mjs";
const a = args();
const label = a.label, scale = a.scale;
const mb = (x) => Math.round(x / 1048576);
const files = loadCompactCache(a.cache + "/cache.bin");
const prompts = files.flatMap((f) => f.prompts);
const chars = prompts.reduce((s, t) => s + t.length, 0);
for (const ext of ["", "-wal", "-shm", "-journal"]) rmSync(a.db + ext, { force: true });
const rss0 = process.memoryUsage().rss;
const db = new DatabaseSync(a.db);
db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;");
db.exec("CREATE VIRTUAL TABLE h USING fts5(text, tokenize='trigram')");
const ins = db.prepare("INSERT INTO h(rowid, text) VALUES (?, ?)");
const t0 = performance.now();
db.exec("BEGIN");
for (let i = 0; i < prompts.length; i++) ins.run(i + 1, prompts[i]);
db.exec("COMMIT");
const tInsert = performance.now() - t0;
const t1 = performance.now();
db.exec("INSERT INTO h(h) VALUES('optimize')");
const tOpt = performance.now() - t1;
emit({ probe: "P4", label, scale, phase: "build", node: process.version, sqlite: db.prepare("select sqlite_version() v").get().v, prompts: prompts.length, chars, insert_ms: tInsert, optimize_ms: tOpt, db_bytes: statSync(a.db).size, rss_after_build_mb: mb(process.memoryUsage().rss), rss_before_mb: mb(rss0), heap_mb: mb(process.memoryUsage().heapUsed) });
const lowered = prompts.map((t) => t.toLowerCase());
const top = db.prepare("SELECT rowid FROM h WHERE h MATCH ? ORDER BY rowid DESC LIMIT 50");
const cnt = db.prepare("SELECT count(*) c FROM h WHERE h MATCH ?");
const like = db.prepare("SELECT rowid FROM h WHERE text LIKE ? ORDER BY rowid DESC LIMIT 50");
const nQ = Number(a.queries ?? 30);
for (let L = 1; L <= 8; L++) {
  for (let r = 0; r < nQ + 2; r++) {
    const q = randomSubstring(lowered, L);
    if (!q) continue;
    const match = '"' + q.replace(/"/g, '""') + '"';
    const base = { probe: "P4", label, scale, phase: "query", L, rep: r, warmup: r < 2 };
    if (L >= 3) {
      let t = performance.now(); const rows = top.all(match); emit({ ...base, kind: "match-top50", ms: performance.now() - t, rows: rows.length });
      t = performance.now(); const c = cnt.get(match).c; emit({ ...base, kind: "match-count", ms: performance.now() - t, rows: c });
    } else {
      // trigram tokenizer cannot index <3 chars: the only option is a scan (LIKE)
      const t = performance.now(); const rows = like.all("%" + q.replace(/[%_]/g, "") + "%"); emit({ ...base, kind: "like-scan-top50", ms: performance.now() - t, rows: rows.length });
      // worst case: a short query with (almost) no hit scans every row
      const miss = Array.from({ length: L }, () => "qzxj"[Math.floor(rnd() * 4)]).join("");
      const t2 = performance.now(); const rows2 = like.all("%" + miss + "%"); emit({ ...base, kind: "like-scan-rare", ms: performance.now() - t2, rows: rows2.length });
    }
  }
}
// oracle: MATCH count equals indexOf count for a few queries (case-insensitive substring)
for (let i = 0; i < 5; i++) {
  const q = randomSubstring(lowered, 5);
  const want = lowered.reduce((n, t) => n + (t.indexOf(q) >= 0 ? 1 : 0), 0);
  const got = cnt.get('"' + q.replace(/"/g, '""') + '"').c;
  emit({ probe: "P4", label, scale, phase: "oracle", want, got, ok: want === got });
}
emit({ probe: "P4", label, scale, phase: "final", rss_after_queries_mb: mb(process.memoryUsage().rss), db_bytes: statSync(a.db).size });
