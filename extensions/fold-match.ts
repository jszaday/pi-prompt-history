/**
 * Fuzzy matching over text that was case-folded once, when it was stored.
 *
 * pi-tui's `fuzzyFilter` calls `toLowerCase()` on every item's text for every
 * keystroke, which dominates the cost of a search over long prompts. This is
 * the same algorithm with the folding moved out: the scoring, the token rules,
 * the swapped letters/digits form and the stable ordering are copied from
 * pi-tui's `fuzzy.js` (pi-tui 1.12.0), and `test/fold-match.test.ts` pins the
 * results to pi-tui's own on a synthetic set. If pi-tui changes its scoring,
 * that test fails and this file follows.
 *
 * Mirrors pi-tui 1.12.0. The peer dependency is "*", so the parity test is the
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

/** pi-tui's anchor: the query's leading run of at least two letters or digits, else the whole query. */
const ANCHOR = /^(?:[a-z]{2,}|[0-9]{2,})/;

/** One folded query string with everything matching needs, worked out once per query, not per entry. */
interface PreparedQuery {
  lower: string;
  /** Code points, not code units: pi-tui aligns one position per code point. */
  chars: string[];
  anchor: string;
  /** The anchor is the whole query and every character is one code unit, so an occurrence is its own alignment. */
  verbatim: boolean;
  floor: number;
}

/**
 * A lower bound on the score of any alignment that starts after the first code unit, less the part that grows with the
 * start: such an alignment scores at least `floor + 0.1 * chars.length * start`.
 *
 * Why: position k is at or after `start + k`, so the later-match penalties sum to at least
 * `0.1 * (chars.length * start + 0 + 1 + ... + (chars.length - 1))`. The first character gains at most the boundary
 * reward, -10. Character k >= 1 gains most when it ends an unbroken run, -5 * k, plus -10 if the query's character before
 * it is a boundary; a character after a gap gets at best +2 - 10 = -8, which is worse than -5 * k for k >= 2. For
 * k = 1 a gap would beat -5, but the alignments searched all start with the anchor, whose first two characters are
 * adjacent (an astral first character leaves a gap of +2 with no boundary reward, which is worse too). A contiguous
 * occurrence of an ASCII query at a word boundary scores exactly the bound, so it cannot be raised.
 */
function scoreFloor(chars: string[]): number {
  let floor = chars.length > 0 ? -10 : 0;
  for (let k = 1; k < chars.length; k++) {
    floor += 0.1 * k - 5 * k - (BOUNDARY.test(chars[k - 1]!) ? 10 : 0);
  }
  return floor;
}

function prepareQuery(lower: string): PreparedQuery {
  const chars = Array.from(lower);
  const anchor = ANCHOR.exec(lower)?.[0] ?? lower;
  return { lower, chars, anchor, verbatim: anchor === lower && chars.length === lower.length, floor: scoreFloor(chars) };
}

/** Greedy alignment from `start`: each query character at its first occurrence after the previous one. */
function alignFrom(chars: string[], textLower: string, start: number, positions: number[]): boolean {
  let next = start;
  for (let k = 0; k < chars.length; k++) {
    const i = textLower.indexOf(chars[k]!, next);
    if (i === -1) return false;
    positions[k] = i;
    next = i + 1;
  }
  return true;
}

/** `below`: a score at or above it is of no use to the caller, so the search need not look for one. */
function matchQuery(query: PreparedQuery, textLower: string, below = Infinity): FoldedMatch {
  const { lower, chars, anchor, verbatim, floor } = query;
  if (lower.length === 0) {
    return { matches: true, score: 0 };
  }
  if (lower.length > textLower.length) {
    return { matches: false, score: 0 };
  }
  const positions = new Array<number>(chars.length);
  if (!alignFrom(chars, textLower, 0, positions)) {
    return { matches: false, score: 0 };
  }
  let score = scorePositions(textLower, positions);
  // The greedy alignment can scatter the query over an earlier, unrelated part of the text, so also align from every
  // later occurrence of the anchor and keep the best score. An occurrence starting past `reach` cannot score below
  // the best so far (see `scoreFloor`), so the search stops there instead of reading the whole text. The 1e-6 absorbs
  // floating-point rounding in the summed penalties.
  const reach = () => Math.floor((Math.min(score, below) - floor + 1e-6) / (0.1 * chars.length));
  for (let from = positions[0]! + 1; from <= reach(); ) {
    const end = reach() + anchor.length;
    const start = (end >= textLower.length ? textLower : textLower.slice(0, end)).indexOf(anchor, from);
    if (start === -1) break;
    if (verbatim) {
      for (let k = 0; k < positions.length; k++) positions[k] = start + k;
    } else if (!alignFrom(chars, textLower, start, positions)) {
      break; // a later start has even less text left
    }
    score = Math.min(score, scorePositions(textLower, positions));
    from = start + 1;
  }
  if (lower === textLower) {
    score -= 100;
  }
  return { matches: true, score };
}

/** A query token with the folding and the letters/digits swap worked out once per query, not per entry. */
interface PreparedToken {
  primary: PreparedQuery;
  swapped: PreparedQuery | undefined;
}

function prepareToken(token: string): PreparedToken {
  const lower = fold(token);
  const parts = lower.match(/^([a-z]+)([0-9]+)$/) ?? lower.match(/^([0-9]+)([a-z]+)$/);
  return { primary: prepareQuery(lower), swapped: parts ? prepareQuery(`${parts[2]}${parts[1]}`) : undefined };
}

function matchPrepared(token: PreparedToken, textLower: string): FoldedMatch {
  const primary = matchQuery(token.primary, textLower);
  if (!token.swapped) return primary;
  // Tried even when the query matches: in a long text it nearly always matches somewhere.
  // It wins only below `primary.score - 5`.
  const swapped = matchQuery(token.swapped, textLower, primary.matches ? primary.score - 5 : Infinity);
  if (!swapped.matches) return primary;
  const score = swapped.score + 5;
  return primary.matches && primary.score <= score ? primary : { matches: true, score };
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
