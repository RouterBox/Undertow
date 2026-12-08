// graph-health.js — the retrieval concentration read by GET /undertow/health,
// and the rule that turns it into a status.

// Below this many surfaced neurons the concentration says nothing: the "top 10%"
// is always at least one neuron, so with one neuron surfaced it is 100% of the
// retrievals, and with a handful it is still a large share by arithmetic alone.
export const MIN_SURFACED_NEURONS = 20;

// Filter bubble check: what share of all retrievals goes to the top 10% of
// surfaced neurons.
export const DIVERSITY_QUERY = `
  MATCH (n:Neuron) WHERE n.times_surfaced > 0
  WITH n ORDER BY n.times_surfaced DESC
  WITH collect(n.times_surfaced) AS surfacedList, sum(n.times_surfaced) AS totalSurfaced
  WITH surfacedList, totalSurfaced,
       reduce(s = 0, x IN surfacedList[..toInteger(size(surfacedList) * 0.1) + 1] | s + x) AS top10pctSurfaced
  RETURN size(surfacedList) AS surfacedNeurons, totalSurfaced, top10pctSurfaced,
         CASE WHEN totalSurfaced > 0 THEN toFloat(top10pctSurfaced) / totalSurfaced ELSE 0 END AS concentration
`;

// Neo4j integers arrive as {low, high}.
const num = (v) => (v && typeof v === 'object' ? v.low : Number(v)) || 0;

/**
 * Status of one DIVERSITY_QUERY row: 'insufficient data' (fewer than
 * MIN_SURFACED_NEURONS neurons have been surfaced), 'FILTER_BUBBLE'
 * (concentration > 0.8), 'WATCH' (> 0.5) or 'HEALTHY'.
 */
export function retrievalDiversity(row) {
  const concentration = num(row?.concentration);
  const surfacedNeurons = num(row?.surfacedNeurons);
  const status = surfacedNeurons < MIN_SURFACED_NEURONS ? 'insufficient data'
    : concentration > 0.8 ? 'FILTER_BUBBLE' : concentration > 0.5 ? 'WATCH' : 'HEALTHY';
  return { concentration, surfacedNeurons, status };
}
