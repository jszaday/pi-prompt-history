// Small numeric helpers shared by the baseline scripts. Numbers only.
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return (sorted[lo] as number) + ((sorted[hi] as number) - (sorted[lo] as number)) * (pos - lo);
}

export function summarize(values: number[]) {
  const s = Float64Array.from(values).sort();
  const n = s.length;
  let sum = 0;
  for (const v of s) sum += v;
  return {
    n,
    sum,
    mean: n ? sum / n : NaN,
    min: n ? s[0] : NaN,
    p25: quantile(s, 0.25),
    p50: quantile(s, 0.5),
    p75: quantile(s, 0.75),
    p90: quantile(s, 0.9),
    p99: quantile(s, 0.99),
    max: n ? s[n - 1] : NaN,
  };
}

/** 101-point quantile table (q = 0, 0.01 ... 1) used by the synthetic generator for inverse-CDF sampling. */
export function table101(values: number[]): number[] {
  const s = Float64Array.from(values).sort();
  const out: number[] = [];
  for (let i = 0; i <= 100; i++) out.push(Math.round(quantile(s, i / 100)));
  return out;
}

/** Median, min, max, IQR (p75 - p25) and n of repeated measurements. */
export function repeats(values: number[]) {
  const s = Float64Array.from(values).sort();
  return { n: s.length, median: quantile(s, 0.5), min: s[0], max: s[s.length - 1], iqr: quantile(s, 0.75) - quantile(s, 0.25) };
}
