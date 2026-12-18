import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { importSqliteQuietly, openWritable } from "../extensions/archive-sqlite.ts";
import { ArchiveWriter } from "../extensions/archive-writer.ts";
import { defaultArchivePath, openArchive } from "../extensions/history-archive.ts";
import { collectSessionFiles } from "../extensions/session-loader.ts";

// Review of the archive PR: the read connection is read-only, the worker never keeps a process
// alive, an impossible timestamp does not stop archiving, and timestamp-less rows fill linearly.

const root = mkdtempSync(join(tmpdir(), "prompt-history-archive-pr31-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EPOCH = Date.UTC(2026, 0, 1);
const OLD = Math.floor(Date.now() / 1000) - 3600;
const rec = (text: string, ms: number) => JSON.stringify({ type: "message", id: "e" + ms + text.length, timestamp: new Date(EPOCH + ms).toISOString(), message: { role: "user", content: text } });
/** An entry with no ISO timestamp and a raw message timestamp (pi's fallback field). */
const raw = (text: string, ms: number | undefined) => JSON.stringify({ type: "message", id: "r" + text, message: { role: "user", content: text, ...(ms === undefined ? {} : { timestamp: ms }) } });

let counter = 0;
function fixture(): { dir: string; db: string } {
  const dir = join(root, "case" + counter++, "sessions");
  mkdirSync(dir, { recursive: true });
  return { dir, db: defaultArchivePath(dir) };
}

function session(dir: string, name: string, lines: string[]): string {
  const file = join(dir, name + ".jsonl");
  writeFileSync(file, lines.map((l) => l + "\n").join(""));
  utimesSync(file, OLD, OLD);
  return file;
}

test("the main thread's search connection cannot write", async () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("read only", 1)]);
  const archive = await openArchive(db);
  assert.ok(archive);
  try {
    await archive.fill(dir, await collectSessionFiles(dir));
    assert.throws(() => archive.reader()!.exec("INSERT INTO meta(key, value) VALUES('written', '1')"), /readonly|read-only|read only/i);
    assert.equal(archive.search("read only", 10, () => false, undefined, Infinity).hits.length, 1, "it still searches");
  } finally {
    await archive.close();
  }
});

test("a process that opens the archive and never closes it still exits, after any fill it awaited", () => {
  const { dir, db } = fixture();
  session(dir, "a", [rec("exit check", 1)]);
  const script = join(root, "never-close-" + counter + ".mjs");
  writeFileSync(
    script,
    "const { openArchive } = await import(" + JSON.stringify(new URL("../extensions/history-archive.ts", import.meta.url).href) + ");\n" +
      "const archive = await openArchive(process.argv[2]);\n" +
      "if (!archive) process.exit(3);\n" +
      "console.log('opened');\n" +
      "if (process.argv[3]) { await archive.fill(process.argv[3], [process.argv[4]]); console.log('rows ' + archive.search('exit check', 10, () => false, undefined, Infinity).hits.length); }\n",
  );
  for (const args of [[db], [db, dir, join(dir, "a.jsonl")]]) {
    const started = Date.now();
    const child = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.signal, null, "killed by the timeout after " + (Date.now() - started) + " ms: the worker kept the process alive");
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /opened/);
    if (args.length > 1) assert.match(child.stdout, /rows 1/, "the awaited fill completed first");
  }
});

test("a prompt whose timestamp is out of range is skipped with one notice, and later prompts and files are still archived", async () => {
  const { dir, db } = fixture();
  // Nanoseconds in a millisecond field, twice, between valid prompts; then a later file.
  session(dir, "a", [rec("valid before", 1000), raw("nanos one", 1.7e18), raw("nanos two", 1.8e18), rec("valid after", 2000)]);
  session(dir, "b", [rec("valid later file", 3000)]);
  const problems: string[] = [];
  const archive = await openArchive(db, { onProblem: (m) => problems.push(m) });
  assert.ok(archive);
  try {
    await archive.fill(dir, await collectSessionFiles(dir));
    assert.deepEqual(archive.search("valid", 10, () => false, undefined, Infinity).hits.map((h) => h.text), ["valid later file", "valid after", "valid before"]);
    assert.deepEqual(archive.search("nanos", 10, () => false, undefined, Infinity).hits, []);
    assert.equal(problems.length, 1, problems.join(" | "));
    assert.match(problems[0]!, /timestamp/);
    assert.match(problems[0]!, /a\.jsonl/, "names the file");
    assert.doesNotMatch(problems[0]!, /nanos/, "no prompt text");
    // A second fill over the same files reports nothing new.
    session(dir, "c", [raw("nanos three", 1.9e18)]);
    await archive.fill(dir, await collectSessionFiles(dir));
    assert.equal(problems.length, 1, "once per archive");
  } finally {
    await archive.close();
  }
});

/** Fills one file of `n` timestamp-less prompts and counts the slot searches (one per second tried). */
async function slotProbes(n: number): Promise<number> {
  const { dir, db } = fixture();
  const file = session(dir, "a", Array.from({ length: n }, (_, i) => raw("untimed " + i, undefined)));
  const sqlite = await importSqliteQuietly();
  const real = openWritable(sqlite, db, () => {})!;
  let probes = 0;
  const counted = new Proxy(real, {
    get(target, key) {
      if (key === "prepare") {
        return (text: string) => {
          const statement = target.prepare(text);
          if (!text.includes("max(id)")) return statement;
          return new Proxy(statement, {
            get(s, k) {
              if (k === "get") return (...args: unknown[]) => (probes++, (s.get as (...a: unknown[]) => unknown)(...args));
              const value = Reflect.get(s, k) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(s) : value;
            },
          }) as StatementSync;
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as DatabaseSync;
  const writer = new ArchiveWriter(counted);
  try {
    await writer.fill(dir, [file], { stop: () => false });
    assert.equal(Number((real.prepare("SELECT count(*) AS n FROM rows").get() as { n: number }).n), n);
  } finally {
    writer.close();
  }
  return probes;
}

test("timestamp-less prompts fill in linear time: slot searches grow with the row count, not its square", async () => {
  const small = await slotProbes(1000);
  const large = await slotProbes(4000);
  // Quadratic spilling from second 0 tries every full second again: about n * n / 128 probes.
  assert.ok(large <= 4 * small * 1.5, "1,000 rows: " + small + " probes, 4,000 rows: " + large);
  assert.ok(large < 3 * 4000, "about one probe per row: " + large);
});
