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
| **Retrieval** | Similarity search | Semantic and word search combined, plus graph traversal |
| **Learning** | Static | Pursuit/dismissal feedback — useful memories get stronger, noise fades |
| **Architecture** | Inside the agent | *Beneath* the agent — infrastructure, not a feature |
| **Cross-session** | Reset or explicit export | Persistent graph, continuous across all sessions |
| **Search** | Keyword / vector similarity | Semantic vector search (Gemini embeddings, 3072 dims, or a local model) |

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

In the default mode (`haiku`) a flash is free text, so the model is also asked which candidate memories each flash draws on. At most three are recorded per flash. Those are the neurons counted as shown, judged when the turn ends, kept out of the same session for the re-flash window (below), and offered to the turn's summary as the neurons a correction may supersede. A flash for which the model names no source is still injected; no neuron is counted, judged or suppressed for it.

**Not shown twice.** A neuron injected into a session is not injected into that session again for `impulse.reflashWindowHours` (default 6; `0` turns this off). A compaction resets it, and an explicit `undertow_query` tool call is always answered in full. In `both` mode a neuron shown only as a raw line is not written as a raw line again within the window but can still become the source of a flash; it is then counted as shown, and judged, a second time.

**Project match.** The session's working directory is its project key. A neuron tagged with the same folder, a folder above it or a folder below it belongs to the project, provided the upper folder is at least three path segments deep (`/srv/work/app`, `c:/work/app`) and is not a home directory. A home directory is `/home/<name>` at the filesystem root, or `users/<name>` at a drive root: `/Users/<name>` on macOS, `c:/users/<name>`, and `/mnt/c/users/<name>` (the same folder seen from WSL), in any case. It never acts as a project's parent folder. A folder named `home` elsewhere (`d:/home/...`) is an ordinary folder. A shallower key such as `/srv/app` matches only itself. Neurons with no project tag, or tagged `general`, belong to every project.

### Ingestion (Automatic Memory Creation)
Undertow watches your conversation through Claude Code hooks. After each tool use, Haiku evaluates whether something worth remembering happened — a decision, an insight, a breakthrough. If so, it creates a "neuron" in the graph and connects it to related neurons. Most events are noise and get skipped. The graph grows selectively.

### Feedback Loop (Self-Tuning)
When Undertow flashes a memory and your agent references it in its response, that's a **pursuit** — the memory proved useful. If the agent ignores the flash, that's a **dismissal**. Pursued memories get stronger. Dismissed memories fade. Over time, Undertow learns what's useful for *you*.

Known limits of the turn judgement:

- A task notification that arrives in an idle session and starts a turn is read as arriving in the middle of one. A flash left unjudged by the turn before it can then be judged against the new turn's reply, if it was injected in the last 10 minutes.
- When a correction cannot be applied to a neuron by name and is kept as a new insight, a second, different correction of the same fact later in the session shares most of its words with the first and is not written.
- In `both` mode each raw line is judged like a flash, and a neuron can be counted as shown twice in a session (see "Not shown twice" above).

### Decay (Forgetting)
Old, untouched memories naturally decay. T1 memories (core identity, preferences) decay slowly (~139 day half-life). T3 archive memories decay quickly (~14 days). Pursuit resets the clock. Decay only nudges recall: a faded memory that fits the prompt is still found.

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

- **Neo4j** graph database runs locally in Docker. The graph stays on your machine; see [Installation](#installation) for what is sent to outside services.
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

Every daemon is a pluggable module in `service/daemons/`, switched on or off in `service/daemon-config.json` or with `POST /undertow/daemon-config/:daemon` (see [Daemon settings](#daemon-settings)). The graph is a data lake; daemons are actors reading from and writing to it.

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

The graph database and the service run on your machine, and the graph lives in a Docker volume there. Text from your sessions leaves the machine only in calls to the services you configure: the LLM provider (Anthropic by default) for the Haiku/Sonnet calls that judge memories, Google's Gemini API for embeddings (unless you set `EMBEDDINGS_PROVIDER=local`), and Brave Search and Perplexity if you give Prowler their keys.

**Requirements:**
- Claude Code (with hooks support)
- Docker
- Node.js 18+
- Anthropic API key (Haiku + Sonnet access)
- Gemini API key for vector search, or `EMBEDDINGS_PROVIDER=local` (see [Local embeddings](#local-embeddings))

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
| `UNDERTOW_PICK_MODEL` | query model | Curated mode only: chooses which memories to show. A larger model shows fewer unrelated ones, for a slower and dearer prompt; measure it with `eval-recall.js run --pick`. |
| `UNDERTOW_INGEST_MODEL` | `claude-haiku-5-5` | Gobble and the external / URL / file / historical ingestors. |
| `UNDERTOW_SUMMARIZE_MODEL` | `claude-sonnet-5-6` | Dreamer turn summaries and Wonder's deep analysis. |
| `UNDERTOW_FALLBACK_MODEL` | query model | Model used after repeated 429/529s. |
| `ANTHROPIC_API_KEY` | — | Required for the built-in provider. |
| `ANTHROPIC_WORKSPACE_ID` | — | Sent as `anthropic-workspace-id` (needed by identity-linked keys). |

**Provider plugins.** To use another backend without forking, point `UNDERTOW_LLM_PROVIDER_MODULE` at a module exporting:

```js
// my-provider.mjs
export const name = 'my-provider'; // optional, shown in logs
export async function createMessage({ model, system, userContent, maxTokens, thinking, effort }) {
  const text = await callMyBackend({ model, system, prompt: userContent, maxTokens });
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
}
```

`thinking` is `undefined`, `{ type: 'disabled' }` or, for `claude-sonnet-5-5`, `{ type: 'between_tools' }`. `effort` is `'low'` for `claude-sonnet-5-6`, whose thinking cannot be turned off, and otherwise `undefined`. A module that calls Claude should send it as `output_config.effort`, or the model thinks at its default, higher effort. Both can be ignored by backends without a thinking mode. Throw an error with `status = 429` or `529` to get Undertow's built-in retry and model fallback. Throw an error with `connection = true` when the backend could not be reached at all (no HTTP reply), so a turn summary that failed that way is retried later instead of dropped. Any other error with a `status` ends the call (it returns nothing, and no other model is tried), and the status decides what `/health` reports: `400`, `401`, `402`, `403` or `404` marks the model failing until a call to it works (a wrong model id or key: `llm.failing`, status `degraded`); `413` or `422` rejects only that request and leaves the model's state unchanged; any other status counts the model as unreachable. An error with neither `status` nor `connection` also counts it as unreachable. Set the `UNDERTOW_*_MODEL` variables to model ids your backend understands.

### Local embeddings

With `EMBEDDINGS_PROVIDER=local`, embeddings run in-process via transformers.js (default model `Xenova/all-MiniLM-L6-v2`, 384 dims). The model is downloaded once on first use; these settings control where it comes from:

| Variable | Default | Purpose |
|---|---|---|
| `EMBEDDINGS_MODEL_DIR` | `service/.models` | Model cache and pre-staged copies, laid out as `<dir>/<model id>/` (`config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`). Relative paths resolve from `service/`. |
| `EMBEDDINGS_OFFLINE` | `false` | `true` = never download; load only from `EMBEDDINGS_MODEL_DIR`. |
| `EMBEDDINGS_REMOTE_HOST` | Hugging Face Hub | Download from a mirror instead, e.g. `https://your-mirror.example/`. |

The model loads at startup. If it can't be loaded (no network access to the model host, missing files in offline mode), the service logs one `LOCAL EMBEDDINGS UNAVAILABLE` error naming the model dir and expected files, and `/health` answers `degraded` with `embeddings.state: "degraded"`, `embeddings.reason: "model-load"` and `embeddings.available: false`. The load is tried again on the first embedding call that comes at least 10 minutes after the failure, so a cause that goes away needs no restart; calls in between get no embedding.

### MCP endpoint

The service exposes its API as MCP tools over Streamable HTTP at `/mcp` — no separate MCP server process needed. For Claude Code:

```bash
claude mcp add --transport http undertow http://127.0.0.1:3030/mcp
```

Twelve tools: `undertow_health_check`, `undertow_query`, `undertow_chase`, `undertow_stats`, `undertow_patterns`, `undertow_correct`, `undertow_ingest`, `undertow_spider`, `undertow_logs`, `undertow_neighbors`, `undertow_feedback`, `undertow_held`. Each returns the route's JSON plus `http_status`, flagged `isError` on non-2xx. The first eleven keep the names of the standalone `undertow-mcp` 1.1.0 stdio server, so this endpoint can replace it — except that the mutating tools are off by default (see `UNDERTOW_MCP_ALLOW_MUTATIONS` below). `undertow_held` lists the neurons held from agent sessions (see [docs/KEEPER.md](docs/KEEPER.md)).

A Keeper cwd rule can only be applied to a tool call if the client says which folder its session runs in: add the request header `X-Undertow-Cwd: <folder>` to the MCP entry. This matters for the `off` tier. A tool call from an excluded folder or session is refused only when it carries that header, a `cwd` argument (`undertow_query`), or the session's real `session_id`. `undertow_stats`, `undertow_patterns`, `undertow_logs`, `undertow_health_check` and `undertow_correct` take no session id, and `undertow_neighbors` passes one on only with `held: true`, so through an MCP entry without the header a session in an excluded folder can still read memory. Where that must not happen, give the folder no Undertow MCP entry, or set `UNDERTOW_API_TOKEN` and keep the token away from it (the token closes `/mcp`; the plain read-only GET routes stay open). More in [docs/KEEPER.md](docs/KEEPER.md).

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

### Service files

| Variable | Default | Purpose |
|---|---|---|
| `UNDERTOW_LOG_DIR` | `service/logs` | Directory for the daily log files (`undertow-YYYY-MM-DD.log`). The flash monitor reads the same variable. |
| `UNDERTOW_KEEPER_LEDGER` | `service/keeper-ledger.json` | File the Keeper persists its session ledger to. |
| `UNDERTOW_DAEMON_CONFIG` | `service/daemon-config.json` | Path of this install's own daemon settings file (see [Daemon settings](#daemon-settings)). |
| `UNDERTOW_DEFAULT_TIER` | — | Tier (`conscious`, `observer`, `drone` or `off`) for a session that declares none and matches no cwd rule. Unset, such a session starts as a candidate and earns `conscious` by behaviour. See [docs/KEEPER.md](docs/KEEPER.md). |

`npm test` points the first two at a temporary directory, and reads no local daemon settings file unless the third is set, so a test run never reads or writes a live install's files; leave them unset in `service/.env` unless you want the files somewhere else.

### Daemon settings

Per-daemon settings come from two files, merged when they are loaded:

- `service/daemon-config.default.json` holds the shipped defaults. It is tracked in git and the service never writes it. Do not edit it: an update replaces it.
- `service/daemon-config.json` holds this install's own settings. It is not tracked (it is in `service/.gitignore`), it is optional, and it needs only the keys that differ from the defaults. `UNDERTOW_DAEMON_CONFIG` in the service's environment gives it another path.

```json
{
  "daemons": {
    "impulse": { "reflashWindowHours": 12 },
    "keeper": { "cwdRules": [{ "pattern": "ci-runner", "tier": "drone" }] }
  }
}
```

The local file overrides the defaults key by key inside each `daemons.<name>` block and inside `global`. The merge is one level deep: a value that is itself a list or an object (`keeper.cwdRules`, `gobble.skipCommandPatterns`) replaces the default whole, so to change one entry of a list, write the whole list. Any other top-level key (`reservedNamespaces`) is taken whole from the local file when it is there.

`GET /undertow/daemon-config` reads both files again and returns the merged result. `POST /undertow/daemon-config/:daemon` with a JSON object writes those keys into the local file (creating it if needed) and reloads; a name that is not a daemon is answered 400. Most daemons look their settings up each time they run, so a change made through either route applies from the next run with no restart; a file edited by hand applies at the next start, or after the next `GET`. Read only at startup, so a restart is needed: everything under `keeper`, `reservedNamespaces`, and `vaultwatch`.

**The `POST` route can change any daemon setting, including switching pruning on. It asks for no credentials unless `UNDERTOW_API_TOKEN` is set** (see [Network and access](#network-and-access)).

When a file cannot be used, the service says so in its log at every start:

- Defaults file missing, not valid JSON, or without a `daemons` object: an error line `DAEMON DEFAULTS NOT LOADED`. Every daemon runs on the defaults in its own code, each switched on or off as the shipped file has it, and the local file still applies on top. Restore it with `git checkout -- service/daemon-config.default.json`.
- One daemon's block in the defaults file is not an object: `DAEMON DEFAULTS DAMAGED`, and only that daemon falls back to the defaults in its code.
- Local file not valid JSON: a warning, the whole file is ignored and the defaults apply. A `POST` is refused until the file is fixed or removed, so a broken file is never overwritten.
- A block of the local file that is not an object: a warning, and that block is ignored.

The less obvious keys:

| Setting | Default | Effect |
|---|---|---|
| `impulse.reflashWindowHours` | `6` | A neuron already injected into a session is not injected into that session again for this many hours (a compaction resets it). `0` turns the suppression off. An explicit `undertow_query` tool call is always answered in full. In `haiku` mode a neuron counts as injected only when the model named it as a source of a flash (at most three per flash). |
| `spider.pruneUnusedNeurons` | `false` | `true` lets Spider archive neurons that were shown repeatedly and never used. See [Pruning](#pruning). |
| `spider.runLockStaleMinutes` | `360` | One Spider run at a time per namespace: a run asked for while another is going is skipped. A run that has not finished after this many minutes loses its lock and a new one may start. The earlier run cannot be cancelled, so if it was only slow the two then overlap, with duplicate model calls and possibly duplicate edges. Raise it for a very large graph; do not lower it below the length of a full sweep. |
| `spider.minIntervalSeconds` | `300` | Minimum pause between two Spider runs started by the Stop hook, per namespace. Not in the defaults file; 300 is the code's default. |
| `janitor.minIntervalSeconds` | `300` | The same pause for Janitor. Not in the defaults file; 300 is the code's default. |
| `dreamer.repeatTurnHours` | `6` | A turn is not sent to the summarizer when the same session went through the same turn within this many hours (the same prompt and the same reply; only ids and times are ignored, every other number counts), that turn's summary came back empty, and no flash or feedback is waiting for a verdict. Only the model call is left out: Wonder, Spider and Janitor are started as after any other turn. `0` turns the check off. Not in the defaults file; 6 is the code's default. `node service/replay-repeat-turn.js <from> <to>` replays your own transcripts through the check and prints how many turns it would leave out. |
| `dreamer.agentTurnInsights` | `true` | `false`: a turn of an agent session is sent to the summarizer only when a flash or explicit feedback is waiting for a verdict. Every other agent turn costs no model call and produces no held insight and no train of thought; an agent that wants something kept writes it with `undertow_ingest`. Wonder, Spider and Janitor are started as after any other turn. Turns of human sessions are not affected. Not in the defaults file; `true` (every agent turn is summarized) is the code's default. |
| `prowler.maxDeepResearchPerSession` | `2` | How many topics Prowler may research with Perplexity in one session. |
| `keeper.agentRosters` | `[]` | URLs that list the agent sessions running now. A listed session is treated as an agent session: what it writes is held, not live. **With none configured, and no folder or session declared, every session is treated as a person's and writes to the live graph.** |
| `keeper.agentRosterKinds` | `[]` | Empty: every session a roster lists is an agent. Not empty: a roster entry that has a `kind` counts only when its kind is listed here. |
| `keeper.agentRosterUnreachable` | `"live"` | What a session is taken for while a roster does not answer and has never listed it. `"live"`: a person's, it writes as usual, and the insights its turns write are marked `origin_kind: "roster-unanswered"`. `"hold"`: unknown, its turns are held and its tool-event ingests dropped. |
| `keeper.agentCwdPatterns` | `[]` | Case-insensitive substrings, either path separator. A session whose working directory contains one is an agent session, and stays one for the rest of the session, unless it is declared human. |
| `reservedNamespaces` (top level) | `[]` | Namespaces no client request may name; such a request is refused. |

The Keeper settings are explained in [docs/KEEPER.md](docs/KEEPER.md). Wonder has no model setting of its own: it uses `UNDERTOW_SUMMARIZE_MODEL`.

Some keys in the defaults file currently have no effect, because no code reads them: `spider.similarityThreshold`, `wonder.maxCandidates`, `wonder.stalenessMinutes`, `prowler.onlyDuringExploration`, `prowler.adjacentTopicsOnly`, `tapestry.syncOnSessionEnd`, `janitor.schedule`, `global.maxDaemonConcurrency` and `global.logDaemonActivity`. (`spider.schedule` is read: Spider runs at the end of a turn only when it is `"session-end"`.)

**Spider and neurons that connect to nothing.** A neuron gets one edge-discovery pass when it is new. If that pass finds it no edge, it gets another after 7 days, and each further pass that still finds none doubles the wait (14, 28, 56, 112 days) up to 180 days. A pass that could not be completed (a failed query, no usable model answer) does not count as "found nothing".

### Pruning

Off by default. `spider.pruneUnusedNeurons: true` switches it on.

Pruning archives, it does not delete. At the end of a Spider run, up to 10 neurons (lowest score first) that meet **all** of these are archived:

- a current neuron of the graph being spidered (held neurons are never pruned);
- tier `T3_archive` and `base_score` below `spider.pruneThreshold` (5);
- shown at least `spider.pruneMinSurfaced` times (5) and judged dismissed at least `spider.pruneMinDismissed` times (3);
- never pursued (a chase or a `used`/`useful` verdict counts as a pursuit);
- created more than `spider.pruneMinAge` days ago (30), and not refreshed in that time;
- not shown to a session in the last 24 hours (`last_shown_at`): a showing is judged when its turn ends, and one left unjudged is dropped after 24 hours, so no verdict can come later;
- no other neuron links to it, and it links to fewer than 3;
- it is not the current version of a corrected fact.

An archived neuron keeps its content and its edges. It is renamed to `<name> (pruned <date> <time>)` and marked `superseded`, the state every recall path already leaves out, and `pruned_at` tells it from a corrected fact. Each one is named in the service log.

List what was pruned:

```cypher
MATCH (n:Neuron) WHERE n.pruned_at IS NOT NULL
RETURN n.name, n.flash_summary, n.pruned_at ORDER BY n.pruned_at DESC;
```

The date and time in the name are UTC. Restore one by giving it its name back (the part before ` (pruned ...)`). First check that no newer neuron has taken that name; this must return 0:

```cypher
MATCH (n:Neuron {name: "Old cache key format"}) RETURN count(n);
```

The service does not create a uniqueness constraint on names. With the `neuron_unique_name` constraint from Step 6 of [INSTALL.md](INSTALL.md) a clashing rename fails; without it, it succeeds and leaves two neurons with one name. Then:

```cypher
MATCH (n:Neuron {name: "Old cache key format (pruned 2026-12-08 14:05)"})
SET n.name = "Old cache key format"
REMOVE n.superseded, n.superseded_at, n.pruned_at;
```

A restored neuron still meets the criteria, so with pruning on it is archived again at a later run unless it has been pursued since or you move it out of `T3_archive`.

Two cautions. The counters pruning reads (`times_surfaced`, `times_dismissed`) were not kept reliably by versions before December 2026: see "Upgrading" in [INSTALL.md](INSTALL.md) before switching pruning on for an older graph. And the setting can be changed over HTTP by anything that can reach the service (see the note on the `POST` route above).

### Deployment-specific lists

These lists ship empty; fill them in for your own setup.

| Setting | Where | Effect |
|---|---|---|
| `UNDERTOW_INGEST_EXCLUDE` | `service/.env` | Comma-separated, case-insensitive substrings. `node ingest-history.js` skips every project whose directory name under `~/.claude/projects` contains one. Claude Code writes `.` and path separators as `-` in those names, so use `acme-` to match a project called `acme.api`. |
| `prowler.privateTerms` | `service/daemon-config.json` | Array of case-insensitive substrings (one string is read as a list of one). Prowler does no web research on a prompt or topic that contains one. Use it for names that only mean something inside your setup (internal project, product or host names): the open web would answer about an unrelated subject, and the name itself would leave the machine. A value that is neither a list nor a string is ignored with a warning. |
| `gobble.skipCommandPatterns` | `service/daemon-config.json` | Array of case-sensitive substrings. Gobble ingests nothing from a tool event whose input (its first 500 characters as JSON) contains one. Use it for commands that are never worth remembering, e.g. `["speak.py"]` for a text-to-speech script your agent runs to narrate its work. |
| `keeper.cwdRules` | `service/daemon-config.json` | Array of `{ "pattern", "tier" }`. A session whose working directory contains `pattern` (case-insensitive) starts at that tier, e.g. `drone` for a folder where only automation runs. See `docs/KEEPER.md`. |

---

## Roadmap

**8-daemon plugin architecture — all live:**
- Wonder (proactive deep-thinking), Impulse (flash crafting), Gobble (ingestion), Dreamer (turn processing)
- Spider (edge discovery + pruning + GDS), Prowler (Brave + Perplexity), Janitor (quality cleanup), Tapestry (Obsidian vault)

**Core features live:**
- Vector search via Gemini embeddings (3072 dims, cosine similarity)
- Domain-scoped scoring by working directory (the session's `cwd` is the project key)
- Fair dismissal scoring (cross-project neurons get neutral skip)
- Agent-initiated correction + chase endpoints
- Contradiction detection
- Edge saturation, consolidation windows, topology-aware decay
- Diversity enforcement, interference suppression, directional reinforcement
- Health metrics endpoint with filter bubble detection
- Neuron quality standard enforced in prompts
- UUIDs on every neuron
- Historical + URL + file ingestors
- Flash modes (haiku/both/raw/curated)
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
