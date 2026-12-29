/**
 * Cohort statistics on per-sample summary values (frequencies, MFIs), dependency-free.
 *
 * Conventions shared by every test:
 * - Differences are always a - b (as in R), so pass the treatment group first for "up = positive".
 * - All p-values are two-sided.
 * - Non-finite observations are dropped (pairwise for paired tests).
 * - A test that is undefined for the data (too few observations, zero variance) returns null for the
 *   statistic and p-value instead of NaN or a misleading 0/1; Benjamini-Hochberg skips nulls.
 */

export interface SampleMetadataRow {
  sampleId: string;
  sampleName: string;
  condition: string;
  donor?: string;
  timepoint?: string;
  batch?: string;
  well?: string;
  replicate?: number;
  qcPassed?: boolean;
  role?: string;
}

// ---------------------------------------------------------------------------
// Special functions
// ---------------------------------------------------------------------------

const EPS = 1e-16;
const TINY = 1e-300;
const LANCZOS_G7 = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** ln Gamma(x) for x > 0 (Lanczos g = 7, n = 9; ~1e-15 relative). */
function lnGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let sum = LANCZOS_G7[0];
  for (let i = 1; i < 9; i++) sum += LANCZOS_G7[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Regularized incomplete beta I_x(a, b); `y` is 1 - x, passed separately to avoid cancellation. */
function incompleteBeta(a: number, b: number, x: number, y: number): number {
  if (x <= 0) return 0;
  if (y <= 0) return 1;
  // Flip at most once: rounding can make both sides look past the switch point.
  return x > (a + 1) / (a + b + 2)
    ? 1 - betaContinuedFraction(b, a, y, x)
    : betaContinuedFraction(a, b, x, y);
}

/** I_x(a, b) by Lentz's continued fraction; fast for x below about (a + 1) / (a + b + 2). */
function betaContinuedFraction(a: number, b: number, x: number, y: number): number {
  const front = Math.exp(
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(y),
  );
  const guard = (v: number): number => (Math.abs(v) < TINY ? TINY : v);
  let c = 1;
  let d = 1 / guard(1 - ((a + b) * x) / (a + 1));
  let h = d;
  for (let m = 1; m <= 100_000; m++) {
    const m2 = 2 * m;
    let coef = (m * (b - m) * x) / ((a - 1 + m2) * (a + m2));
    d = 1 / guard(1 + coef * d);
    c = guard(1 + coef / c);
    h *= d * c;
    coef = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + 1 + m2));
    d = 1 / guard(1 + coef * d);
    c = guard(1 + coef / c);
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 3 * EPS) break;
  }
  return (front * h) / a;
}

/** Regularized upper incomplete gamma Q(a, x). */
function upperGamma(a: number, x: number): number {
  if (x <= 0) return 1;
  const front = Math.exp(a * Math.log(x) - x - lnGamma(a));
  if (x < a + 1) {
    let term = 1 / a;
    let sum = term;
    for (let n = 1; n <= 100_000; n++) {
      term *= x / (a + n);
      sum += term;
      if (term < sum * EPS) break;
    }
    return 1 - front * sum;
  }
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 100_000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 3 * EPS) break;
  }
  return front * h;
}

const clampP = (p: number): number => Math.min(1, Math.max(0, p));
const normalTwoSided = (z: number): number => clampP(upperGamma(0.5, (z * z) / 2));
const chiSquareUpper = (x: number, df: number): number => clampP(upperGamma(df / 2, x / 2));
const studentTwoSided = (t: number, df: number): number => {
  const denom = df + t * t;
  return clampP(incompleteBeta(df / 2, 0.5, df / denom, (t * t) / denom));
};
const fisherFUpper = (f: number, df1: number, df2: number): number => {
  const denom = df2 + df1 * f;
  return clampP(incompleteBeta(df2 / 2, df1 / 2, df2 / denom, (df1 * f) / denom));
};

// ---------------------------------------------------------------------------
// Studentized range (Tukey) and Dunnett distributions by deterministic quadrature
// ---------------------------------------------------------------------------

const PHI_LIMIT = 9;
const PHI_STEPS = 32;
let phiTable: Float64Array | null = null;

const normalPdf = (z: number): number => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);

/** Fast normal CDF: tabulated values plus a 6th-order Taylor step (absolute error ~1e-16). */
function normalCdf(z: number): number {
  if (z >= PHI_LIMIT) return 1;
  if (z <= -PHI_LIMIT) return 0;
  if (!phiTable) {
    phiTable = new Float64Array(2 * PHI_LIMIT * PHI_STEPS + 1);
    for (let i = 0; i < phiTable.length; i++) {
      const x = i / PHI_STEPS - PHI_LIMIT;
      const tail = 0.5 * upperGamma(0.5, (x * x) / 2);
      phiTable[i] = x > 0 ? 1 - tail : tail;
    }
  }
  const i = Math.round((z + PHI_LIMIT) * PHI_STEPS);
  const x = i / PHI_STEPS - PHI_LIMIT;
  const d = z - x;
  const x2 = x * x;
  // Successive derivatives of the CDF are pdf(x) * (-1)^k * He_k(x)
  const series =
    1 +
    d *
      (-x / 2 +
        d *
          ((x2 - 1) / 6 +
            d *
              ((-x * (x2 - 3)) / 24 +
                d * ((x2 * x2 - 6 * x2 + 3) / 120 + (d * -x * (x2 * x2 - 10 * x2 + 15)) / 720))));
  return phiTable[i] + normalPdf(x) * d * series;
}

const GAUSS_N = 32;
let gaussLegendre: { nodes: number[]; weights: number[] } | null = null;

function gaussNodes(): { nodes: number[]; weights: number[] } {
  if (gaussLegendre) return gaussLegendre;
  const nodes: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < GAUSS_N; i++) {
    let x = Math.cos((Math.PI * (i + 0.75)) / (GAUSS_N + 0.5));
    let derivative = 0;
    for (let iter = 0; iter < 50; iter++) {
      let p0 = 1;
      let p1 = x;
      for (let n = 2; n <= GAUSS_N; n++) {
        [p0, p1] = [p1, ((2 * n - 1) * x * p1 - (n - 1) * p0) / n];
      }
      derivative = (GAUSS_N * (x * p1 - p0)) / (x * x - 1);
      const step = p1 / derivative;
      x -= step;
      if (Math.abs(step) < 1e-15) break;
    }
    nodes.push(x);
    weights.push(2 / ((1 - x * x) * derivative * derivative));
  }
  gaussLegendre = { nodes, weights };
  return gaussLegendre;
}

/**
 * E[ tail(stat * S) ] where S = sqrt(chi2_df / df). `saturation` is the argument beyond which
 * `tail` is below double precision, which keeps the panels on the region that carries mass.
 */
function integrateOverScale(
  stat: number,
  df: number,
  saturation: number,
  tail: (w: number) => number,
): number {
  if (!(stat > 0)) return 1;
  const spread = 9 / Math.sqrt(2 * df);
  const lo = Math.max(0, 1 - spread);
  const hi = Math.min(1 + spread, saturation / stat);
  if (hi <= lo) return 0;
  const logNorm = Math.LN2 + (df / 2) * Math.log(df / 2) - lnGamma(df / 2);
  const { nodes, weights } = gaussNodes();
  const panels = 2;
  const half = (hi - lo) / (2 * panels);
  let total = 0;
  for (let p = 0; p < panels; p++) {
    const mid = lo + (2 * p + 1) * half;
    for (let i = 0; i < nodes.length; i++) {
      const s = mid + half * nodes[i];
      const density = Math.exp(logNorm + (df - 1) * Math.log(s) - (df * s * s) / 2);
      total += weights[i] * half * density * tail(stat * s);
    }
  }
  return clampP(total);
}

/** Upper tail of the studentized range distribution: P(Q > q) for k groups and df error df. */
function studentizedRangeUpper(q: number, k: number, df: number): number {
  const h = 0.125; // trapezoid rule converges geometrically for this Gaussian-type integrand
  const grid: Array<{ z: number; weight: number; cdf: number; full: number }> = [];
  for (let z = -8.5; z <= 8.5; z += h) {
    const cdf = normalCdf(z);
    grid.push({ z, weight: h * k * normalPdf(z), cdf, full: Math.pow(cdf, k - 1) });
  }
  return integrateOverScale(q, df, 13, (w) => {
    let sum = 0;
    for (const g of grid) {
      sum += g.weight * (g.full - Math.pow(Math.max(0, g.cdf - normalCdf(g.z - w)), k - 1));
    }
    return sum;
  });
}

/**
 * Two-sided Dunnett tail P(max |T_i| > t). Many-to-one contrasts have correlation l_i * l_j with
 * l_i = sqrt(n_i / (n_i + n_0)), so the multivariate t reduces to one normal and one chi integral
 * for any mix of group sizes.
 */
function dunnettUpper(
  t: number,
  treatmentSizes: readonly number[],
  controlSize: number,
  df: number,
): number {
  const terms = treatmentSizes.map((n) => ({
    lambda: Math.sqrt(n / (n + controlSize)),
    scale: Math.sqrt(controlSize / (n + controlSize)),
  }));
  const h = Math.min(0.125, 0.5 * Math.min(...terms.map((x) => x.scale)));
  const steps = Math.ceil(8.5 / h);
  return integrateOverScale(t, df, 9, (w) => {
    let sum = 0;
    for (let i = -steps; i <= steps; i++) {
      const z = i * h;
      let logInside = 0;
      for (const { lambda, scale } of terms) {
        const outside =
          normalCdf((-w - lambda * z) / scale) + normalCdf((lambda * z - w) / scale);
        logInside += Math.log1p(-Math.min(1, outside));
      }
      sum -= h * normalPdf(z) * Math.expm1(logInside);
    }
    return sum;
  });
}

// ---------------------------------------------------------------------------
// Descriptive helpers
// ---------------------------------------------------------------------------

const finite = (values: readonly number[]): number[] => values.filter((v) => Number.isFinite(v));

function mean(values: readonly number[]): number {
  const m = values.reduce((s, v) => s + v, 0) / values.length;
  // Second pass removes the rounding error of the naive sum.
  return m + values.reduce((s, v) => s + (v - m), 0) / values.length;
}

function sumSquares(values: readonly number[], center: number): number {
  return values.reduce((s, v) => s + (v - center) ** 2, 0);
}

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const orNull = <T>(values: readonly number[], f: (v: readonly number[]) => T): T | null =>
  values.length > 0 ? f(values) : null;

/** R's "data are essentially constant" criterion for a standard error relative to the data scale. */
function isNegligible(se: number, scale: number): boolean {
  return !(se > 10 * Number.EPSILON * scale);
}

/** Midranks plus the tie term sum(t^3 - t). Values within `tolerance` are grouped as exact ties. */
function midranks(values: readonly number[], tolerance = 0): { ranks: number[]; tieSum: number } {
  const order = values.map((_, i) => i).sort((i, j) => values[i] - values[j]);
  const ranks = new Array<number>(values.length);
  let tieSum = 0;
  for (let i = 0; i < order.length; ) {
    let j = i + 1;
    if (tolerance > 0) {
      // Group consecutive values within tolerance of the group anchor (handles IEEE-754 subtraction jitter)
      while (j < order.length && values[order[j]] - values[order[i]] <= tolerance) j++;
    } else {
      while (j < order.length && values[order[j]] === values[order[i]]) j++;
    }
    for (let r = i; r < j; r++) ranks[order[r]] = (i + 1 + j) / 2;
    const t = j - i;
    tieSum += t * t * t - t;
    i = j;
  }
  return { ranks, tieSum };
}

/** Exact conditional permutation DP is used for tied Mann-Whitney up to this total N (n1 + n2). */
const EXACT_TIED_MW_LIMIT = 24;
/** Exact conditional sign-flip DP is used for tied/zero-dropped Wilcoxon up to this nNonZero. */
const EXACT_TIED_WILCOXON_LIMIT = 20;

/** Two-sided p from an integer-valued null distribution given as counts per value. */
function exactTwoSided(counts: Float64Array, observed: number): number {
  let total = 0;
  let lower = 0;
  let upper = 0;
  for (let i = 0; i < counts.length; i++) {
    total += counts[i];
    if (i <= observed) lower += counts[i];
    if (i >= observed) upper += counts[i];
  }
  return Math.min(1, (2 * Math.min(lower, upper)) / total);
}

/** Exact tests are used below this size, as in R's wilcox.test. */
const EXACT_LIMIT = 50;

export type RankTestMethod = 'exact' | 'normal-approximation';

// ---------------------------------------------------------------------------
// Two-group tests
// ---------------------------------------------------------------------------

export interface WelchTTestResult {
  t: number | null;
  df: number | null;
  pValue: number | null;
  meanA: number | null;
  meanB: number | null;
  /** meanA - meanB */
  delta: number | null;
  /** Pooled-SD standardized difference with the exact small-sample (gamma) correction */
  hedgesG: number | null;
}

/** Welch's unequal-variance t-test (R: t.test(a, b)). */
export function welchTTest(a: number[], b: number[]): WelchTTestResult {
  const x = finite(a);
  const y = finite(b);
  const meanA = orNull(x, mean);
  const meanB = orNull(y, mean);
  const delta = meanA !== null && meanB !== null ? meanA - meanB : null;
  const result: WelchTTestResult = {
    t: null,
    df: null,
    pValue: null,
    meanA,
    meanB,
    delta,
    hedgesG: null,
  };
  if (x.length < 2 || y.length < 2 || meanA === null || meanB === null || delta === null) {
    return result;
  }
  const ssA = sumSquares(x, meanA);
  const ssB = sumSquares(y, meanB);
  const seA2 = ssA / (x.length - 1) / x.length;
  const seB2 = ssB / (y.length - 1) / y.length;
  const se = Math.sqrt(seA2 + seB2);
  if (isNegligible(se, Math.max(Math.abs(meanA), Math.abs(meanB)))) return result;

  const t = delta / se;
  // Ratios instead of raw fourth powers keep this finite for very small or large units.
  const wA = seA2 / (seA2 + seB2);
  const wB = 1 - wA;
  const df = 1 / ((wA * wA) / (x.length - 1) + (wB * wB) / (y.length - 1));
  const m = x.length + y.length - 2;
  const correction = Math.exp(lnGamma(m / 2) - lnGamma((m - 1) / 2)) / Math.sqrt(m / 2);
  return {
    ...result,
    t,
    df,
    pValue: studentTwoSided(t, df),
    hedgesG: (delta / Math.sqrt((ssA + ssB) / m)) * correction,
  };
}

function pairedDifferences(a: readonly number[], b: readonly number[]): number[] {
  if (a.length !== b.length) {
    throw new Error(`Paired tests need equal-length inputs, got ${a.length} and ${b.length}`);
  }
  return finite(a.map((v, i) => v - b[i]));
}

export interface PairedTTestResult {
  t: number | null;
  df: number | null;
  pValue: number | null;
  /** Mean of a - b */
  meanDiff: number | null;
  sdDiff: number | null;
  /** meanDiff / sdDiff */
  cohensDz: number | null;
  /** Complete pairs used */
  nPairs: number;
}

/** Paired t-test (R: t.test(a, b, paired = TRUE)). Pairs with a non-finite member are dropped. */
export function pairedTTest(a: number[], b: number[]): PairedTTestResult {
  const diffs = pairedDifferences(a, b);
  const nPairs = diffs.length;
  const meanDiff = orNull(diffs, mean);
  const result: PairedTTestResult = {
    t: null,
    df: null,
    pValue: null,
    meanDiff,
    sdDiff: null,
    cohensDz: null,
    nPairs,
  };
  if (nPairs < 2 || meanDiff === null) return result;
  const sdDiff = Math.sqrt(sumSquares(diffs, meanDiff) / (nPairs - 1));
  const se = sdDiff / Math.sqrt(nPairs);
  // Rounding in a - b scales with the inputs, not with the difference.
  let scale = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i] - b[i])) {
      const m = Math.max(Math.abs(a[i]), Math.abs(b[i]));
      if (m > scale) scale = m;
    }
  }
  if (isNegligible(se, Math.max(scale, Math.abs(meanDiff)))) return { ...result, sdDiff };
  const t = meanDiff / se;
  return {
    ...result,
    t,
    df: nPairs - 1,
    pValue: studentTwoSided(t, nPairs - 1),
    sdDiff,
    cohensDz: meanDiff / sdDiff,
  };
}

export interface MannWhitneyResult {
  /** U for group a: pairs with a > b, ties counting half (R's W) */
  u: number | null;
  /** Tie- and continuity-corrected normal score; positive when a tends to be larger */
  z: number | null;
  pValue: number | null;
  medianA: number | null;
  medianB: number | null;
  /** medianA - medianB (not the Hodges-Lehmann shift) */
  medianDiff: number | null;
  method: RankTestMethod | null;
}

/**
 * Mann-Whitney U test: requires at least 2 finite observations per group (`nx >= 2 && ny >= 2`).
 * Uses exact untied DP when both groups have fewer than 50 values without ties, exact conditional
 * permutation DP over the observed midranks when ties exist and `nx + ny <= 24`, and the tie- and
 * continuity-corrected normal approximation for larger tied samples.
 */
export function mannWhitneyU(a: number[], b: number[]): MannWhitneyResult {
  const x = finite(a);
  const y = finite(b);
  const medianA = orNull(x, median);
  const medianB = orNull(y, median);
  const result: MannWhitneyResult = {
    u: null,
    z: null,
    pValue: null,
    medianA,
    medianB,
    medianDiff: medianA !== null && medianB !== null ? medianA - medianB : null,
    method: null,
  };
  const nx = x.length;
  const ny = y.length;
  if (nx < 2 || ny < 2) return result;
  const total = nx + ny;
  const { ranks, tieSum } = midranks([...x, ...y]);
  const u = ranks.slice(0, nx).reduce((s, r) => s + r, 0) - (nx * (nx + 1)) / 2;
  const variance = ((nx * ny) / 12) * (total + 1 - tieSum / (total * (total - 1)));
  if (!(variance > 0)) return { ...result, u };
  const centered = u - (nx * ny) / 2;
  const z = (centered - Math.sign(centered) * 0.5) / Math.sqrt(variance);

  if (tieSum === 0 && nx < EXACT_LIMIT && ny < EXACT_LIMIT) {
    // counts[m][s]: subsets of size m from ranks 1..r whose U statistic is s
    const counts = Array.from({ length: nx + 1 }, () => new Float64Array(nx * ny + 1));
    counts[0][0] = 1;
    for (let r = 1; r <= total; r++) {
      for (let m = Math.min(nx, r); m >= 1; m--) {
        const shift = r - m; // contribution of rank r as the m-th smallest member of group a
        for (let s = nx * ny; s >= shift; s--) counts[m][s] += counts[m - 1][s - shift];
      }
    }
    return { ...result, u, z, pValue: exactTwoSided(counts[nx], u), method: 'exact' };
  }

  if (tieSum > 0 && total <= EXACT_TIED_MW_LIMIT) {
    // Exact conditional permutation distribution over doubled integer midranks (2 * r is always an integer)
    const r2 = ranks.map((r) => Math.round(2 * r));
    let obsSum2 = 0;
    for (let i = 0; i < nx; i++) obsSum2 += r2[i];
    const sortedR2 = [...r2].sort((p, q) => p - q);
    let maxSum2 = 0;
    for (let i = total - nx; i < total; i++) maxSum2 += sortedR2[i];
    const dp = Array.from({ length: nx + 1 }, () => new Float64Array(maxSum2 + 1));
    dp[0][0] = 1;
    for (let idx = 0; idx < total; idx++) {
      const v = r2[idx];
      for (let m = Math.min(nx, idx + 1); m >= 1; m--) {
        const cur = dp[m];
        const prev = dp[m - 1];
        for (let s = maxSum2; s >= v; s--) cur[s] += prev[s - v];
      }
    }
    return { ...result, u, z, pValue: exactTwoSided(dp[nx], obsSum2), method: 'exact' };
  }

  return { ...result, u, z, pValue: normalTwoSided(z), method: 'normal-approximation' };
}

export interface WilcoxonSignedRankResult {
  /** Sum of ranks of positive differences a - b (R's V) */
  w: number | null;
  /** Tie- and continuity-corrected normal score */
  z: number | null;
  pValue: number | null;
  /** Median of a - b over all complete pairs, zeros included */
  medianDiff: number | null;
  /** Pairs left after dropping zero differences */
  nNonZero: number;
  method: RankTestMethod | null;
}

/**
 * Wilcoxon signed-rank test: near-zero floating-point differences (`|d| <= 1e-12 * max(1, |a_i|, |b_i|)`)
 * are treated as exact zeros and dropped, requiring at least 2 non-zero pairs (`nNonZero >= 2`).
 * Uses exact conditional sign-flip DP over the observed midranks for `nNonZero <= 20` (handling
 * arbitrary ties and dropped zeros) and untied exact DP for `nNonZero < 50`, otherwise the tie-
 * and continuity-corrected normal approximation.
 */
export function wilcoxonSignedRank(a: number[], b: number[]): WilcoxonSignedRankResult {
  if (a.length !== b.length) {
    throw new Error(`Paired tests need equal-length inputs, got ${a.length} and ${b.length}`);
  }
  const all: number[] = [];
  const diffs: number[] = [];
  let maxInputScale = 1;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    const bi = b[i];
    if (!Number.isFinite(ai) || !Number.isFinite(bi)) continue;
    const rawDiff = ai - bi;
    if (!Number.isFinite(rawDiff)) continue;
    const pairScale = Math.max(1, Math.abs(ai), Math.abs(bi));
    if (Math.abs(rawDiff) <= 1e-12 * pairScale) {
      all.push(0);
    } else {
      all.push(rawDiff);
      diffs.push(rawDiff);
      if (pairScale > maxInputScale) maxInputScale = pairScale;
    }
  }
  const n = diffs.length;
  const result: WilcoxonSignedRankResult = {
    w: null,
    z: null,
    pValue: null,
    medianDiff: orNull(all, median),
    nNonZero: n,
    method: null,
  };
  if (n < 2) return result;
  const absDiffs = diffs.map(Math.abs);
  const { ranks, tieSum } = midranks(absDiffs, 1e-12 * maxInputScale);
  const w = ranks.reduce((s, r, i) => s + (diffs[i] > 0 ? r : 0), 0);
  const centered = w - (n * (n + 1)) / 4;
  const variance = (n * (n + 1) * (2 * n + 1)) / 24 - tieSum / 48;
  const z = variance > 0 ? (centered - Math.sign(centered) * 0.5) / Math.sqrt(variance) : null;

  if (n <= EXACT_TIED_WILCOXON_LIMIT) {
    const r2 = ranks.map((r) => Math.round(2 * r));
    const totalR2 = n * (n + 1);
    let obsW2 = 0;
    for (let i = 0; i < n; i++) {
      if (diffs[i] > 0) obsW2 += r2[i];
    }
    const counts = new Float64Array(totalR2 + 1);
    counts[0] = 1;
    for (const v of r2) {
      for (let s = totalR2; s >= v; s--) counts[s] += counts[s - v];
    }
    return { ...result, w, z, pValue: exactTwoSided(counts, obsW2), method: 'exact' };
  }

  if (tieSum === 0 && n < EXACT_LIMIT) {
    const counts = new Float64Array((n * (n + 1)) / 2 + 1);
    counts[0] = 1;
    for (let r = 1; r <= n; r++) {
      for (let s = counts.length - 1; s >= r; s--) counts[s] += counts[s - r];
    }
    return { ...result, w, z, pValue: exactTwoSided(counts, w), method: 'exact' };
  }

  return {
    ...result,
    w,
    z,
    pValue: z === null ? null : normalTwoSided(z),
    method: z === null ? null : 'normal-approximation',
  };
}

// ---------------------------------------------------------------------------
// Multi-group tests
// ---------------------------------------------------------------------------

export interface GroupSummary {
  group: string;
  n: number;
  mean: number | null;
  sd: number | null;
  sem: number | null;
  median: number | null;
}

function summarizeGroup(group: string, values: readonly number[]): GroupSummary {
  const n = values.length;
  const m = orNull(values, mean);
  const sd = m !== null && n > 1 ? Math.sqrt(sumSquares(values, m) / (n - 1)) : null;
  return {
    group,
    n,
    mean: m,
    sd,
    sem: sd !== null ? sd / Math.sqrt(n) : null,
    median: orNull(values, median),
  };
}

export type AnovaPostHoc = 'tukey' | 'dunnett' | 'none';

export interface AnovaComparison {
  groupA: string;
  groupB: string;
  /** mean(groupA) - mean(groupB); for Dunnett groupB is the control */
  meanDiff: number;
  /** Standard error of the difference, sqrt(MSE * (1/nA + 1/nB)) */
  se: number;
  /** Tukey: studentized range q = sqrt(2) * |meanDiff| / se. Dunnett: t = meanDiff / se. */
  stat: number;
  /** Family-wise adjusted p-value */
  pValue: number;
  significant: boolean;
}

export interface OneWayAnovaResult {
  f: number | null;
  dfBetween: number | null;
  dfWithin: number | null;
  pValue: number | null;
  etaSquared: number | null;
  groupSummaries: GroupSummary[];
  /** Adjustment behind `comparisons`; both are exact single-step distributions, not Holm */
  postHocMethod: 'tukey-kramer' | 'dunnett' | 'none';
  comparisons: AnovaComparison[];
  /** Non-fatal design/data warnings (e.g. empty Dunnett controlGroup). */
  warnings?: string[];
}

/**
 * One-way fixed-effects ANOVA with Tukey-Kramer (R: TukeyHSD) or two-sided Dunnett post-hoc tests.
 * Groups without finite values are summarized but left out of the test.
 */
export function oneWayAnova(
  groups: Record<string, number[]>,
  options: { postHoc?: AnovaPostHoc; controlGroup?: string; alpha?: number } = {},
): OneWayAnovaResult {
  const postHoc = options.postHoc ?? 'tukey';
  const alpha = options.alpha ?? 0.05;
  const { controlGroup } = options;
  if (postHoc === 'dunnett' && (controlGroup === undefined || !Object.hasOwn(groups, controlGroup))) {
    throw new Error(
      `Dunnett comparisons need controlGroup to name one of the groups, got ${JSON.stringify(controlGroup)}`,
    );
  }
  const cleaned = Object.entries(groups).map(([name, values]) => ({ name, values: finite(values) }));
  const anovaWarnings: string[] = [];
  if (postHoc === 'dunnett') {
    const ctrlEntry = cleaned.find((g) => g.name === controlGroup);
    if (!ctrlEntry || ctrlEntry.values.length === 0) {
      anovaWarnings.push(
        `Dunnett post-hoc comparisons omitted: controlGroup "${controlGroup}" has no finite observations`,
      );
    }
  }
  const result: OneWayAnovaResult = {
    f: null,
    dfBetween: null,
    dfWithin: null,
    pValue: null,
    etaSquared: null,
    groupSummaries: cleaned.map((g) => summarizeGroup(g.name, g.values)),
    postHocMethod: postHoc === 'tukey' ? 'tukey-kramer' : postHoc,
    comparisons: [],
    ...(anovaWarnings.length > 0 ? { warnings: anovaWarnings } : {}),
  };
  const used = cleaned
    .filter((g) => g.values.length > 0)
    .map((g) => ({ name: g.name, n: g.values.length, values: g.values, mean: mean(g.values) }));
  const total = used.reduce((s, g) => s + g.n, 0);
  const k = used.length;
  if (k < 2 || total - k < 1) return result;

  const dfBetween = k - 1;
  const dfWithin = total - k;
  const grand = mean(used.flatMap((g) => g.values));
  const ssBetween = used.reduce((s, g) => s + g.n * (g.mean - grand) ** 2, 0);
  const ssWithin = used.reduce((s, g) => s + sumSquares(g.values, g.mean), 0);
  const mse = ssWithin / dfWithin;
  const scale = Math.max(...used.map((g) => Math.abs(g.mean)));
  if (isNegligible(Math.sqrt(mse), scale)) return { ...result, dfBetween, dfWithin };

  const f = ssBetween / dfBetween / mse;
  const compare = (
    a: (typeof used)[number],
    b: (typeof used)[number],
    adjust: (t: number) => { stat: number; pValue: number },
  ): AnovaComparison => {
    const meanDiff = a.mean - b.mean;
    const se = Math.sqrt(mse * (1 / a.n + 1 / b.n));
    const { stat, pValue } = adjust(meanDiff / se);
    return {
      groupA: a.name,
      groupB: b.name,
      meanDiff,
      se,
      stat,
      pValue,
      significant: pValue < alpha,
    };
  };

  const comparisons: AnovaComparison[] = [];
  if (postHoc === 'tukey') {
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        comparisons.push(
          compare(used[i], used[j], (t) => {
            const q = Math.SQRT2 * Math.abs(t);
            return { stat: q, pValue: studentizedRangeUpper(q, k, dfWithin) };
          }),
        );
      }
    }
  } else if (postHoc === 'dunnett') {
    const control = used.find((g) => g.name === controlGroup);
    const treatments = used.filter((g) => g !== control);
    if (control) {
      const sizes = treatments.map((g) => g.n);
      for (const g of treatments) {
        comparisons.push(
          compare(g, control, (t) => ({
            stat: t,
            pValue: dunnettUpper(Math.abs(t), sizes, control.n, dfWithin),
          })),
        );
      }
    }
  }
  return {
    ...result,
    f,
    dfBetween,
    dfWithin,
    pValue: fisherFUpper(f, dfBetween, dfWithin),
    etaSquared: ssBetween / (ssBetween + ssWithin),
    comparisons,
  };
}

export interface DunnComparison {
  groupA: string;
  groupB: string;
  /** Tie-corrected; positive when groupA has the higher mean rank */
  z: number;
  /** Unadjusted two-sided p-value */
  pValue: number;
  /** Benjamini-Hochberg across this test's pairwise comparisons */
  qValue: number;
}

export interface KruskalWallisResult {
  h: number | null;
  df: number | null;
  pValue: number | null;
  comparisons: DunnComparison[];
}

/** Tie-corrected Kruskal-Wallis test (R: kruskal.test) with Dunn's pairwise comparisons. Requires n >= 2 in every non-empty group. */
export function kruskalWallis(groups: Record<string, number[]>): KruskalWallisResult {
  const used = Object.entries(groups)
    .map(([name, values]) => ({ name, values: finite(values) }))
    .filter((g) => g.values.length > 0);
  const k = used.length;
  const pooled = used.flatMap((g) => g.values);
  const n = pooled.length;
  if (k < 2 || used.some((g) => g.values.length < 2)) {
    return { h: null, df: null, pValue: null, comparisons: [] };
  }
  const { ranks, tieSum } = midranks(pooled);
  const tieFactor = 1 - tieSum / (n * n * n - n);
  if (!(tieFactor > 0)) return { h: null, df: k - 1, pValue: null, comparisons: [] };

  let offset = 0;
  const ranked = used.map((g) => {
    const own = ranks.slice(offset, offset + g.values.length);
    offset += g.values.length;
    return { name: g.name, n: own.length, meanRank: own.reduce((s, r) => s + r, 0) / own.length };
  });
  const spread = ranked.reduce((s, g) => s + g.n * (g.meanRank - (n + 1) / 2) ** 2, 0);
  const h = ((12 / (n * (n + 1))) * spread) / tieFactor;

  const rankVariance = ((n * (n + 1)) / 12) * tieFactor;
  const pairs: Array<Omit<DunnComparison, 'qValue'>> = [];
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) {
      const a = ranked[i];
      const b = ranked[j];
      const z = (a.meanRank - b.meanRank) / Math.sqrt(rankVariance * (1 / a.n + 1 / b.n));
      pairs.push({ groupA: a.name, groupB: b.name, z, pValue: normalTwoSided(z) });
    }
  }
  const q = benjaminiHochberg(pairs.map((p) => p.pValue));
  return {
    h,
    df: k - 1,
    pValue: chiSquareUpper(h, k - 1),
    comparisons: pairs.map((p, i) => ({ ...p, qValue: q[i] ?? p.pValue })),
  };
}

/**
 * Benjamini-Hochberg adjusted p-values (R: p.adjust(p, "BH")), aligned to the input and unrounded.
 * Null or non-finite entries stay null and do not count towards the number of tests.
 */
export function benjaminiHochberg(pValues: Array<number | null>): Array<number | null> {
  const out: Array<number | null> = pValues.map(() => null);
  const valid: Array<{ index: number; p: number }> = [];
  pValues.forEach((p, index) => {
    if (p === null || !Number.isFinite(p)) return;
    if (p < 0 || p > 1) throw new Error(`p-value out of range at index ${index}: ${p}`);
    valid.push({ index, p });
  });
  valid.sort((a, b) => a.p - b.p);
  let running = 1;
  for (let r = valid.length - 1; r >= 0; r--) {
    running = Math.min(running, (valid[r].p * valid.length) / (r + 1));
    out[valid[r].index] = running;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cohort suite
// ---------------------------------------------------------------------------

export type CohortDesign =
  | 'two-group-unpaired'
  | 'two-group-paired'
  | 'multi-group-anova'
  | 'multi-group-kruskal';

export type CohortTestName =
  | 'welch-t'
  | 'paired-t'
  | 'mann-whitney'
  | 'wilcoxon-signed-rank'
  | 'one-way-anova'
  | 'kruskal-wallis';

export interface CohortStatisticsOptions {
  design: CohortDesign;
  /** Reference group. Optional for two-group designs with exactly two conditions. */
  baselineCondition?: string;
  treatmentCondition?: string;
  /** Use the rank-based counterpart of the chosen design */
  nonParametric?: boolean;
  /** ANOVA only; default 'tukey'. 'dunnett' compares every group with baselineCondition. */
  postHoc?: 'tukey' | 'dunnett';
  /** Threshold for `significant` (q-value for features, adjusted p for comparisons); default 0.05 */
  alpha?: number;
  /**
   * Collapse repeated samples per (condition, donor) into their donor mean on unpaired/multi-group tests.
   * Defaults to `true` whenever `donor` metadata has repeated replicates within a condition; pass `false`
   * explicitly to opt into sample-level testing (emits a pseudoreplication warning).
   */
  aggregateByDonor?: boolean;
  /** Optional compositional transform across tested features per sample ('none' | 'clr'). */
  compositionalTransform?: 'none' | 'clr';
  /** Optional parent gate ID per feature name (used to detect sibling percentage closure). */
  featureParentIds?: Record<string, string | null>;
}

export interface CohortComparisonRow {
  groupA: string;
  groupB: string;
  /** Mean difference for ANOVA; null for Dunn, which compares ranks */
  meanDiff: number | null;
  stat: number;
  /** Adjusted within the feature: Tukey-Kramer, Dunnett, or Benjamini-Hochberg for Dunn */
  adjustedPValue: number;
  significant: boolean;
}

export interface CohortStatisticsRow {
  feature: string;
  /** Observations tested: samples, or complete donor pairs for paired designs */
  n: number;
  groupSummaries: GroupSummary[];
  /** treatment - baseline: mean difference for t-tests, median difference for rank tests */
  delta: number | null;
  statistic: number | null;
  /** Numerator df for ANOVA; null for the two-group rank tests */
  df: number | null;
  /** Denominator df, ANOVA only */
  dfWithin: number | null;
  effectSize: number | null;
  pValue: number | null;
  /** Benjamini-Hochberg across all features with a defined p-value */
  qValue: number | null;
  significant: boolean;
  comparisons: CohortComparisonRow[];
}

export interface CohortStatisticsResult {
  design: CohortDesign;
  test: CohortTestName;
  statisticName: 't' | 'U' | 'W' | 'F' | 'H';
  effectSizeName: 'hedges-g' | 'cohens-dz' | 'rank-biserial' | 'eta-squared' | 'epsilon-squared';
  postHocMethod: 'tukey-kramer' | 'dunnett' | 'dunn-bh' | null;
  /** Conditions tested, baseline first when one was given */
  conditions: string[];
  baselineCondition: string | null;
  treatmentCondition: string | null;
  rows: CohortStatisticsRow[];
  /** Features that entered the FDR correction */
  testedFeatures: number;
  warnings: string[];
}

type RowCore = Pick<
  CohortStatisticsRow,
  'n' | 'delta' | 'statistic' | 'df' | 'dfWithin' | 'effectSize' | 'pValue' | 'comparisons'
>;

function resolveTwoGroups(
  present: string[],
  options: CohortStatisticsOptions,
): { baseline: string; treatment: string } {
  let { baselineCondition: baseline, treatmentCondition: treatment } = options;
  for (const c of [baseline, treatment]) {
    if (c !== undefined && !present.includes(c)) {
      throw new Error(`Condition "${c}" is not in the metadata (found: ${present.join(', ')})`);
    }
  }
  if (baseline === undefined || treatment === undefined) {
    if (present.length !== 2) {
      throw new Error(
        `Two-group design with ${present.length} conditions (${present.join(', ')}): set baselineCondition and treatmentCondition`,
      );
    }
    baseline ??= present.find((c) => c !== treatment) as string;
    treatment ??= present.find((c) => c !== baseline) as string;
  }
  if (baseline === treatment) throw new Error('baselineCondition and treatmentCondition are the same');
  return { baseline, treatment };
}

/**
 * Run one test per feature (e.g. population frequency or MFI) across a cohort, with
 * Benjamini-Hochberg q-values over all features.
 *
 * Two-group results are reported as treatment - baseline. Paired designs match samples on `donor`,
 * average repeated samples of a donor within a condition, and drop donors missing either side
 * (per feature). Unpaired designs treat every sample as independent; see `warnings`.
 */
export function runCohortStatisticalSuite(
  matrix: Array<{ feature: string; valuesBySample: Record<string, number> }>,
  metadata: SampleMetadataRow[],
  options: CohortStatisticsOptions,
): CohortStatisticsResult {
  const { design } = options;
  const alpha = options.alpha ?? 0.05;
  const warnings: string[] = [];

  const ids = new Set<string>();
  for (const row of metadata) {
    if (ids.has(row.sampleId)) throw new Error(`Duplicate sampleId in metadata: "${row.sampleId}"`);
    ids.add(row.sampleId);
  }
  const unknown = new Set(
    matrix.flatMap((f) => Object.keys(f.valuesBySample).filter((id) => !ids.has(id))),
  );
  if (unknown.size > 0) {
    warnings.push(`Ignored ${unknown.size} sample(s) without metadata: ${[...unknown].join(', ')}`);
  }

  const present = Array.from(new Set(metadata.map((m) => m.condition)));
  const paired = design === 'two-group-paired';
  const twoGroup = paired || design === 'two-group-unpaired';
  const rankBased = options.nonParametric === true || design === 'multi-group-kruskal';

  let baseline = options.baselineCondition ?? null;
  let treatment: string | null = null;
  let conditions: string[];
  if (twoGroup) {
    const pair = resolveTwoGroups(present, options);
    baseline = pair.baseline;
    treatment = pair.treatment;
    conditions = [pair.baseline, pair.treatment];
  } else {
    if (baseline !== null && !present.includes(baseline)) {
      throw new Error(`Condition "${baseline}" is not in the metadata (found: ${present.join(', ')})`);
    }
    if (options.treatmentCondition !== undefined) {
      throw new Error('treatmentCondition applies to two-group designs only');
    }
    if (present.length < 2) throw new Error('Multi-group designs need at least 2 conditions');
    conditions = baseline === null ? present : [baseline, ...present.filter((c) => c !== baseline)];
  }
  const postHoc = options.postHoc ?? 'tukey';
  if (design === 'multi-group-anova' && !rankBased && postHoc === 'dunnett' && baseline === null) {
    throw new Error('Dunnett post-hoc tests need baselineCondition as the control group');
  }

  const samples = metadata.filter((m) => conditions.includes(m.condition));
  const repeated = new Set<string>();
  const seen = new Set<string>();
  for (const s of samples) {
    if (!s.donor) continue;
    const key = JSON.stringify([s.donor, s.condition]);
    if (seen.has(key)) repeated.add(s.donor);
    seen.add(key);
  }
  const collapseUnpaired = !paired && options.aggregateByDonor !== false && repeated.size > 0;
  if (repeated.size > 0) {
    const who = [...repeated].join(', ');
    warnings.push(
      paired || collapseUnpaired
        ? `Averaged repeated samples within donor and condition for donor(s): ${who}`
        : `Pseudoreplication warning: Donor(s) with several samples in one condition are treated as independent observations (aggregateByDonor=false), which can understate p-values: ${who}`,
    );
  }

  // Compositional closure check / optional CLR transform
  const compositionalTransform = options.compositionalTransform ?? 'none';
  let workingMatrix = matrix;
  if (compositionalTransform === 'clr') {
    if (matrix.length < 2) {
      throw new Error('compositionalTransform="clr" requires at least 2 features');
    }
    const CLR_EPS = 1e-6;
    const clrByFeature = matrix.map((f) => ({
      feature: f.feature,
      valuesBySample: {} as Record<string, number>,
    }));
    let zeroShiftedCount = 0;
    let negativeClampedCount = 0;
    for (const s of samples) {
      const finiteIdx: number[] = [];
      const logs: number[] = [];
      for (let fi = 0; fi < matrix.length; fi++) {
        const raw = Object.hasOwn(matrix[fi].valuesBySample, s.sampleId)
          ? matrix[fi].valuesBySample[s.sampleId]
          : Number.NaN;
        if (!Number.isFinite(raw)) continue;
        let val = raw;
        if (val < 0) {
          negativeClampedCount++;
          val = 0;
        }
        if (val === 0) zeroShiftedCount++;
        finiteIdx.push(fi);
        logs.push(Math.log(val + CLR_EPS));
      }
      if (finiteIdx.length < 2) continue;
      const gMeanLog = mean(logs);
      for (let k = 0; k < finiteIdx.length; k++) {
        clrByFeature[finiteIdx[k]].valuesBySample[s.sampleId] = logs[k] - gMeanLog;
      }
    }
    workingMatrix = clrByFeature;
    if (negativeClampedCount > 0) {
      warnings.push(
        `CLR transform clamped ${negativeClampedCount} negative value(s) to 0 before adding pseudocount (${CLR_EPS}).`,
      );
    } else if (zeroShiftedCount > 0) {
      warnings.push(
        `CLR transform added pseudocount (${CLR_EPS}) to ${zeroShiftedCount} zero value(s).`,
      );
    }
  } else if (matrix.length >= 3) {
    // Detect sibling percentage groups summing near 100% per sample (compositional closure trap)
    const candidateGroups: Array<{ label: string; indices: number[] }> = [];
    if (options.featureParentIds) {
      const byParent = new Map<string, number[]>();
      matrix.forEach((f, idx) => {
        if (!Object.hasOwn(options.featureParentIds!, f.feature)) return;
        const pKey = String(options.featureParentIds![f.feature] ?? '__root__');
        const list = byParent.get(pKey) ?? [];
        list.push(idx);
        byParent.set(pKey, list);
      });
      for (const [pKey, indices] of byParent.entries()) {
        if (indices.length >= 3) candidateGroups.push({ label: pKey, indices });
      }
    }
    if (candidateGroups.length === 0) {
      candidateGroups.push({
        label: 'tested features',
        indices: matrix.map((_, idx) => idx),
      });
    }
    for (const grp of candidateGroups) {
      let completeSamples = 0;
      let nearHundredSamples = 0;
      let allInPctRange = true;
      for (const s of samples) {
        let sum = 0;
        let complete = true;
        for (const fi of grp.indices) {
          const v = Object.hasOwn(matrix[fi].valuesBySample, s.sampleId)
            ? matrix[fi].valuesBySample[s.sampleId]
            : Number.NaN;
          if (!Number.isFinite(v)) {
            complete = false;
            break;
          }
          if (v < -1e-6 || v > 100.001) {
            allInPctRange = false;
            break;
          }
          sum += v;
        }
        if (!allInPctRange) break;
        if (!complete) continue;
        completeSamples++;
        if (sum >= 95 && sum <= 105) nearHundredSamples++;
      }
      if (
        allInPctRange &&
        completeSamples >= 2 &&
        nearHundredSamples / completeSamples >= 0.75
      ) {
        warnings.push(
          `Compositional closure warning: ${grp.indices.length} tested percentage features (${grp.label}) sum near 100% per sample (simplex constraint); expansion of one subset forces apparent decreases in unchanged siblings. Consider compositionalTransform="clr", ALR against a stable reference population, or absolute counts.`,
        );
      }
    }
  }

  // Donor -> samples per side, for paired designs.
  const donors = new Map<string, { baseline: string[]; treatment: string[] }>();
  if (paired) {
    const missing = samples.filter((s) => !s.donor);
    if (missing.length > 0) {
      warnings.push(
        `Excluded ${missing.length} sample(s) without a donor: ${missing.map((s) => s.sampleId).join(', ')}`,
      );
    }
    for (const s of samples) {
      if (!s.donor) continue;
      const entry = donors.get(s.donor) ?? { baseline: [], treatment: [] };
      (s.condition === baseline ? entry.baseline : entry.treatment).push(s.sampleId);
      donors.set(s.donor, entry);
    }
    const unmatched = [...donors].filter(([, d]) => !d.baseline.length || !d.treatment.length);
    if (unmatched.length > 0) {
      warnings.push(
        `Excluded ${unmatched.length} donor(s) without both conditions: ${unmatched.map(([id]) => id).join(', ')}`,
      );
      for (const [id] of unmatched) donors.delete(id);
    }
  }

  const testTwoGroups = (treat: number[], base: number[]): RowCore => {
    const common = { dfWithin: null, comparisons: [] };
    if (paired && rankBased) {
      const r = wilcoxonSignedRank(treat, base);
      const maxW = (r.nNonZero * (r.nNonZero + 1)) / 2;
      const effectSize = r.pValue === null || r.w === null ? null : (2 * r.w) / maxW - 1;
      return { ...common, n: treat.length, delta: r.medianDiff, statistic: r.w, df: null, effectSize, pValue: r.pValue };
    }
    if (paired) {
      const r = pairedTTest(treat, base);
      return { ...common, n: r.nPairs, delta: r.meanDiff, statistic: r.t, df: r.df, effectSize: r.cohensDz, pValue: r.pValue };
    }
    const n = treat.length + base.length;
    if (rankBased) {
      const r = mannWhitneyU(treat, base);
      const effectSize =
        r.pValue === null || r.u === null ? null : (2 * r.u) / (treat.length * base.length) - 1;
      return { ...common, n, delta: r.medianDiff, statistic: r.u, df: null, effectSize, pValue: r.pValue };
    }
    const r = welchTTest(treat, base);
    return { ...common, n, delta: r.delta, statistic: r.t, df: r.df, effectSize: r.hedgesG, pValue: r.pValue };
  };

  const featureAnovaWarnings = new Set<string>();
  const testManyGroups = (groups: Record<string, number[]>): RowCore => {
    const n = Object.values(groups).reduce((s, v) => s + v.length, 0);
    if (rankBased) {
      const r = kruskalWallis(groups);
      return {
        n,
        delta: null,
        statistic: r.h,
        df: r.df,
        dfWithin: null,
        effectSize: r.pValue === null || r.h === null ? null : r.h / (n - 1),
        pValue: r.pValue,
        comparisons: r.comparisons.map((c) => ({
          groupA: c.groupA,
          groupB: c.groupB,
          meanDiff: null,
          stat: c.z,
          adjustedPValue: c.qValue,
          significant: c.qValue < alpha,
        })),
      };
    }
    const r = oneWayAnova(groups, { postHoc, controlGroup: baseline ?? undefined, alpha });
    if (r.warnings) {
      for (const w of r.warnings) featureAnovaWarnings.add(w);
    }
    return {
      n,
      delta: null,
      statistic: r.f,
      df: r.dfBetween,
      dfWithin: r.dfWithin,
      effectSize: r.etaSquared,
      pValue: r.pValue,
      comparisons: r.comparisons.map((c) => ({
        groupA: c.groupA,
        groupB: c.groupB,
        meanDiff: c.meanDiff,
        stat: c.stat,
        adjustedPValue: c.pValue,
        significant: c.significant,
      })),
    };
  };

  const cores = workingMatrix.map(({ feature, valuesBySample }) => {
    const valuesOf = (sampleIds: string[]): number[] =>
      finite(sampleIds.map((id) => (Object.hasOwn(valuesBySample, id) ? valuesBySample[id] : NaN)));
    let groups: Array<[string, number[]]>;
    if (paired) {
      const base: number[] = [];
      const treat: number[] = [];
      for (const d of donors.values()) {
        const b = valuesOf(d.baseline);
        const t = valuesOf(d.treatment);
        if (b.length === 0 || t.length === 0) continue;
        base.push(mean(b));
        treat.push(mean(t));
      }
      groups = [
        [conditions[0], base],
        [conditions[1], treat],
      ];
    } else if (collapseUnpaired) {
      groups = conditions.map((c) => {
        const condSamples = samples.filter((s) => s.condition === c);
        const byDonor = new Map<string, number[]>();
        const ungrouped: number[] = [];
        for (const s of condSamples) {
          const vals = valuesOf([s.sampleId]);
          if (vals.length === 0) continue;
          if (s.donor) {
            const list = byDonor.get(s.donor) ?? [];
            list.push(...vals);
            byDonor.set(s.donor, list);
          } else {
            ungrouped.push(...vals);
          }
        }
        return [c, [...[...byDonor.values()].map((vs) => mean(vs)), ...ungrouped]];
      });
    } else {
      groups = conditions.map((c) => [
        c,
        valuesOf(samples.filter((s) => s.condition === c).map((s) => s.sampleId)),
      ]);
    }
    const core = twoGroup
      ? testTwoGroups(groups[1][1], groups[0][1])
      : testManyGroups(Object.fromEntries(groups));
    return { feature, groupSummaries: groups.map(([g, v]) => summarizeGroup(g, v)), ...core };
  });
  for (const w of featureAnovaWarnings) warnings.push(w);

  const qValues = benjaminiHochberg(cores.map((c) => c.pValue));
  const rows = cores.map((core, i): CohortStatisticsRow => {
    const qValue = qValues[i];
    return { ...core, qValue, significant: qValue !== null && qValue < alpha };
  });
  const testedFeatures = qValues.filter((q) => q !== null).length;
  if (testedFeatures < rows.length) {
    warnings.push(
      `${rows.length - testedFeatures} feature(s) could not be tested (too few values or no variance) and are excluded from the FDR correction`,
    );
  }

  const labels = twoGroup
    ? paired
      ? rankBased
        ? (['wilcoxon-signed-rank', 'W', 'rank-biserial'] as const)
        : (['paired-t', 't', 'cohens-dz'] as const)
      : rankBased
        ? (['mann-whitney', 'U', 'rank-biserial'] as const)
        : (['welch-t', 't', 'hedges-g'] as const)
    : rankBased
      ? (['kruskal-wallis', 'H', 'epsilon-squared'] as const)
      : (['one-way-anova', 'F', 'eta-squared'] as const);
  return {
    design,
    test: labels[0],
    statisticName: labels[1],
    effectSizeName: labels[2],
    postHocMethod: twoGroup
      ? null
      : rankBased
        ? 'dunn-bh'
        : postHoc === 'tukey'
          ? 'tukey-kramer'
          : 'dunnett',
    conditions,
    baselineCondition: baseline,
    treatmentCondition: treatment,
    rows,
    testedFeatures,
    warnings,
  };
}
