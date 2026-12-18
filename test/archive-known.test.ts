import assert from "node:assert/strict";
import { test } from "node:test";
import { ArchiveLister, KnownTexts } from "../extensions/archive-known.ts";
import type { ArchiveHit, PromptArchive } from "../extensions/history-archive.ts";

// The store's dedupe keys skip archive matches already listed. Building them costs a pass over up to
// MAX_HISTORY prompts, so they are built on the archive search's first lookup, never without an archive.

test("the keys are built on the first lookup only, and rebuilt from the current entries after a reset", () => {
  let entries = [{ text: "Alpha" }, { text: "beta" }];
  let built = 0;
  const known = new KnownTexts(() => (built++, entries));
  assert.equal(known.built, false);
  assert.equal(known.has("  Alpha\n"), true, "by dedupe key: trimmed, newlines dropped");
  assert.equal(known.has("gamma"), false);
  assert.equal(built, 1, "one build for any number of lookups");
  entries = [{ text: "gamma" }];
  known.reset();
  assert.equal(known.built, false);
  assert.equal(known.has("gamma"), true);
  assert.equal(known.has("Alpha"), false);
  assert.equal(built, 2);
});

const handlers = { onRows: (_hits: ArchiveHit[]) => {}, onDone: () => {} };

test("without an archive, starting searches never builds the keys or reads the entries", () => {
  let reads = 0;
  const lister = new ArchiveLister(() => (reads++, [{ text: "alpha one" }]));
  for (const q of ["a", "al", "alp", "alph"]) lister.start(q, undefined, handlers);
  lister.refresh(1);
  lister.start("alpha", undefined, handlers);
  assert.equal(lister.known.built, false);
  assert.equal(reads, 0);
});

test("with an archive, its search builds them; a refresh drops them and the next search sees the new entries", () => {
  let entries = [{ text: "alpha one" }];
  const lookups: boolean[] = [];
  const notAfters: (number | undefined)[] = [];
  const archive = {
    search: (_q: string, _limit: number, isKnown: (text: string) => boolean, notAfter?: number) => {
      lookups.push(isKnown(" alpha one\n"), isKnown("alpha three"));
      notAfters.push(notAfter);
      return { hits: [], next: undefined, cancel: () => {} };
    },
  } as unknown as PromptArchive;
  const lister = new ArchiveLister(() => entries);
  lister.start("   ", archive, handlers);
  assert.deepEqual(lookups, [], "a blank query does not search");
  lister.start("alp", archive, handlers);
  assert.deepEqual(lookups, [true, false]);
  entries = [{ text: "alpha one" }, { text: "alpha three" }];
  lister.refresh(42);
  assert.equal(lister.known.built, false);
  lister.start("alp", archive, handlers);
  assert.deepEqual(lookups.slice(-2), [true, true]);
  assert.deepEqual(notAfters, [undefined, 42]);
});
