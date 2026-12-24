// recall-score.js — the arithmetic of the recall score. Pure: no graph, no model.
//
// A case is a prompt with graded memories: { name: 0 | 1 | 2 }.
//   2  the agent would answer better with this memory in front of it
//   1  same subject, but it would not change the answer
//   0  unrelated
// A name with no grade is counted as 0 and reported, so a change that surfaces
// memories nobody graded shows up as "ungraded" instead of as a silent loss.
// Between two runs that is not enough: see compareRuns.

export const TOP_K = 8;

const gain = (g) => 2 ** g - 1;
const dcg = (gs, k) => gs.slice(0, k).reduce((s, g, i) => s + gain(g) / Math.log2(i + 2), 0);

/** nDCG@k: 1 when the best-graded memories fill the top places in order. null when nothing is worth showing. */
export function ndcg(names, grades, k = TOP_K) {
  const useful = Object.values(grades).filter((g) => g === 2);
  if (!useful.length) return null;
  const ideal = dcg(Object.values(grades).sort((a, b) => b - a), k);
  return dcg(names.map((n) => grades[n] ?? 0), k) / ideal;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const round = (x) => Number(x.toFixed(1));
const percent = (xs) => (xs.length ? round(100 * mean(xs)) : null);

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
    score: percent(perCase.filter((x) => x !== null)),
    found: percent(found),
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
  const pct = (xs, test) => percent(xs.map((x) => (test(x) ? 1 : 0)));
  return {
    shown: shown.length,
    ungraded: rows.reduce((s, r) => s + r.names.filter((n) => !(n in r.grades)).length, 0),
    useful: pct(shown, (g) => g === 2),
    unrelated: pct(shown, (g) => g === 0),
    helped: pct(rows.filter(hasUseful), (r) => r.names.some((n) => r.grades[n] === 2)),
    quiet: pct(rows.filter((r) => !hasUseful(r)), (r) => r.names.length === 0),
  };
}

/**
 * The lowest and highest change in nDCG@k from one ranking to another, over
 * every grade the ungraded memories in them could turn out to have.
 */
export function changeBounds(before, after, grades, k = TOP_K) {
  const [was, is] = [before.slice(0, k), after.slice(0, k)];
  const discount = (names, n) => (names.includes(n) ? 1 / Math.log2(names.indexOf(n) + 2) : 0);
  const names = [...new Set([...was, ...is])];
  const unknown = names.filter((n) => !(n in grades));
  const moved = (n) => discount(is, n) - discount(was, n);
  const known = names.reduce((s, n) => s + gain(grades[n] ?? 0) * moved(n), 0);
  // An ungraded memory counts most, for or against, as a 2; the best possible
  // order, which the change is divided by, is worth most when all of them are.
  const ideal = (g) => dcg([...Object.values(grades), ...unknown.map(() => g)].sort((a, b) => b - a), k);
  const bound = (sign) => {
    const change = known + unknown.reduce((s, n) => s + gain(2) * sign * Math.max(0, sign * moved(n)), 0);
    return Math.abs(change) < 1e-9 ? 0 : change / ideal(change * sign > 0 ? 0 : 2);
  };
  return { low: bound(-1), high: bound(1), ungraded: unknown.length };
}

/**
 * Compare two runs' results ({ id: [...ranked names] }) under the same grades.
 * cases: [{ id, grades }]. A memory nobody graded may be useless or useful, so
 * a verdict is given only if it is the same for the lowest and the highest
 * change each prompt could have. `low` and `high` cover both; `ungraded` counts
 * the prompts that had such a memory.
 */
export function compareRuns(before, after, cases, k = TOP_K) {
  const bounds = cases.filter((c) => before[c.id] && after[c.id] && ndcg([], c.grades) !== null)
    .map((c) => [c.id, changeBounds(before[c.id], after[c.id], c.grades, k)]);
  const against0 = (end) => compare(Object.fromEntries(bounds.map(([id]) => [id, 0])), Object.fromEntries(bounds.map(([id, b]) => [id, b[end]])));
  const [least, most] = [against0('low'), against0('high')];
  return {
    prompts: least.prompts, ungraded: bounds.filter(([, b]) => b.ungraded).length,
    low: least.low, high: most.high, change: least.change === most.change ? least.change : null,
    verdict: least.verdict === most.verdict ? least.verdict : 'not clear until the new memories are graded',
  };
}

const MIN_CHANGED = 6;

/**
 * Is the difference between two runs real? Paired bootstrap over the prompts
 * both runs scored: the change in score points, with a 95% range.
 * verdict is 'better' or 'worse' only when the whole range is on one side of 0
 * and at least MIN_CHANGED prompts changed: a few prompts prove nothing.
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
    verdict: diffs.filter((d) => d !== 0).length < MIN_CHANGED ? 'no clear change' : low > 0 ? 'better' : high < 0 ? 'worse' : 'no clear change',
  };
}
