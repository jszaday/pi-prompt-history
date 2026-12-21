import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchiveLister, KnownTexts, type ListedTexts } from "../extensions/archive-known.ts";
import type { ArchiveHit, PromptArchive } from "../extensions/history-archive.ts";

// Archive matches already listed are skipped. The store's own prompts are looked up in the store's
// dedupe index, which it keeps as prompts arrive, so the first match never builds keys over up to
// MAX_HISTORY prompts. Imported prompts (from other tools) get keys of their own, added once per
// entry, ahead of the search when the lister is refreshed.

/** An entry that counts how often its text is read (each key built reads it). */
function counted(text: string, reads: { n: number }): { text: string } {
  return {
    get text() {
      reads.n++;
      return text;
    },
  };
}

function listed(stored: string[], imported: { text: string }[], calls = { stored: 0, imported: 0 }): ListedTexts {
  return {
    stored: (text) => (calls.stored++, stored.includes(text.trim())),
    imported: () => (calls.imported++, imported),
  };
}

test("the store's prompts are looked up in the store; imported prompts are keyed once each, by dedupe key", () => {
  const reads = { n: 0 };
  const imported = [counted("Alpha\nimported", reads)];
  const calls = { stored: 0, imported: 0 };
  const known = new KnownTexts(listed(["beta stored"], imported, calls));
  assert.equal(known.has("beta stored"), true);
  assert.equal(reads.n, 0, "a stored prompt builds no keys");
  assert.equal(known.has("  Alpha\nimported "), true, "by dedupe key: trimmed");
  assert.equal(known.has("Alphaimported"), false, "newlines are part of the key");
  assert.equal(known.has("gamma"), false);
  assert.equal(reads.n, 1, "one key per imported entry for any number of lookups");
  imported.push(counted("delta imported", reads));
  known.reset();
  assert.equal(known.built, false);
  assert.equal(known.has("delta imported"), true);
  assert.equal(known.has("Alpha\nimported"), true);
  assert.equal(reads.n, 2, "after a reset only the new imported entry is keyed");
  assert.equal(calls.imported, 2);
});

const handlers = { onRows: (_hits: ArchiveHit[]) => {}, onDone: () => {} };

test("without an archive, starting searches and refreshing never read the listed prompts", () => {
  const calls = { stored: 0, imported: 0 };
  const queued: (() => void)[] = [];
  const lister = new ArchiveLister(listed(["alpha one"], [], calls), undefined, (run) => queued.push(run));
  for (const q of ["a", "al", "alp", "alph"]) lister.start(q, undefined, handlers);
  lister.refresh(1, false);
  lister.start("alpha", undefined, handlers);
  for (const run of queued.splice(0)) run();
  assert.equal(lister.known.built, false);
  assert.deepEqual(calls, { stored: 0, imported: 0 });
});

test("with an archive, a refresh keys the imported prompts on a later tick, once for any number of refreshes", () => {
  const reads = { n: 0 };
  const imported = [counted("alpha imported", reads)];
  const queued: (() => void)[] = [];
  const lister = new ArchiveLister(listed([], imported), undefined, (run) => queued.push(run));
  for (let i = 0; i < 5; i++) lister.refresh(i, true);
  assert.equal(queued.length, 1, "one scheduled build for a burst of store notifications");
  assert.equal(reads.n, 0, "not on the notifying call");
  queued.shift()!();
  assert.equal(lister.known.built, true);
  assert.equal(reads.n, 1);
  lister.refresh(9, true);
  queued.shift()!();
  assert.equal(reads.n, 1, "entries already keyed are not keyed again");
});

test("with an archive, its search looks texts up; a refresh passes the new cutoff and the next search sees new entries", () => {
  const stored = ["alpha one"];
  const lookups: boolean[] = [];
  const notAfters: (number | undefined)[] = [];
  const archive = {
    page: (_q: string, _limit: number, isKnown: (text: string) => boolean, notAfter?: number) => {
      lookups.push(isKnown(" alpha one\n"), isKnown("alpha three"));
      notAfters.push(notAfter);
      return { hits: [], next: undefined, cancel: () => {} };
    },
  } as unknown as PromptArchive;
  const lister = new ArchiveLister(listed(stored, []), undefined, () => {});
  lister.start("   ", archive, handlers);
  assert.deepEqual(lookups, [], "a blank query does not search");
  lister.start("alp", archive, handlers);
  assert.deepEqual(lookups, [true, false]);
  stored.push("alpha three");
  lister.refresh(42, true);
  lister.start("alp", archive, handlers);
  assert.deepEqual(lookups.slice(-2), [true, true]);
  assert.deepEqual(notAfters, [undefined, 42]);
});
