// graph-health.js — the graph-wide reads of GET /undertow/health and
// GET /undertow/stats, and the rule that turns the retrieval concentration
// into a status.
//
// Every read here is over the live graph only (no namespace, not superseded),
// like the neuron and synapse counts reported beside them: a figure that also
// counted other namespaces or archived versions could not be set against those
// counts, and a list would name neurons of a namespace the caller is not in.

const LIVE = 'n.namespace IS NULL AND n.superseded IS NULL';

// Below this many surfaced neurons the concentration says nothing: the "top 10%"
// is always at least one neuron, so with one neuron surfaced it is 100% of the
// retrievals, and with a handful it is still a large share by arithmetic alone.
export const MIN_SURFACED_NEURONS = 20;

// Filter bubble check: what share of all retrievals goes to the top 10% of
// surfaced neurons.
export const DIVERSITY_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND n.times_surfaced > 0
  WITH n ORDER BY n.times_surfaced DESC
  WITH collect(n.times_surfaced) AS surfacedList, sum(n.times_surfaced) AS totalSurfaced
  WITH surfacedList, totalSurfaced,
       reduce(s = 0, x IN surfacedList[..toInteger(size(surfacedList) * 0.1) + 1] | s + x) AS top10pctSurfaced
  RETURN size(surfacedList) AS surfacedNeurons, totalSurfaced, top10pctSurfaced,
         CASE WHEN totalSurfaced > 0 THEN toFloat(top10pctSurfaced) / totalSurfaced ELSE 0 END AS concentration
`;

export const COMMUNITY_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND n.community_id IS NOT NULL
  WITH n.community_id AS cid, count(n) AS members
  RETURN count(cid) AS communities, avg(members) AS avgSize,
         min(members) AS smallest, max(members) AS largest
`;

// Growth ratio, ALL TIME: pursuits vs dismissals summed over every judged live
// neuron. Reported only; GRAPH_DYING is raised from the PursuitDay window.
export const GROWTH_RATIO_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND (n.times_pursued > 0 OR n.times_dismissed > 0)
  RETURN sum(n.times_pursued) AS totalPursued,
         sum(n.times_dismissed) AS totalDismissed,
         CASE WHEN sum(n.times_dismissed) > 0
           THEN toFloat(sum(n.times_pursued)) / sum(n.times_dismissed) ELSE 0 END AS ratio
`;

// Most retrieved neurons (filter bubble candidates)
export const TOP_RETRIEVED_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND n.times_surfaced > 3
  RETURN n.name, n.times_surfaced, n.times_pursued, n.times_dismissed
  ORDER BY n.times_surfaced DESC LIMIT 10
`;

// GET /undertow/stats: the neurons most often pursued, and most often dismissed,
// per time surfaced.
export const TOP_PURSUED_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND n.times_surfaced > 0
  RETURN n.name, n.times_pursued, n.times_dismissed,
         CASE WHEN n.times_surfaced > 0
           THEN toFloat(n.times_pursued) / n.times_surfaced ELSE 0 END AS pursuitRate
  ORDER BY pursuitRate DESC LIMIT 10
`;

export const TOP_DISMISSED_QUERY = `
  MATCH (n:Neuron) WHERE ${LIVE} AND n.times_surfaced > 2
  RETURN n.name, n.times_pursued, n.times_dismissed,
         CASE WHEN n.times_surfaced > 0
           THEN toFloat(n.times_dismissed) / n.times_surfaced ELSE 0 END AS dismissRate
  ORDER BY dismissRate DESC LIMIT 10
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
