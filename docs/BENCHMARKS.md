# Undertow Benchmarks

## Score your own graph

A public benchmark says little about recall on your memories and your prompts.
`service/eval-recall.js` scores that, with the real recall code:

```bash
cd service
node eval-recall.js grade                        # once: build the test set (model calls)
node eval-recall.js run --note "before change"   # score it: no model calls
node eval-recall.js run --pick                   # also score the selection model's choice
node eval-recall.js history                      # every past score
```

Put your prompts in `~/.undertow/eval/prompts.json`, as `[{ "prompt": "...", "cwd": "..." }]`. Use 50 or more prompts
you really sent, including ones no memory could help with. For each, the
memories found by Undertow, by vector search and by word search are pooled and a
model grades them 2 (improves the answer), 1 (same subject) or 0 (unrelated).
Grades are kept, so `run` can be repeated for free.

- **Recall score** (0 to 100): how close Undertow's top 8 is to the best
  possible order (nDCG@8), over the prompts that have a useful memory.
- **For comparison**: plain vector search and plain word search on the same
  prompts. If they score higher, the ranking on top of them is doing harm.
- **Against** the last run that returned something else: better, worse, or no clear change. The first two are
  only said when the 95% range of the change leaves out zero. That run is
  scored again with today's grades, so grading more memories is not a change. A prompt
  where either run returned an ungraded memory is left out and counted: run `grade`,
  then `run` again, to bring it back. The graph learns new memories, so do this now and then.
  `--against <part of a date, commit or note>` picks the run to compare with.

A plain `run` does not split long prompts into sub-queries, and gives every
prompt a fresh session, so changes to those parts do not show in the score. If
any search or model call fails, there is no score.

The graph is opened for reading only: a run does not count as a showing and
changes no memory. The test set holds your prompts, so it is kept outside the
repository, in `~/.undertow/eval` (`UNDERTOW_EVAL_DIR` to move it). The grades
are a model's opinion: read a sample yourself before relying on them. To compare
two versions of the code, run both on the same day, because memories fade and
new ones arrive.

## LoCoMo: 74.2%

Undertow scores **74.2%** on the LoCoMo long-conversational-memory benchmark
(Maharana et al. 2024 — 10 multi-session conversations, 1,986 QA pairs) under the
conservative protocol described below. The benchmark harness is not part of
this repository, so the numbers on this page were measured in September
2026, with the models named below, and cannot be re-run from this checkout;
the code has changed since. That places it in the
independently-credible band alongside Zep's corrected self-evaluation (75.1%)
and Letta's filesystem baseline (74.0%), and clearly above Mem0's independently
reproduced numbers (62.5–68.5%).

| Category | n | v1 (2026-09-01) | v3 (2026-09-01) | Δ |
|---|---:|---:|---:|---:|
| Single-hop | 841 | 72.8 | **75.3** | +2.5 |
| Multi-hop | 282 | 43.6 | **55.0** | +11.4 |
| Temporal | 321 | 70.7 | **77.0** | +6.3 |
| Open-domain | 96 | 33.3 | **40.6** | +7.3 |
| Adversarial (abstention) | 446 | 91.3 | **89.7** | −1.6 |
| **Overall** | **1,986** | **70.5** | **74.2** | **+3.7** |

### Protocol (v3)

- **Memory construction:** Sonnet (claude-sonnet-4-6) curates each conversation
  session-by-session into an isolated per-conversation namespace — the same
  quality-bar prompts production ingestion uses. ~2,000 memories total, zero
  contact with the live graph.
- **Retrieval:** hybrid Reciprocal Rank Fusion of BM25 (full memory text) and
  dense vectors (gemini-embedding-001, full-text embeddings — the production
  strategy), k=16, plus 1-hop expansion through SYNAPSE edges from the top-6
  hits (cap 26 memories) and one optional iterative re-search round.
  Mean retrieval latency: ~6ms.
- **Answering:** Sonnet with **grounding required** — every answer must cite
  the supporting memory by name or abstain; uncited or hallucinated-cite
  answers are demoted to UNKNOWN. 1,423/1,986 answers were grounded, 563 were
  clean abstentions, 0 errors.
- **Judging:** lenient LLM-as-judge (claude-haiku-4-5), binary correct/incorrect.

### What moved the score

- **v1 → v3 is same-protocol**, so the deltas are real: full-text production
  embeddings (+retrieval across the board), graph-edge expansion (+11.4
  multi-hop), and grounding-required answering, which fixed the abstention
  collapse an unconstrained strong answerer exhibits (a v2 experiment dropped
  adversarial accuracy from 91 to 66; grounding restored it to 89.7 while
  keeping the multi-hop gains).

### Honest caveats

Cross-system LoCoMo comparisons are approximate at best — the benchmark has no
standardized protocol, and published scores are extremely sensitive to the
judge model, answer model, and question subset:

- The same system spans wildly different published numbers depending on who
  ran the eval (Zep alone: 58.4% in a corrected third-party run, 75.1% in its
  own corrected run, 79.1% in Memori's standardized pipeline, 94.7% in
  marketing). Scores of 85–95% in the wild are vendor self-reports on
  unreproduced home-field protocols.
- An independent audit (Penfield Labs, 2025) found a large fraction of the
  LoCoMo answer key contains errors, capping what any score can mean.
- Our judge is deliberately lenient but consistent across v1/v2/v3, so the
  internal deltas are trustworthy even where the absolute number is soft.

## LongMemEval: planned

The LongMemEval-S dataset (Wu et al., ICLR 2025 — 500 questions, ~19,800
unique sessions, ~52M tokens of history; tests knowledge updates, temporal
reasoning, multi-session reasoning, and abstention) is staged and analyzed.
The run is deferred for cost reasons (~$50–135 of ingestion depending on
curation model). Undertow's Wave-1 features — fact supersession
(`SUPERSEDES` edges), `event_date` temporal anchoring, and multi-hop query
decomposition — target exactly the axes LongMemEval measures.
