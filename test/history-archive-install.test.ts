import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The archive's worker must start where "pi install npm:..." puts the package: under node_modules,
// where Node refuses native type stripping. The main thread there is loaded by pi's own loader
// (jiti); this child stands in for it with the package's type-strip hooks.

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "prompt-history-install-")));
after(() => rmSync(root, { recursive: true, force: true }));

test("the archive fills and searches from the packed package installed under node_modules, printing nothing", () => {
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", root], { cwd: repo, encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const tarball = readdirSync(root).find((f) => f.endsWith(".tgz"));
  assert.ok(tarball, "npm pack wrote a tarball");
  const untar = spawnSync("tar", ["-xzf", join(root, tarball), "-C", root], { encoding: "utf8" });
  assert.equal(untar.status, 0, untar.stderr);
  const pkg = join(root, "node_modules", "@jszaday", "pi-prompt-history");
  mkdirSync(join(pkg, ".."), { recursive: true });
  renameSync(join(root, "package"), pkg);

  const sessions = join(root, "sessions");
  mkdirSync(sessions);
  const line = JSON.stringify({ type: "message", id: "1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "archived from node_modules" } });
  writeFileSync(join(sessions, "a.jsonl"), line + "\n");
  const extensions = join(pkg, "extensions");
  const script = [
    'import { pathToFileURL } from "node:url";',
    "const ext = " + JSON.stringify(extensions) + ";",
    'const hooks = await import(pathToFileURL(ext + "/type-strip-hooks.mjs").href);',
    "hooks.quietExperimentalWarnings();",
    'hooks.registerTypeStripping(pathToFileURL(ext).href + "/");',
    'const m = await import(pathToFileURL(ext + "/history-archive.ts").href);',
    "const a = await m.openArchive(" + JSON.stringify(join(root, "archive.sqlite")) + ", { onProblem: (x) => console.error(x) });",
    "if (!a) process.exit(3);",
    "await a.fill(" + JSON.stringify(sessions) + ", [" + JSON.stringify(join(sessions, "a.jsonl")) + "]);",
    'console.log(JSON.stringify(a.search("node_modules", 10, () => false, undefined, Infinity).hits.map((h) => h.text)));',
    "await a.close();",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", cwd: root });
  assert.equal(child.stderr, "");
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), ["archived from node_modules"]);
});
