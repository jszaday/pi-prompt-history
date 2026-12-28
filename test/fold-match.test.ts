import assert from "node:assert/strict";
import { test } from "node:test";
import { fuzzyFilter, fuzzyMatch } from "@earendil-works/pi-tui";
import { fold, foldedFilter, foldedMatch } from "../extensions/fold-match.ts";

// Parity with pi-tui: every result below is compared with pi-tui's own fuzzyMatch and fuzzyFilter run on the original text.

let seed = 20261217;
const rand = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

// Case variants, separators the scorer rewards, digits, and characters whose lowercase form is not a one-to-one mapping
// (İ becomes two code units, Σ becomes a final sigma by context, ß and ǅ have no simple fold), plus two-byte and astral text.
const WORDS = [
  "refactor", "Refactor", "REFACTOR", "the", "The", "Prompt", "history", "History", "search", "Search", "fuzzy", "match", "Match",
  "src/index.ts", "foo-bar", "foo_bar", "Foo.Bar", "a:b", "x1", "v2", "42", "7up", "abc123", "123abc", "Opus", "openrouter", "claude-opus",
  "İstanbul", "İSTANBUL", "ΟΔΥΣΣΕΥΣ", "Σίσυφος", "straße", "STRASSE", "Ǆungla", "ǅ", "ÉCOLE", "école", "naïve", "NAÏVE", "日本語", "ＦＵＬＬ", "ﬁne", "ÀÉÎÕÜ", "😀", "𝐀𝐁𝐂",
];
const SEPARATORS = [" ", " ", " ", "\n", "\t", "  ", " / ", ", "];

function synthText(): string {
  const n = 1 + Math.floor(rand() * 40);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(pick(WORDS), pick(SEPARATORS));
  return parts.join("").trim();
}

const items = Array.from({ length: 600 }, () => {
  const text = synthText();
  return { text, folded: fold(text) };
});
// Edge texts: one character, exactly a query, empty-ish, very long.
for (const text of ["a", "A", "refactor", "REFACTOR", "İ", "Σ", "ΑΣ", "x".repeat(5000) + "Needle"]) items.push({ text, folded: fold(text) });

const QUERIES = [
  "r", "R", "re", "ref", "Refa", "REFACTOR", "refactor", "rfctr", "the prompt", "The Prompt", "fuzzy match", "fuzzy/match", "  history  ",
  "src/index", "foo bar", "foo-bar", "x1", "1x", "v2", "2v", "abc123", "123abc", "abc 123", "ab12", "12ab", "a1b2", "42", "7up", "up7",
  "i", "İ", "i̇", "istanbul", "İSTANBUL", "İs", "σ", "Σ", "ς", "οδυσσευς", "ΟΔΥΣΣΕΥΣ", "σίσυφος", "straße", "strasse", "STRASSE", "ß", "ǆ", "ǅ", "Ǆ",
  "école", "ECOLE", "É", "é", "naïve", "NAIVE", "日本", "語", "ｆｕｌｌ", "FULL", "ﬁ", "fi", "😀", "𝐀", "a", "zzzz", "needle", "NEEDLE", "x needle",
  "opus", "open opus", "opus55", "55opus", "claude4", "a😀", "😀😀", "  ", "", "/", " / ", "a/ /b",
];

test("fold is String.prototype.toLowerCase, including contextual and length-changing mappings", () => {
  assert.equal(fold("İ").length, 2, "İ folds to two code units, so folded positions are not original positions");
  assert.equal(fold("ΑΣ"), "ας", "a final sigma depends on the whole string, so the text is folded whole");
  assert.equal(fold("Σ"), "σ");
  assert.equal(fold("ß"), "ß", "toLowerCase does not fold ß to ss");
  assert.equal(fold("ǅ"), "ǆ");
});

test("foldedMatch equals pi-tui's fuzzyMatch in match and score, for every query and text", () => {
  let matched = 0;
  for (const { text, folded } of items) {
    for (const q of QUERIES) {
      const want = fuzzyMatch(q, text);
      const got = foldedMatch(q, folded);
      assert.deepEqual(got, want, `query ${JSON.stringify(q)} on ${JSON.stringify(text.slice(0, 80))}`);
      if (want.matches) matched++;
    }
  }
  assert.ok(matched > 2000, `the set must exercise matches, saw ${matched}`);
});

test("foldedFilter returns pi-tui's fuzzyFilter result, in the same order, for every query", () => {
  let nonEmpty = 0;
  let reordered = 0;
  for (const q of QUERIES) {
    const want = fuzzyFilter(items, q, (item) => item.text);
    const got = foldedFilter(items, q);
    assert.equal(got.length, want.length, `count for ${JSON.stringify(q)}`);
    for (let i = 0; i < want.length; i++) {
      // Identity, not equality: texts repeat, so equal text in another place would still be a different item.
      assert.equal(got[i], want[i], `position ${i} for ${JSON.stringify(q)}`);
    }
    if (want.length > 0) nonEmpty++;
    if (want.length > 1 && want.some((item, i) => item !== items.filter((x) => want.includes(x))[i])) reordered++;
  }
  assert.ok(nonEmpty > 40, `most queries must match something, saw ${nonEmpty}`);
  assert.ok(reordered > 20, `scoring must change the input order for the set to pin ranking, saw ${reordered}`);
});

test("an empty or blank query returns the very array it was given, as pi-tui does", () => {
  assert.equal(foldedFilter(items, ""), items);
  assert.equal(foldedFilter(items, "   "), items);
  assert.equal(fuzzyFilter(items, "   ", (i) => i.text), items);
});

test("the matcher reads the stored folded text, not the original", () => {
  // A deliberate mismatch proves which field is read: the original has no "x", the folded text does.
  const probe = [{ text: "nothing here", folded: "x marks it" }];
  assert.equal(foldedFilter(probe, "x").length, 1);
  assert.equal(foldedFilter([{ text: "x", folded: "nothing here" }], "x").length, 0);
});

test("the parity set discriminates: a changed score weight reorders results, so the comparison would fail", () => {
  // Negative control for the ordering assertions above: re-rank with a plain substring-position score and the order differs from pi-tui's.
  const q = "the prompt";
  const want = fuzzyFilter(items, q, (item) => item.text);
  const naive = items.filter((i) => i.folded.includes("the")).sort((a, b) => a.folded.indexOf("the") - b.folded.indexOf("the"));
  assert.ok(want.length > 1);
  assert.notDeepEqual(naive.slice(0, want.length), want);
});

// Long texts, where a contiguous occurrence of the query can sit far from the start, close behind the first, or
// at a word boundary after one that is not: the cases a bound on how far to look for the best alignment could get wrong.
test("foldedMatch equals pi-tui's fuzzyMatch on long texts with the query at varied places", () => {
  const filler = (n: number) => Array.from({ length: n }, () => pick(["lorem", "ipsum", "dolor", "sit", "amet", "x", "qq", "zz-"])).join(" ");
  const needles = ["needle", "ne", "a", "n-d", "ab12", "x y", "é"];
  const texts: string[] = [];
  for (let i = 0; i < 400; i++) {
    const needle = pick(needles);
    const parts: string[] = [filler(Math.floor(rand() * 30))];
    for (let k = Math.floor(rand() * 4); k >= 0; k--) {
      // Directly after the filler (a boundary), glued to it (none), or a few characters later.
      parts.push(pick(["", " ", "-", "xx"]) + needle, filler(Math.floor(rand() * 200)));
    }
    texts.push(parts.join(" "));
  }
  let late = 0;
  for (const text of texts) {
    const folded = fold(text);
    for (const q of ["needle", "ne", "a", "n-d", "ab12", "x y", "é", "nd", "lorem needle", "ipsum", "zz"]) {
      assert.deepEqual(foldedMatch(q, folded), fuzzyMatch(q, text), `query ${JSON.stringify(q)} on ${JSON.stringify(text.slice(0, 60))}`);
    }
    if (folded.lastIndexOf("needle") > 400 && folded.indexOf("needle") !== folded.lastIndexOf("needle")) late++;
  }
  assert.ok(late > 20, `the set must put the query late in long texts, saw ${late}`);
});

// The anchor alignments and the swapped letters/digits form on a small alphabet, where repeated anchors, ties and
// gapped alignments that beat contiguous ones are common. Texts run to thousands of characters.
test("foldedMatch and foldedFilter equal pi-tui's on generated texts and queries with repeated anchors", () => {
  const atoms = ["a", "a", "b", "b", "1", "2", " ", " ", "-", "_", ".", "/", ":", "x", "x", "x", "é", "İ", "Σ", "😀", "𝐀", "ab", "ab1", "12", "A"];
  const run = (n: number) => Array.from({ length: n }, () => pick(atoms)).join("");
  const generated = Array.from({ length: 150 }, () => {
    const motif = run(2 + Math.floor(rand() * 5));
    const parts: string[] = [];
    for (let k = Math.floor(rand() * 12); k >= 0; k--) {
      parts.push(pick([motif, motif.slice(0, 2), ""]), rand() < 0.5 ? "x".repeat(Math.floor(rand() * 400)) : run(Math.floor(rand() * 60)));
    }
    const text = parts.join("");
    return { text, folded: fold(text) };
  });
  const queries = ["ab", "ab1", "ab12", "1ab", "12ab", "a1", "1a", "ab-1", "ab x", "a-b", "-ab", "xx", "xxa", "éa", "a😀", "😀a", "😀😀", "𝐀ab", "aa", "aaa", "abab"];
  for (let i = 0; i < 150; i++) {
    // A query cut from a text, contiguous or with characters skipped, so that it matches somewhere.
    const chars = Array.from(pick(generated).text);
    let at = Math.floor(rand() * chars.length);
    let q = "";
    for (let n = 1 + Math.floor(rand() * 7); n > 0 && at < chars.length; n--) {
      q += chars[at]!;
      at += rand() < 0.7 ? 1 : 1 + Math.floor(rand() * 30);
    }
    queries.push(q);
  }
  let matched = 0;
  for (const q of queries) {
    for (const { text, folded } of generated) {
      const want = fuzzyMatch(q, text);
      assert.deepEqual(foldedMatch(q, folded), want, `query ${JSON.stringify(q)} on ${JSON.stringify(text.slice(0, 80))}`);
      if (want.matches) matched++;
    }
    const want = fuzzyFilter(generated, q, (item) => item.text);
    const got = foldedFilter(generated, q);
    assert.equal(got.length, want.length, `count for ${JSON.stringify(q)}`);
    want.forEach((item, i) => assert.equal(got[i], item, `position ${i} for ${JSON.stringify(q)}`));
  }
  assert.ok(matched > 5000, `the set must exercise matches, saw ${matched}`);
});

// The bound on how far to look for a better alignment. A scattered alignment sets the best score G; a contiguous
// occurrence at a word boundary further on scores the bound exactly, so it wins up to the last start the search may
// read. Sweeping the start across that edge makes the result flip from the occurrence's score to G, and a search that
// stops even one start early returns G for the last winner.
test("foldedMatch finds an occurrence that wins by the smallest margin, at the edge of the search bound", () => {
  for (const q of ["ab", "abc", "abcd", "abcdefgh", "ab1", "abc-d", "opus55", "a-b"]) {
    const scattered = Array.from(q).join("x".repeat(12));
    const G = fuzzyMatch(q, scattered).score;
    // The occurrence's score is `base + 0.1 * q.length * start`.
    const base = fuzzyMatch(q, " " + q).score - 0.1 * q.length;
    const edge = Math.floor((G - base) / (0.1 * q.length));
    let lastWinner = 0;
    let losers = 0;
    for (let start = Math.max(scattered.length + 1, edge - 30); start <= edge + 10; start++) {
      const text = scattered + "x".repeat(start - scattered.length - 1) + " " + q;
      const want = fuzzyMatch(q, text);
      assert.deepEqual(foldedMatch(q, fold(text)), want, `query ${q} with an occurrence at ${start} (edge ${edge})`);
      if (want.score < G) lastWinner = start;
      else losers++;
    }
    assert.ok(lastWinner >= edge - 1 && losers >= 1, `the sweep must cross the edge for ${q}: last winner ${lastWinner}, edge ${edge}`);
  }
});

// The same edge for the swapped form, whose search is also cut off at the score it must beat (the typed query's, less 5).
test("foldedMatch finds a swapped occurrence that wins by the smallest margin over the query as typed", () => {
  for (const [q, swapped] of [["opus55", "55opus"], ["55opus", "opus55"], ["ab12", "12ab"], ["1a", "a1"]] as const) {
    const scattered = Array.from(q).join("x".repeat(12));
    const typed = fuzzyMatch(q, scattered).score;
    const base = fuzzyMatch(swapped, " " + swapped).score - 0.1 * q.length + 5;
    const edge = Math.floor((typed - base) / (0.1 * q.length));
    let lastWinner = 0;
    let losers = 0;
    for (let start = Math.max(scattered.length + 1, edge - 30); start <= edge + 10; start++) {
      const text = scattered + "x".repeat(start - scattered.length - 1) + " " + swapped;
      const want = fuzzyMatch(q, text);
      assert.deepEqual(foldedMatch(q, fold(text)), want, `query ${q} with ${swapped} at ${start} (edge ${edge})`);
      if (want.score < typed) lastWinner = start;
      else losers++;
    }
    assert.ok(lastWinner >= edge - 1 && losers >= 1, `the sweep must cross the edge for ${q}: last winner ${lastWinner}, edge ${edge}`);
  }
});

test("foldedMatch takes pi-tui's anchor alignments and the swapped form of a query that already matches", () => {
  for (const [q, text] of [
    ["opus55", "anthropic anthropic/claude-opus-5-5"],
    ["55opus", "the sonnet-5-5 notes on opus 55"],
    ["opus55", "55 open pull requests use sonnet 5 and opus5"],
  ] as const) {
    assert.deepEqual(foldedMatch(q, fold(text)), fuzzyMatch(q, text), `query ${q} on ${text}`);
  }
});
