// recall-score.js — the arithmetic of the recall score. Pure: no graph, no model.
//
// A case is a prompt with graded memories: { name: 0 | 1 | 2 }.
//   2  the agent would answer better with this memory in front of it
//   1  same subject, but it would not change the answer
//   0  unrelated
// A name with no grade is counted as 0 and reported, so a change that surfaces
// memories nobody graded shows up as "ungraded" instead of as a silent loss.

export const TOP_K = 8;

const gain = (g) => 2 ** g - 1;

/** nDCG@k: 1 when the best-graded memories fill the top places in order. null when nothing is worth showing. */
export function ndcg(names, grades, k = TOP_K) {
  const dcg = (gs) => gs.slice(0, k).reduce((s, g, i) => s + gain(g) / Math.log2(i + 2), 0);
  const useful = Object.values(grades).filter((g) => g === 2);
  if (!useful.length) return null;
  const ideal = dcg(Object.values(grades).sort((a, b) => b - a));
  return dcg(names.map((n) => grades[n] ?? 0)) / ideal;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (x, d = 1) => (x === null ? null : Number(x.toFixed(d)));

/**
 * Score one ranking method.
 * rows: [{ names: [...ranked], grades: {...} }]
 *   score   mean nDCG@k x 100, over the prompts that have a useful memory
 *   found   % of the useful memories (at most k per prompt) in the top k
 *   perCase the nDCG of each row, for a paired comparison
 */
export function scoreRanking(rows, k = TOP_K) {
  const perCase = rows.map((r) => ndcg(r.names, r.grades, k));
  const found = rows.flatMap((r) => {
    const useful = Object.keys(r.grades).filter((n) => r.grades[n] === 2);
    return useful.length ? [r.names.slice(0, k).filter((n) => r.grades[n] === 2).length / Math.min(k, useful.length)] : [];
  });
  return {
    score: round(mean(perCase.filter((x) => x !== null)) === null ? null : 100 * mean(perCase.filter((x) => x !== null))),
    found: round(mean(found) === null ? null : 100 * mean(found)),
    ungraded: rows.reduce((s, r) => s + r.names.slice(0, k).filter((n) => !(n in r.grades)).length, 0),
    perCase,
  };
}

/**
 * Score what was finally shown, after the selection model.
 *   useful   % of shown memories graded 2
 *   helped   % of the prompts with a useful memory that were shown at least one
 *   quiet    % of the prompts with nothing useful where nothing was shown
 */
export function scoreShown(rows) {
  const shown = rows.flatMap((r) => r.names.map((n) => r.grades[n] ?? 0));
  const hasUseful = (r) => Object.values(r.grades).includes(2);
  const pct = (xs, test) => (xs.length ? round((100 * xs.filter(test).length) / xs.length) : null);
  return {
    shown: shown.length,
    useful: pct(shown, (g) => g === 2),
    unrelated: pct(shown, (g) => g === 0),
    helped: pct(rows.filter(hasUseful), (r) => r.names.some((n) => r.grades[n] === 2)),
    quiet: pct(rows.filter((r) => !hasUseful(r)), (r) => r.names.length === 0),
  };
}

/**
 * Is the difference between two runs real? Paired bootstrap over the prompts
 * both runs scored: the change in score points, with a 95% range.
 * verdict is 'better' or 'worse' only when the whole range is on one side of 0.
 */
export function compare(before, after, { rounds = 4000, seed = 1 } = {}) {
  const diffs = Object.keys(after).filter((id) => typeof before[id] === 'number' && typeof after[id] === 'number')
    .map((id) => 100 * (after[id] - before[id]));
  if (!diffs.length) return { prompts: 0, change: null, low: null, high: null, verdict: 'not comparable' };
  let s = seed;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  const means = Array.from({ length: rounds }, () => mean(diffs.map(() => diffs[Math.floor(rand() * diffs.length)]))).sort((a, b) => a - b);
  const low = means[Math.floor(rounds * 0.025)];
  const high = means[Math.floor(rounds * 0.975)];
  return {
    prompts: diffs.length, change: round(mean(diffs)), low: round(low), high: round(high),
    verdict: low > 0 ? 'better' : high < 0 ? 'worse' : 'no clear change',
  };
}
