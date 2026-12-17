/**
 * Fuzzy matching over text that was case-folded once, when it was stored.
 *
 * pi-tui's `fuzzyFilter` calls `toLowerCase()` on every item's text for every
 * keystroke, which dominates the cost of a search over long prompts. This is
 * the same algorithm with the folding moved out: the scoring, the token rules,
 * the swapped letters/digits retry and the stable ordering are copied from
 * pi-tui's `fuzzy.js` (pi-tui 1.10.0), and `test/fold-match.test.ts` pins the
 * results to pi-tui's own on a synthetic set. If pi-tui changes its scoring,
 * that test fails and this file follows.
 *
 * Mirrors pi-tui 1.10.0. The peer dependency is "*", so the parity test is the
 * guard against drift: it runs against whichever pi-tui is installed.
 *
 * Folding is `String.prototype.toLowerCase()`, exactly what pi-tui uses, not
 * locale-aware or full Unicode case folding: it maps "İ" to two code units and
 * "Σ" to a final sigma by context, so folded text can differ in length from the
 * original. Match positions are therefore positions in the folded text, as in
 * pi-tui. Pure and dependency-free (no pi, no fs).
 */

export interface FoldedMatch {
  matches: boolean;
  score: number;
}

/** The folding pi-tui applies to both the query and each item's text. */
export function fold(text: string): string {
  const lower = text.toLowerCase();
  // Already lowercase: hand back the original, so the stored entry holds one string, not two equal copies.
  return lower === text ? text : lower;
}

const BOUNDARY = /[\s\-_./:]/;

function scorePositions(textLower: string, positions: number[]): number {
  let score = 0;
  let lastMatchIndex = -1;
  let consecutiveMatches = 0;
  for (const i of positions) {
    // Reward consecutive matches
    if (lastMatchIndex === i - 1) {
      consecutiveMatches++;
      score -= consecutiveMatches * 5;
    } else {
      consecutiveMatches = 0;
      // Penalize gaps
      if (lastMatchIndex >= 0) {
        score += (i - lastMatchIndex - 1) * 2;
      }
    }
    // Reward word boundary matches
    if (i === 0 || BOUNDARY.test(textLower[i - 1]!)) {
      score -= 10;
    }
    // Slight penalty for later matches
    score += i * 0.1;
    lastMatchIndex = i;
  }
  return score;
}

function matchQuery(normalizedQuery: string, textLower: string): FoldedMatch {
  if (normalizedQuery.length === 0) {
    return { matches: true, score: 0 };
  }
  if (normalizedQuery.length > textLower.length) {
    return { matches: false, score: 0 };
  }
  // Greedy alignment: each query character at its first occurrence after the previous one.
  const positions: number[] = [];
  let lastMatchIndex = -1;
  for (let queryIndex = 0; queryIndex < normalizedQuery.length; queryIndex++) {
    const i = textLower.indexOf(normalizedQuery[queryIndex]!, lastMatchIndex + 1);
    if (i === -1) {
      return { matches: false, score: 0 };
    }
    positions.push(i);
    lastMatchIndex = i;
  }
  let score = scorePositions(textLower, positions);
  // The greedy alignment can scatter the query over an earlier, unrelated part of the text;
  // also score every contiguous occurrence and keep the best alignment.
  for (let start = textLower.indexOf(normalizedQuery); start !== -1; start = textLower.indexOf(normalizedQuery, start + 1)) {
    for (let k = 0; k < positions.length; k++) {
      positions[k] = start + k;
    }
    score = Math.min(score, scorePositions(textLower, positions));
  }
  if (normalizedQuery === textLower) {
    score -= 100;
  }
  return { matches: true, score };
}

/** A query token with the folding and the letters/digits swap worked out once per query, not per entry. */
interface PreparedToken {
  lower: string;
  swapped: string;
}

function prepareToken(token: string): PreparedToken {
  const lower = fold(token);
  const alphaNumeric = lower.match(/^(?<letters>[a-z]+)(?<digits>[0-9]+)$/);
  const numericAlpha = lower.match(/^(?<digits>[0-9]+)(?<letters>[a-z]+)$/);
  const swapped = alphaNumeric
    ? `${alphaNumeric.groups?.digits ?? ""}${alphaNumeric.groups?.letters ?? ""}`
    : numericAlpha
      ? `${numericAlpha.groups?.letters ?? ""}${numericAlpha.groups?.digits ?? ""}`
      : "";
  return { lower, swapped };
}

function matchPrepared(token: PreparedToken, textLower: string): FoldedMatch {
  const primary = matchQuery(token.lower, textLower);
  if (primary.matches || !token.swapped) return primary;
  const swapped = matchQuery(token.swapped, textLower);
  return swapped.matches ? { matches: true, score: swapped.score + 5 } : primary;
}

/** pi-tui's `fuzzyMatch(query, text)`, with `folded` being `fold(text)`. */
export function foldedMatch(query: string, folded: string): FoldedMatch {
  return matchPrepared(prepareToken(query), folded);
}

/**
 * pi-tui's `fuzzyFilter(items, query, (item) => item.text)`, reading each
 * item's pre-folded text: whitespace- and slash-separated tokens must all match,
 * best (lowest) score first, ties in input order. An empty query returns `items` itself.
 */
export function foldedFilter<T extends { folded: string }>(items: T[], query: string): T[] {
  if (!query.trim()) {
    return items;
  }
  const tokens = query
    .trim()
    .split(/[\s/]+/)
    .filter((t) => t.length > 0)
    .map(prepareToken);
  if (tokens.length === 0) {
    return items;
  }
  const results: { item: T; totalScore: number }[] = [];
  for (const item of items) {
    let totalScore = 0;
    let allMatch = true;
    for (const token of tokens) {
      const match = matchPrepared(token, item.folded);
      if (match.matches) {
        totalScore += match.score;
      } else {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      results.push({ item, totalScore });
    }
  }
  results.sort((a, b) => a.totalScore - b.totalScore);
  return results.map((r) => r.item);
}
