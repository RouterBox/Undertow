// rank.js — puts the results of Impulse's searches into one order.
//
// Each search scores on its own scale, so scores are not compared: a memory
// earns weight / (K + its place) from every list it is in (reciprocal rank
// fusion). Relevance to the prompt decides. How faded a memory is only nudges
// it: at a tenth of its strength it keeps about 80% of its rank score.
// Measured with eval-recall.js: multiplying by the fading itself, or favouring
// the current project, made recall clearly worse. The nudge costs nothing
// measurable; it is there so that, of two equal matches, the used one wins.

const K = 60;
const FADE = 0.1;

// The most candidates a model is given. In curated mode it only selects, and with
// 24 to choose from it picked far more unrelated memories than with 10.
export const MAX_CANDIDATES = 24;
export const MAX_CURATED_CANDIDATES = 10;
const INDIRECT_SEATS = 2;

const isSet = ([, v]) => v !== null && v !== undefined;

/**
 * lists: [{ rows, weight }], rows best first, each with a `name` and perhaps
 * `liveDecay` (0-100). Returns one row per name, best first, with `score` set.
 * The row is the one from the earliest list that has the name; what it lacks is
 * filled in from the later ones.
 */
export function fuse(lists) {
  const byName = new Map();
  for (const { rows, weight } of lists) {
    const inList = new Set();
    for (const row of rows) {
      if (inList.has(row.name)) continue;
      inList.add(row.name);
      const seen = byName.get(row.name) || { row: {}, sum: 0 };
      seen.row = { ...row, ...Object.fromEntries(Object.entries(seen.row).filter(isSet)) };
      seen.sum += weight / (K + inList.size);
      byName.set(row.name, seen);
    }
  }
  return [...byName.values()].map(({ row, sum }) => {
    const strength = row.liveDecay == null ? 1 : Math.min(Math.max(Number(row.liveDecay) / 100, 1e-6), 1);
    return { ...row, score: sum * strength ** FADE };
  }).sort((a, b) => b.score - a.score);
}

/**
 * Cut `rows` (best first) to `limit`, direct matches before the rest, keeping up to INDIRECT_SEATS places for rows that no direct search found.
 */
export function seat(rows, directNames, limit) {
  const direct = rows.filter((r) => directNames.has(r.name));
  const indirect = rows.filter((r) => !directNames.has(r.name));
  const seats = Math.min(INDIRECT_SEATS, indirect.length);
  const first = direct.slice(0, limit - seats);
  return [...first, ...indirect.slice(0, limit - first.length)];
}
