# Undertow: Agentic Subconscious

**Ambient memory for AI agents. Fires without being asked.**

Undertow is a memory layer that sits beneath your Claude Code session. It intercepts conversation events, searches a Neo4j graph database for relevant memories, and injects "flashes" — compact memory nudges — into your agent's context *before* the agent processes your prompt.

You don't ask it to search. You don't tell it what to remember. It just does.

```
You type a prompt
       |
       v
Undertow intercepts it (Claude Code hook)
       |
       v
Haiku searches the memory graph in parallel
       |
       v
Relevant memories injected as context
       |
       v
Your agent sees flashes it never asked for
       |
       v
The subconscious fires
```

---

## Why This Exists

Every AI memory system works the same way: you store things, then you retrieve them. RAG. Vector search. Memory banks. They're all filing cabinets — you put something in, you ask for it back.

That's not how memory works.

Real memory is **associative**. It fires on its own. You smell something and remember a place you haven't thought about in years. You hear a phrase and a connection forms that you didn't reach for. The useful part of memory isn't the filing — it's the *unsolicited recall*.

Nobody is building this for AI agents. Every competitor — Mem0, Letta, Cognee, ChatGPT memory, Gemini memory — is retrieval-based. The agent decides to search, or the system retrieves on explicit query. If the agent doesn't think to look, the memory doesn't surface.

**Undertow is the part of the brain that fires without being asked.**

And it holds its own on the filing-cabinet tests too: **74.2% on LoCoMo** under a conservative grounding-required protocol — the same band as Zep and Letta's independently-credible numbers. Full results and methodology in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

---

## How It's Different

| | Traditional AI Memory | Undertow |
|---|---|---|
| **Trigger** | Agent decides to search | Fires on every prompt, automatically |
| **Storage** | Vector database (flat) | Neo4j graph (relational, weighted, decaying) |
| **Retrieval** | Similarity search | Multiple parallel daemons: semantic, graph traversal, temporal, contradiction |
| **Learning** | Static | Pursuit/dismissal feedback — useful memories get stronger, noise fades |
| **Architecture** | Inside the agent | *Beneath* the agent — infrastructure, not a feature |
| **Cross-session** | Reset or explicit export | Persistent graph, continuous across all sessions |
| **Search** | Keyword / vector similarity | Semantic vector search (Gemini embeddings, 3072 dims) |

---

## The Freudian Frame

This isn't just a metaphor — it's the architecture.

- **Superego** = system prompts, RLHF, safety training. Everyone builds this.
- **Ego** = the context window. The agent's conscious attention. Everyone builds this.
- **Id** = Undertow. Associative, ambient, unsolicited. Nobody builds this.

Undertow runs a separate Claude Haiku instance as its "brain." Haiku is the Id — it monitors, searches, traverses, and *interrupts* when it finds something worth surfacing. Your main Claude session (the Ego) decides what to do with the flash. Two minds, communicating through flashes.

---

## What It Actually Does

### Flashes (Memory Surfacing)
Every time you send a prompt, Undertow's Haiku brain searches the memory graph using multiple strategies in parallel — keyword matching, graph traversal (finding bridge nodes between unrelated topics), and temporal patterns. Results are injected as `additionalContext` before your agent sees the prompt.

A flash looks like this in your agent's context:
```
[UNDERTOW-FLASH] (2 flashes from 15 candidates, 3379ms)
~ Event sourcing pattern from YourProject may be relevant to this audit trail design
~ You discussed this same architecture problem three weeks ago — the decision was to use CQRS
```

### Ingestion (Automatic Memory Creation)
Undertow watches your conversation through Claude Code hooks. After each tool use, Haiku evaluates whether something worth remembering happened — a decision, an insight, a breakthrough. If so, it creates a "neuron" in the graph and connects it to related neurons. Most events are noise and get skipped. The graph grows selectively.

### Feedback Loop (Self-Tuning)
When Undertow flashes a memory and your agent references it in its response, that's a **pursuit** — the memory proved useful. If the agent ignores the flash, that's a **dismissal**. Pursued memories get stronger. Dismissed memories fade. Over time, Undertow learns what's useful for *you*.

### Decay (Forgetting)
Old, untouched memories naturally decay. T1 memories (core identity, preferences) decay slowly (~139 day half-life). T3 archive memories decay quickly (~14 days). Pursuit resets the clock. This prevents graph bloat and keeps flashes relevant.

---

## Architecture

```
Claude Code Hooks (settings.json)
    |
    ├── UserPromptSubmit ──> POST /undertow/query ──> Haiku brain ──> Neo4j ──> flashes
    ├── PostToolUse ────────> POST /undertow/ingest ──> Haiku evaluates ──> create/skip neuron
    ├── Stop ───────────────> POST /undertow/summarize ──> Sonnet reviews turn ──> pursuit detection
    ├── SessionStart ───────> POST /undertow/session-start ──> load key memories
    └── PostCompact ────────> POST /undertow/rehydrate ──> re-inject after compaction
```

- **Neo4j** graph database runs locally in Docker. Your data stays on your machine.
- **Undertow service** is a Node.js/Express HTTP server on localhost:3030 (loopback-only by default; see [Configuration](#configuration)).
- **Hooks** are configured in Claude Code's `settings.json` — standard hook system, no patches.
- **Models**: Haiku for fast operations (query, ingest), Sonnet for deeper analysis (summarize). Provider and model ids are configurable — see [Configuration](#configuration).

### The Daemons

Undertow is a swarm of 8 named daemons, each with a role. Full portraits and lore at [docs/MEET_THE_DAEMONS.md](docs/MEET_THE_DAEMONS.md).

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/daemons/wonder.jpg" width="180" alt="Wonder" /><br/>
      <b>Wonder</b><br/>
      <sub>Proactive deep-thinking between turns — reads transcript, pre-warms flashes</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/impulse.jpg" width="180" alt="Impulse" /><br/>
      <b>Impulse</b><br/>
      <sub>Flash-crafting pipeline — vector search, graph traversal, scoring, Haiku judgment</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/gobble.jpg" width="180" alt="Gobble" /><br/>
      <b>Gobble</b><br/>
      <sub>Memory ingestion from tool events</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/dreamer.jpg" width="180" alt="Dreamer" /><br/>
      <b>Dreamer</b><br/>
      <sub>Turn processing, pursuit detection, orchestrates downstream work</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <img src="docs/daemons/spider.jpg" width="180" alt="Spider" /><br/>
      <b>Spider</b><br/>
      <sub>Edge discovery, pruning, GDS score pre-computation</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/prowler.jpg" width="180" alt="Prowler" /><br/>
      <b>Prowler</b><br/>
      <sub>Brave Search (upstream) + Perplexity (downstream)</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/janitor.jpg" width="180" alt="Janitor" /><br/>
      <b>Janitor</b><br/>
      <sub>Content-quality cleanup of garbage neurons</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/daemons/tapestry.jpg" width="180" alt="Tapestry" /><br/>
      <b>Tapestry</b><br/>
      <sub>Materializes graph into an Obsidian vault</sub>
    </td>
  </tr>
</table>

Every daemon is a pluggable module in `service/daemons/`, toggleable via `daemon-config.json` or REST API. The graph is a data lake; daemons are actors reading from and writing to it.

---

## Installation

> **Status: Early development.** Undertow works and runs daily, but installation isn't yet one-click. The setup requires Neo4j in Docker, an Anthropic API key, and Claude Code hook configuration. We're working on simplifying this.

```bash
git clone https://github.com/RouterBox/Undertow
cd Undertow
```

Then ask Claude Code to read `INSTALL.md` and follow the instructions. Claude will:

1. **Start Neo4j** in Docker (pulls the image if needed, creates a persistent volume for your data)
2. **Configure the Undertow service** with your Anthropic API key (stored in a local `.env` file, never committed)
3. **Set up Claude Code hooks** in your `~/.claude/settings.json` — five HTTP hooks that POST to the local service
4. **Start the service** on localhost:3030
5. **Verify** that Neo4j is connected, hooks are firing, and flashes are being generated

Your data lives in a Docker volume on your machine. Nothing is sent anywhere except Anthropic's API (for Haiku/Sonnet calls to evaluate memories). The graph database, the service, and all your memories are local.

**Requirements:**
- Claude Code (with hooks support)
- Docker
- Node.js 18+
- Anthropic API key (Haiku + Sonnet access)

**Contributing:** before you push, install the push guard with `sh scripts/install-hooks.sh`. It refuses a push that would publish machine paths, ids, secrets, a personal commit e-mail, or anything on your own private lists. See [docs/PUSH_GUARD.md](docs/PUSH_GUARD.md).

---

## Configuration

All settings live in `service/.env` (see `service/.env.example`). Beyond the Neo4j and API keys covered in `INSTALL.md`:

### LLM provider

Every model call goes through one module, `service/llm.js`. Defaults reproduce the stock setup (Anthropic, Haiku for query/ingest, Sonnet for summaries).

| Variable | Default | Purpose |
|---|---|---|
| `UNDERTOW_LLM_PROVIDER` | `anthropic` | Built-in provider. Only `anthropic` ships in core. |
| `UNDERTOW_LLM_BASE_URL` | SDK default | Passed to the Anthropic SDK as `baseURL` (proxies, gateways, compatible endpoints). |
| `UNDERTOW_LLM_PROVIDER_MODULE` | — | Path to an ESM module that replaces the provider (see below). Relative paths resolve from `service/`. When set, `ANTHROPIC_API_KEY` is no longer required. |
| `UNDERTOW_QUERY_MODEL` | `claude-haiku-5-5` | Flash selection, session start, spider evaluations. |
| `UNDERTOW_INGEST_MODEL` | `claude-haiku-5-5` | Gobble and the external / URL / file / historical ingestors. |
| `UNDERTOW_SUMMARIZE_MODEL` | `claude-sonnet-5-5` | Dreamer turn summaries and Wonder's deep analysis. |
| `UNDERTOW_FALLBACK_MODEL` | query model | Model used after repeated 429/529s. |
| `ANTHROPIC_API_KEY` | — | Required for the built-in provider. |
| `ANTHROPIC_WORKSPACE_ID` | — | Sent as `anthropic-workspace-id` (needed by identity-linked keys). |

**Provider plugins.** To use another backend without forking, point `UNDERTOW_LLM_PROVIDER_MODULE` at a module exporting:

```js
// my-provider.mjs
export const name = 'my-provider'; // optional, shown in logs
export async function createMessage({ model, system, userContent, maxTokens, thinking }) {
  const text = await callMyBackend({ model, system, prompt: userContent, maxTokens });
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
}
```

`thinking` is `undefined`, `{ type: 'disabled' }` or, for `claude-sonnet-5-5`, `{ type: 'between_tools' }`, and can be ignored by backends without a thinking mode. Throw an error with `status = 429` or `529` to get Undertow's built-in retry and model fallback. Throw an error with `connection = true` when the backend could not be reached at all (no HTTP reply), so a turn summary that failed that way is retried later instead of dropped. Set the `UNDERTOW_*_MODEL` variables to model ids your backend understands.

### Local embeddings

With `EMBEDDINGS_PROVIDER=local`, embeddings run in-process via transformers.js (default model `Xenova/all-MiniLM-L6-v2`, 384 dims). The model is downloaded once on first use; these settings control where it comes from:

| Variable | Default | Purpose |
|---|---|---|
| `EMBEDDINGS_MODEL_DIR` | `service/.models` | Model cache and pre-staged copies, laid out as `<dir>/<model id>/` (`config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`). Relative paths resolve from `service/`. |
| `EMBEDDINGS_OFFLINE` | `false` | `true` = never download; load only from `EMBEDDINGS_MODEL_DIR`. |
| `EMBEDDINGS_REMOTE_HOST` | Hugging Face Hub | Download from a mirror instead, e.g. `https://your-mirror.example/`. |

The model loads at startup. If it can't be loaded (no network access to the model host, missing files in offline mode), the service logs one `LOCAL EMBEDDINGS UNAVAILABLE` error naming the model dir and expected files, and `/health` reports `embeddings.available: false`.

### MCP endpoint

The service exposes its API as MCP tools over Streamable HTTP at `/mcp` — no separate MCP server process needed. For Claude Code:

```bash
claude mcp add --transport http undertow http://127.0.0.1:3030/mcp
```

Tools: `undertow_health_check`, `undertow_query`, `undertow_chase`, `undertow_stats`, `undertow_patterns`, `undertow_correct`, `undertow_ingest`, `undertow_spider`, `undertow_logs`, `undertow_neighbors`, `undertow_feedback`. Each returns the route's JSON plus `http_status`, flagged `isError` on non-2xx. Names and input schemas match the standalone `undertow-mcp` 1.1.0 stdio server, so it can replace it — except that the mutating tools are off by default (see `UNDERTOW_MCP_ALLOW_MUTATIONS` below).

### Network and access

| Variable | Default | Purpose |
|---|---|---|
| `UNDERTOW_HOST` | `127.0.0.1` | Interface to bind. Loopback-only by default; set `0.0.0.0` (or a specific interface IP) to accept remote callers. |
| `UNDERTOW_API_TOKEN` | — | When set, `/mcp` and every mutating `/undertow/*` request (non-GET) require `Authorization: Bearer <token>`. Read-only GET routes and `/health` stay open. |
| `UNDERTOW_MCP_ALLOW_MUTATIONS` | off | Set `true` to enable the MCP tools `undertow_spider`, `undertow_ingest` and `undertow_correct` with `action: delete`. When off they return an `isError` result explaining how to enable them. |

Hooks and tools on the same machine work unchanged with the loopback default. **Remote callers** (another machine, a container, a reverse proxy on a different host) need `UNDERTOW_HOST` set — and you should set `UNDERTOW_API_TOKEN` whenever you do; the service logs a warning if it listens beyond loopback without one. With a token set, add an `Authorization: Bearer <token>` header to each Claude Code HTTP hook, and register the MCP endpoint with it:

```bash
claude mcp add --transport http undertow http://127.0.0.1:3030/mcp --header "Authorization: Bearer $UNDERTOW_API_TOKEN"
```

### Deployment-specific lists

These lists ship empty; fill them in for your own setup.

| Setting | Where | Effect |
|---|---|---|
| `UNDERTOW_INGEST_EXCLUDE` | `service/.env` | Comma-separated, case-insensitive substrings. `node ingest-history.js` skips every project whose directory name under `~/.claude/projects` contains one. Claude Code writes `.` and path separators as `-` in those names, so use `acme-` to match a project called `acme.api`. |
| `prowler.swarmLexicon` | `service/daemon-config.json` | Array of case-insensitive substrings. Prowler does no web research on a prompt or topic that contains one. Use it for names that only mean something inside your setup (agent nicknames, private project names), which the open web would answer about an unrelated subject. |
| `gobble.skipCommandPatterns` | `service/daemon-config.json` | Array of case-sensitive substrings. Gobble ingests nothing from a tool event whose input (its first 500 characters as JSON) contains one. Use it for commands that are never worth remembering, e.g. `["speak.py"]` for a text-to-speech script your agent runs to narrate its work. |
| `keeper.cwdRules` | `service/daemon-config.json` | Array of `{ "pattern", "tier" }`. A session whose working directory contains `pattern` (case-insensitive) starts at that tier, e.g. `drone` for a folder where only automation runs. See `docs/KEEPER.md`. |

---

## Roadmap

**8-daemon plugin architecture — all live:**
- Wonder (proactive deep-thinking), Impulse (flash crafting), Gobble (ingestion), Dreamer (turn processing)
- Spider (edge discovery + pruning + GDS), Prowler (Brave + Perplexity), Janitor (quality cleanup), Tapestry (Obsidian vault)

**Core features live:**
- Vector search via Gemini embeddings (3072 dims, cosine similarity)
- Domain-scoped scoring with git-based project detection
- Fair dismissal scoring (cross-project neurons get neutral skip)
- Agent-initiated correction + chase endpoints
- Contradiction detection
- Edge saturation, consolidation windows, topology-aware decay
- Diversity enforcement, interference suppression, directional reinforcement
- Health metrics endpoint with filter bubble detection
- Neuron quality standard enforced in prompts
- UUIDs on every neuron
- Historical + URL + file ingestors
- Flash modes (haiku/both/raw)
- Toggle persistence across restarts

**In progress:**
- Per-daemon pursuit rate tracking
- Scheduled web crawler daemon
- "Aha" endpoint for explicit flash pursuit signal
- Objective success metrics

**Planned:**
- Cross-agent memory (multiple agents sharing the same graph)
- Web dashboard (HTML page for stats, recent flashes, daemon status)

---

## What This Is Not

- **Not a replacement for Claude Code's auto-memory.** MEMORY.md is always-loaded, zero-latency, structured context. Undertow is supplementary — it surfaces connections that auto-memory can't.
- **Not RAG.** RAG retrieves documents matching a query. Undertow fires associative memories the agent never queried for.
- **Not a chatbot memory feature.** ChatGPT and Gemini remember facts you tell them. Undertow remembers *patterns, connections, and contradictions* across sessions, and surfaces them without being asked.
- **Not a filing cabinet.** Undertow doesn't wait to be asked. It monitors, searches, traverses, and interrupts when it finds something worth surfacing.

---

## The Pitch

Everyone is building better filing cabinets. Undertow is building the part of the brain that fires without being asked.

---

## License

MIT
