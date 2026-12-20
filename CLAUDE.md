# Undertow — Agentic Subconscious

## Quick Context

Undertow is an ambient memory system that sits beneath an AI agent's context window. It uses Claude Code hooks to intercept conversation events, queries a Neo4j graph database for relevant memories, and injects "flashes" (compact memory nudges) into the agent's context via `additionalContext` — all without the agent explicitly deciding to search memory.

**The Freudian frame:** Opus (the main agent) is the ego. Undertow's daemons are the Id.

## The Daemons

Undertow is a swarm of 8 named daemons that each play a role in the subconscious ecosystem. See [docs/MEET_THE_DAEMONS.md](docs/MEET_THE_DAEMONS.md) for portraits and lore.

| Daemon | Type | Role | When |
|---|---|---|---|
| **Wonder** | Upstream (proactive) | Deep-thinking between turns — reads transcript, pre-warms flashes | Stop hook |
| **Impulse** | Upstream (reactive) | Flash-crafting pipeline — vector search, scoring, Haiku judgment | UserPromptSubmit |
| **Gobble** | Input | Memory ingestion from tool events | PostToolUse |
| **Dreamer** | Downstream | Turn processing, pursuit detection, train-of-thought | Stop hook |
| **Spider** | Downstream | Edge discovery, opt-in pruning (archives, never deletes), GDS score pre-computation | Session end |
| **Prowler** | Upstream + Downstream | Brave Search (fast) + Perplexity (deep research) | Query / Stop |
| **Janitor** | Downstream | Content-quality cleanup of garbage neurons | Session end |
| **Tapestry** | Projection | Materializes graph to Obsidian vault | Manual / session end |

## Architecture

```
Hooks (settings.json) → Undertow Service (localhost:3030) → Haiku/Sonnet → Neo4j (127.0.0.1:7687)
                                  ↕                              ↕
                          Daemon Plugin System           Gemini Embeddings
                    (8 daemons in service/daemons/)       (vector search)
```

- **Neo4j** runs in Docker with APOC + GDS plugins. Data persists in `neo4j_data` volume.
- **Undertow service** is a Node.js/Express HTTP server in `service/` (paths in this file are relative to the repo root).
- **Hooks** in `~/.claude/settings.json` — UserPromptSubmit, SessionStart, PostToolUse, Stop, PostCompact.
- **Daemons** are pluggable modules in `service/daemons/`. Their shipped defaults are in `service/daemon-config.default.json` (tracked; never edit it). An install's own settings go in `service/daemon-config.json` (not tracked, only the keys that differ, merged over the defaults one level deep). See "Daemon settings" in `README.md`.
- **Vector search** via Gemini `gemini-embedding-001` (3072 dims, cosine similarity), or an in-process local model with `EMBEDDINGS_PROVIDER=local`.

## Flash Modes

Undertow has four flash modes controlled via `POST /undertow/mode/:mode`:

- **`haiku`** (recommended) — Only Haiku's crafted flash text is injected. Clean context.
- **`both`** — Haiku interpretation + raw neuron data. Richer but more verbose.
- **`raw`** — Raw neurons only, no Haiku. Fast, zero LLM cost, no interpretation.
- **`curated`** — Haiku only *selects* (at most 4, often zero) from a numbered candidate list; the injected block is built from the selected neurons themselves: `[type] name: flash`, a ~300-char body preview, a handle (`{name, uid}`), and Haiku's one-line "why". No Cypher. Nothing is injected when nothing is selected. The block ends with a pointer to the MCP tools `undertow_neighbors` (explore a neuron's connections via `GET /undertow/neuron`) and `undertow_feedback` (`POST /undertow/feedback`, verdicts `used` / `useful` / `irrelevant` / `wrong`). Explicit feedback is ground truth for Dreamer's pursuit/dismissal; `wrong` also sets `needs_review` on the neuron (never auto-corrects).

Current default is `haiku` — keeps the context window clean.

In `haiku` and `both` mode the model also says which numbered candidates each flash draws on; at most 3 are recorded per flash. Those neurons are the ones counted as surfaced, judged at Stop, suppressed for the session for `impulse.reflashWindowHours` (default 6, `0` = off, reset by a compaction) and listed for Dreamer as the neurons a correction may supersede. A flash with no named source is injected but counts, judges and suppresses nothing. In `both` mode a neuron shown only as a raw line can later be the source of a flash, and is then counted and judged a second time.

## Search Pipeline (Impulse Daemon)

When a prompt arrives, these searches run in parallel:

1. **Vector search** (primary) — embeds prompt via Gemini, cosine similarity against all neurons
2. **Graph traversal** — walks SYNAPSE edges 1-2 hops from active topics (weight > 0.3 only)
3. **Temporal** — recent episodes by last_surfaced date
4. **Contradiction** — keyword search on facts/insights, Haiku judges conflicts
5. **Wonder** pre-warmed candidates (if session has them from previous turn)
6. **Prowler (Brave)** — web search on adjacent topics for genuinely research-worthy prompts

Results are combined, deduplicated, domain-scored (CWD project detection), diversity-enforced, then Haiku crafts flashes (max 2 per prompt).

## Habituated Turns (Keeper)

A habituated turn is a heartbeat, so no daemon takes a turn there. The Keeper records per session why the latest prompt was habituated: `repeat` (near-identical to one seen within `habituationHours`) or `plumbing` (task notifications and other harness text). On `repeat`, Stop skips every daemon and PostToolUse skips Gobble. On `plumbing`, Stop skips only Wonder's pre-warm; Dreamer and the rest still run. A later normal prompt clears the flag. See [docs/KEEPER.md](docs/KEEPER.md).

Dreamer habituates on the whole turn as well (`service/repeat-turn.js`): a turn with the same prompt and the same reply as one the session went through within `dreamer.repeatTurnHours` (default 6), whose summary came back empty, is not sent to the summarizer again, unless a flash or explicit feedback is waiting for a verdict. Only the model call is skipped; the downstream daemons still start. With `dreamer.agentTurnInsights` set to `false` (default `true`), a turn of an agent session is sent to the summarizer only when a flash or explicit feedback is waiting for a verdict. Spider recomputes the GDS scores only when the neurons, synapses or weights are not the ones they were last computed from.

## Domain Scoring

The hook sends `cwd` (working directory). That string, lowercased, is the project key: Undertow does not look at the filesystem or at git. A neuron is in the session's project when its key is the same folder, a folder above it or a folder below it; the upper folder must be at least 3 path segments deep and not a home directory (`/home/<name>` at the filesystem root, or `users/<name>` at a drive root: `c:/`, `/mnt/c/` under WSL, `/` on macOS), so a shallow key (`/srv/app`) matches only itself. Untagged and `general` neurons are in every project. Then:
- **Same-project neurons** get 1.5x score boost
- **Cross-project neurons** get 0.6x penalty
- **Cross-project dismissals** are neutral — no penalty for being in the wrong domain

New neurons created during a session are auto-tagged with the session's project.

## Starting Undertow

```bash
# 1. Make sure Docker is running
# 2. Start Neo4j
docker start neo4j

# 3. Start the service (start.sh also starts Neo4j when it is not running)
bash start.sh

# OR
node service/server.js
```

Health check: `curl http://localhost:3030/health` (`status` is `ok`, `degraded` when embedding or model calls fail, with the cause under `degraded`, `embeddings` and `llm`, or `error` when Neo4j is unreachable)

## Key Files

| File | Purpose |
|---|---|
| `service/server.js` | HTTP routes and startup |
| `service/daemons/keeper.js` | Session tiers and write gating (see `docs/KEEPER.md`) |
| `service/mcp.js` | MCP endpoint (`/mcp`) |
| `service/llm.js` | Model provider and model ids |
| `service/daemons/wonder.js` | Proactive deep-thinking daemon |
| `service/daemons/impulse.js` | Flash-crafting pipeline |
| `service/daemons/gobble.js` | Memory ingestion |
| `service/daemons/dreamer.js` | Turn processing |
| `service/daemons/spider.js` | Graph enrichment |
| `service/daemons/prowler.js` | Web research |
| `service/daemons/janitor.js` | Content cleanup |
| `service/daemons/tapestry.js` | Obsidian vault projection |
| `service/daemon-config.default.json` | Shipped daemon defaults (tracked, never written by the service) |
| `service/daemon-config.json` | This install's daemon settings (local, not tracked, optional) |
| `service/daemons/loader.js` | Loads and merges the two config files |
| `service/embeddings.js` | Embedding helper (Gemini or local) |
| `service/backfill-embeddings.js` | Embedding backfill script |
| `service/ingest-history.js` | Historical JSONL ingestion |
| `service/flash-monitor.js` | Live terminal monitor |
| `service/.env` | API keys (not committed) |
| `docs/MEET_THE_DAEMONS.md` | Daemon portraits + lore |
| `INSTALL.md` | Claude-guided installation |
| `README.md` | Public-facing docs |

## Neo4j Access

- **Browser:** http://localhost:7474
- **Bolt:** bolt://127.0.0.1:7687 (the service's default; a container created by the current `start.sh` or INSTALL Step 3 publishes its ports on the IPv4 loopback address only, while an older container keeps the all-interfaces binding it was created with: see "Neo4j address" in INSTALL.md)
- **Auth:** `$NEO4J_USER` (default `neo4j`) / `$NEO4J_PASS` (the value you set in `service/.env`)
- **Vector index:** `neuron_embedding`, cosine similarity, 3072 dims with Gemini (384 with the default local model)

## Endpoints

### Core (Hook-driven)
| Endpoint | Hook | Daemon |
|---|---|---|
| POST /undertow/query | UserPromptSubmit | Impulse + Wonder + Prowler |
| POST /undertow/session-start | SessionStart | Dreamer |
| POST /undertow/ingest | PostToolUse | Gobble |
| POST /undertow/summarize | Stop | Dreamer → Wonder, Spider, Janitor, Prowler |
| POST /undertow/rehydrate | PostCompact | Dreamer |

### Daemon Triggers
| Endpoint | Purpose |
|---|---|
| POST /undertow/spider | Run spider manually |
| POST /undertow/janitor | Run janitor manually |
| POST /undertow/wiki-sync | Generate/refresh Obsidian vault |
| POST /undertow/ingest-url | Ingest a web page |
| POST /undertow/ingest-file | Ingest a local file |
| POST /undertow/correct | Agent-initiated memory correction |
| POST /undertow/chase | Agent-initiated follow-up pursuit |
| GET /undertow/neuron | Read-only neuron + connected neurons (`?name=` or `?uid=`, `&limit=`, `&namespace=quarantine` for a held one) |
| GET /undertow/held | List held neurons (written from agent sessions; never flashed until a human session uses them) |
| POST /undertow/feedback | Explicit verdict on a surfaced neuron (used/useful/irrelevant/wrong) |
| GET/POST /undertow/daemon-config | View/update daemon settings |

### Utility
| Endpoint | Purpose |
|---|---|
| GET /undertow/stats | Calibration dashboard |
| GET /undertow/patterns | Bridge nodes, recurring topics |
| GET /undertow/health | Graph health metrics + alerts |
| GET /undertow/logs | Log viewer with filtering |
| GET/POST /undertow/toggle | Enable/disable Undertow |
| POST /undertow/mode/:mode | Set flash mode (haiku/both/raw/curated) |
| POST /undertow/external-ingest | Cross-agent memory intake |

## Flash Hygiene

When Undertow injects a flash, **evaluate it critically**:

1. **If the flash contains stale or incorrect data** — investigate the neuron by querying Neo4j, then correct it via `POST /undertow/correct`. Don't silently ignore bad data — it poisons the graph.
2. **If a flash is irrelevant** (cross-project bleed, noise) — note the dismissal. Cross-project dismissals don't penalize the neuron.
3. **If a flash is useful** — reference it in your response. The pursuit will strengthen it.

Correction endpoint:
```bash
curl -X POST http://localhost:3030/undertow/correct -H "Content-Type: application/json" \
  -d '{"neuron": "name", "action": "update|delete|demote", "flash_summary": "corrected text", "reason": "why"}'
```

**Rules:** Always investigate before correcting. Don't delete neurons with >5 connections (use demote). Every correction requires a reason.

## Chasing Flashes (Graph Exploration)

When a flash contains an interesting lead, **chase it through the graph**. Each flash injection includes neuron handles — exact names you can use to query Neo4j for more context.

**How to chase:**
```bash
NEO4J_USER="${NEO4J_USER:-neo4j}"
curl -s -X POST http://localhost:7474/db/neo4j/tx/commit \
  -H "Content-Type: application/json" -u "$NEO4J_USER:$NEO4J_PASS" \
  -d '{"statements": [{"statement": "MATCH (n:Neuron {name: \"NEURON_NAME\"})-[s:SYNAPSE]-(connected) RETURN n.flash_summary, n.body, type(s), s.weight, s.edge_type, connected.name, connected.flash_summary"}]}'
```

Or signal a chase explicitly: `POST /undertow/chase {"neuron": "NEURON_NAME"}`

**Chasing is the strongest pursuit signal.** +15 base_score, +0.08 edge weight (stronger than normal pursuit). Don't chase everything — only when a flash genuinely adds to your current task.

## Neuron Quality Standard

A neuron is a **knowledge unit with substance**, not a tag.

- `name` — short label (2-5 words)
- `flash_summary` — one sentence that makes sense out of context (<100 chars)
- `body` — 2-5 sentences of real content: reasoning, context, details

Ingestion and summarize prompts enforce this. Neurons without substantive bodies are rejected. The Janitor cleans up any that slip through.

## Current Status

- **M0-M3:** COMPLETE — Infrastructure, service, flash injection, ingestion
- **M4:** COMPLETE — Decay, flow-state, stats, vector search, domain scoring, fair dismissals, edge saturation, consolidation windows, topology-aware decay, diversity enforcement, interference suppression, directional reinforcement, health metrics
- **M5:** COMPLETE — Spider daemon, two-tier research (Brave + Perplexity), correction endpoint, contradiction detection, chase endpoint. Cross-agent: other clients can post to the same HTTP routes (`POST /undertow/external-ingest`, the hook routes, the MCP endpoint).
- **M6:** BUILT — Historical ingestion script + cross-project file ingestion. JSONL session ingestion not yet run.
- **M7:** COMPLETE — Tapestry generates an Obsidian vault (one page per neuron, cluster pages from communities)
- **M8:** PARTIALLY BUILT — URL/file ingestors live. Scheduled crawler not yet built.

**Architecture milestones:**
- Daemon plugin system with 8 named daemons (Wonder, Impulse, Gobble, Dreamer, Spider, Prowler, Janitor, Tapestry)
- Refactor: query/ingest/summarize extracted from server.js into daemon modules
- Neuron quality standard enforced in prompts
- UUID on every neuron
- Project tagging by working directory + bare project name support (a client may send a plain name instead of a path)
- Flash threshold raised (silence is accuracy)
- Graph theory research applied (9 stability improvements)
- Toggle persistence across restarts
- Query cache (60s TTL, per session, folder and namespace) — deduplicates client retry storms
- Wonder cross-instance isolation (sessionId/cwd validation)
- Flash monitor midnight rotation bug fixed
- Meet the Daemons character portraits
- Keeper: session tiers, habituation, held insights from agent sessions
- MCP endpoint at `/mcp`
