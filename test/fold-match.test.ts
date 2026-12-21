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
  "opus", "open opus", "  ", "", "/", " / ", "a/ /b",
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

// The bound on how far to look for a contiguous occurrence. A scattered alignment ("a", then "b" far on) sets the best
// score G; a contiguous occurrence at a word boundary starting at `start >= 1` then beats G exactly when
// floor + 5 * length + 0.1 * length * start < G, so sweeping `start` across that edge makes the result flip from the
// occurrence's score to G. A bound that stops early by more than its slack returns G for a start that should win.
// The bound is slack on purpose and by construction: `floor` is the score at start 0, where the first character also
// counts as a consecutive match (5 more per query character than any later start, hence the `5 * length`), and the
// shipped margin adds 1 to that. So the search reaches 50 + 10 / length starts (5 * length + 1 in score) past the last winner, and no
// result can tell the shipped bound from one tightened by less than that (a margin of 0, stopping at rather than after
// the last start, a window one character short, any margin down to about -5 * length): those are equivalent mutants, not gaps in this test. Margins of -10 or lower are caught by the parity tests, and of -20 or lower by this one too.
test("foldedMatch finds a contiguous occurrence that wins by the smallest margin, at the edge of the search bound", () => {
  for (const q of ["ab", "abc", "abcd"]) {
    const scattered = "a" + "x".repeat(30) + q[1] + "x" + q.slice(2);
    const G = fuzzyMatch(q, scattered).score;
    const floor = fuzzyMatch(q, q).score + 100; // an occurrence at the very start of a text, with the boundary reward
    const edge = Math.floor((G - floor - 5 * q.length) / (0.1 * q.length));
    let winners = 0;
    let losers = 0;
    for (let start = edge - 40; start <= edge + 10; start++) {
      const text = scattered + "x".repeat(start - scattered.length - 1) + " " + q;
      assert.equal(text.indexOf(" " + q) + 1, start);
      const want = fuzzyMatch(q, text);
      assert.deepEqual(foldedMatch(q, fold(text)), want, `query ${q} with an occurrence at ${start} (edge ${edge})`);
      if (want.score < G) winners++;
      else losers++;
    }
    assert.ok(winners >= 20 && losers >= 1, `the sweep must cross the edge for ${q}: ${winners} winners, ${losers} losers`);
  }
});
