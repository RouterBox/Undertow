# Undertow Installation Guide

This file is designed to be read by Claude Code. Point Claude at this file and it will walk through the setup.

## What Will Happen

Claude will:
1. Check that Docker and Node.js are installed
2. Start a Neo4j database in Docker (creates a persistent volume for your data)
3. Create a `.env` file with your API keys
4. Install Node.js dependencies
5. Configure Claude Code hooks in `~/.claude/settings.json`
6. Start the Undertow service
7. Verify everything is working

The graph stays local: the Neo4j database runs in Docker on your machine. Text from your sessions is sent to outside services only for the calls you configure: Anthropic's API for Haiku/Sonnet inference, Google's Gemini API for embeddings (not with `EMBEDDINGS_PROVIDER=local`), and Brave Search and Perplexity if you set their keys for Prowler.

## Prerequisites

- **Claude Code** with hooks support
- **Docker** installed and running
- **Node.js 18+**
- **Anthropic API key** with access to Haiku and Sonnet models
- **Gemini API key** for vector search, or `EMBEDDINGS_PROVIDER=local` to embed in-process with no key

## Instructions for Claude

If you are Claude Code reading this file, follow these steps:

### Step 1: Verify Prerequisites

Run these checks:
```bash
docker --version    # Need Docker 20+
node --version      # Need Node 18+
```

If either is missing, tell the user what to install and stop.

### Step 2: Configure .env

Copy the example file and fill in values:

```bash
cp service/.env.example service/.env
```

Edit `service/.env` and set, at minimum:
- `NEO4J_PASS` — pick any password; whatever you set here will be used to create the Neo4j container in the next step.
- `NEO4J_USER` — optional; defaults to `neo4j`. Used together with `NEO4J_PASS` everywhere below.
- `ANTHROPIC_API_KEY` — required for Impulse/Gobble/Dreamer/Wonder.
- `GEMINI_API_KEY` — required for vector search, unless you set `EMBEDDINGS_PROVIDER=local` (see "Local embeddings" in `README.md`).

Optional: `BRAVE_API_KEY`, `PERPLEXITY_API_KEY` for Prowler. See comments in `.env.example`.

**Important:** never commit `.env`. It's already gitignored.

### Step 3: Start Neo4j

The password you put in `.env` must match the one you create the Neo4j container with. Source `.env` first so `$NEO4J_USER` (default `neo4j`) and `$NEO4J_PASS` are set, then run docker (`NEO4J_AUTH` is composed from them for that one command):

```bash
set -a; source service/.env; set +a
NEO4J_USER="${NEO4J_USER:-neo4j}"

NEO4J_AUTH="$(printf '%s/%s' "$NEO4J_USER" "$NEO4J_PASS")" docker run -d --name neo4j \
  -p 127.0.0.1:7474:7474 -p 127.0.0.1:7687:7687 \
  -e NEO4J_AUTH \
  -e NEO4J_PLUGINS='["apoc", "graph-data-science"]' \
  -v neo4j_data:/data \
  neo4j:community
```

Wait for Neo4j to be ready:
```bash
until curl -s http://localhost:7474 > /dev/null 2>&1; do sleep 2; done
```

If Neo4j is already running (`docker ps` shows it), skip this step. If you need to change the password later, you'll need to either reset it via cypher-shell or recreate the container.

### Step 4: Install Dependencies

```bash
cd <repo-root>/service
npm install
```

### Step 5: Configure Claude Code Hooks

Add these hooks to `~/.claude/settings.json`. If the file already has a `hooks` section, merge these entries. If not, create the hooks section.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:3030/undertow/query",
            "timeout": 5
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:3030/undertow/session-start",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:3030/undertow/ingest",
            "timeout": 3
          }
        ]
      }
    ],
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:3030/undertow/summarize",
            "timeout": 30
          }
        ]
      }
    ],
    "PostCompact": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "http",
            "url": "http://localhost:3030/undertow/rehydrate",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

**Important:** Do not overwrite existing hooks. Merge with any existing configuration.

### Step 6: Create Neo4j Indexes

Connect to Neo4j and create required indexes:

```bash
NEO4J_USER="${NEO4J_USER:-neo4j}"
curl -X POST http://localhost:7474/db/neo4j/tx/commit \
  -H "Content-Type: application/json" \
  -u "$NEO4J_USER:$NEO4J_PASS" \
  -d '{
    "statements": [
      {"statement": "CREATE INDEX neuron_name IF NOT EXISTS FOR (n:Neuron) ON (n.name)"},
      {"statement": "CREATE INDEX neuron_type IF NOT EXISTS FOR (n:Neuron) ON (n.node_type)"},
      {"statement": "CREATE INDEX neuron_tier IF NOT EXISTS FOR (n:Neuron) ON (n.tier)"},
      {"statement": "CREATE CONSTRAINT neuron_unique_name IF NOT EXISTS FOR (n:Neuron) REQUIRE n.name IS UNIQUE"}
    ]
  }'
```

The statements run as one transaction: if the response has anything in its `errors` list, none of them was applied. The service does not create these itself. Check that the constraint exists with `SHOW CONSTRAINTS` (in the Neo4j Browser at http://localhost:7474). If Neo4j refuses the constraint because the `neuron_name` index already covers `name`, run `DROP INDEX neuron_name` and send the request again without the `neuron_name` line: the constraint brings its own index on `name`.

### Step 7: Start Undertow

```bash
bash <repo-root>/start.sh
```

Or manually:
```bash
node <repo-root>/service/server.js &
```

### Step 8: Verify

```bash
curl http://localhost:3030/health
```

Expected response: `{"status":"ok","neo4j":"connected","enabled":true,...}`

`status` has three values:

- `ok` — Neo4j answers, and neither embeddings nor model calls are failing.
- `degraded` — Neo4j answers, but embedding calls or model calls are failing. The response adds a `degraded` list with one entry per cause:
  - `embeddings: <reason>`, the reason being `quota`, `auth`, `network`, `error`, or `model-load` (the local model could not be loaded; the load is tried again 10 minutes later, on the next embedding call). `embeddings` carries the details. Flashes still work, from keyword search instead of vector search, and the status returns to `ok` by itself after the next embedding call that succeeds.
  - `llm: <what is wrong>`, naming the model ids. `llm` carries the details.
- `error` (HTTP 503) — Neo4j cannot be reached.

An embedding provider that is not set up at all (no `GEMINI_API_KEY` with the Gemini provider) does not make the status `degraded`: look at `embeddings.state` (`unconfigured`, `untested`, `ok` or `degraded`) and `embeddings.available`.

`llm` reports the model calls since the service started:

- `state`: `untested` (no model called yet), `ok`, `failing` or `unreachable`. Only the last two make the status `degraded`.
- `failing`: the model ids the provider rejects (HTTP 400, 401, 402, 403, 404, 413 or 422: an unknown model id, a refused parameter, a bad key). A model stays here until a call to it works. Calls to it return nothing and no other model is tried, so the fix is in the configuration: the key, or `UNDERTOW_QUERY_MODEL`, `UNDERTOW_INGEST_MODEL`, `UNDERTOW_SUMMARIZE_MODEL`.
- `unreachable`: the model ids whose most recent call got no usable answer (no connection, a timeout, another HTTP error, or still busy after every retry).
- `models`: per model id, the counts `ok`, `rejected`, `unreachable`, the times `lastOkAt`, `lastRejection`, `lastUnreachable`, and its own `state`.

This is the service's own health. `GET /undertow/health` is a different report, about the graph. Its `alerts` list carries `EMBEDDINGS_DEGRADED` and `LLM_DEGRADED` for the two conditions above, beside the graph alerts: `GRAPH_DYING`, `LOW_DIVERSITY`, and `FILTER_BUBBLE`. `FILTER_BUBBLE` (the top tenth of surfaced neurons takes more than 80% of retrievals) is judged only once at least 20 different neurons have been surfaced; until then `diversity.status` reads `insufficient data`, and `diversity.surfacedNeurons` gives the count. Any alert makes its `status` `NEEDS_ATTENTION`.

### Step 9: Test Flash Injection

Start a new Claude Code session (the hooks activate on session start). Type any prompt. You should see `[UNDERTOW-FLASH]` in the hook output, or "no flashes" if the graph is empty.

To seed an initial neuron for testing:
```bash
NEO4J_USER="${NEO4J_USER:-neo4j}"
curl -X POST http://localhost:7474/db/neo4j/tx/commit \
  -H "Content-Type: application/json" \
  -u "$NEO4J_USER:$NEO4J_PASS" \
  -d '{
    "statements": [
      {"statement": "CREATE (n:Neuron {name: \"Undertow Installation\", node_type: \"episode\", tier: \"T2_working\", flash_summary: \"Undertow was installed and configured successfully\", base_score: 50, times_surfaced: 0, times_pursued: 0, times_dismissed: 0, created_at: datetime(), last_surfaced: datetime(), source: \"user_input\"}) RETURN n.name"}
    ]
  }'
```

### Step 10: Add Flash Hygiene Instructions to CLAUDE.md

If the user's project has a `CLAUDE.md` file, append these instructions. If not, create one. This teaches the agent how to handle Undertow flashes responsibly.

```markdown
## Undertow Flash Hygiene

When Undertow injects a flash (`[UNDERTOW-FLASH]`), evaluate it critically:

1. **If the flash contains stale or incorrect data** — investigate the neuron by querying Neo4j, then correct it:
   ```bash
   curl -X POST http://localhost:3030/undertow/correct -H "Content-Type: application/json" \
     -d '{"neuron": "name", "action": "update", "flash_summary": "corrected text", "reason": "why this was wrong"}'
   ```
   Actions: `update` (fix it), `delete` (remove it, refused if >5 connections), `demote` (archive it, fast decay).

2. **If a flash is irrelevant** (cross-project noise, wrong context) — note the dismissal in your response. The Stop hook will record it and weaken the neuron.

3. **If a flash is useful** — reference it in your response. The pursuit will strengthen the memory.

**Rules:** Always investigate before correcting. Don't silently ignore bad data — stale memories poison the graph. Every correction requires a reason.
```

**Why this matters:** Without these instructions, the agent will politely ignore bad flashes. Stale data accumulates. The graph becomes misleading. The correction endpoint exists specifically so the agent can fix bad memories on the fly.

---

## Troubleshooting

**Service won't start:** Check that `.env` exists in the `service/` directory with a valid Anthropic API key.

**Neo4j connection refused:** Make sure Docker is running and the neo4j container is up: `docker ps | grep neo4j`. The service connects to `bolt://127.0.0.1:7687` unless `NEO4J_URI` says otherwise; a container created by Step 3 or `start.sh` publishes its ports on `127.0.0.1` only.

**Restarting with `start.sh`:** if something already answers on port 3030, the script stops it first. On Linux and macOS it looks up the process listening on the port (with `lsof`, or `ss` when there is no `lsof`), sends it a normal termination signal, waits up to five seconds and only then forces it. It stops only a process whose command line contains `server.js`: if anything else holds the port, the script names it, stops nothing and exits. If it cannot find the process at all, it says so and goes on, and the new service then fails to bind the port. On Windows (Git Bash) it ends the process listening on port 3030 without that check. The script manages one Neo4j container, named exactly `neo4j`; it warns, and changes nothing, when that container publishes its ports on every interface, or when another container already publishes port 7687.

**Hooks not firing:** Restart Claude Code after modifying `settings.json`. Hooks are loaded at session start.

**Flashes are slow (>5s):** This is usually Anthropic API latency. The hook timeout is 5 seconds. If Haiku is slow, flashes will be dropped silently and your session continues normally.

**"connection refused" on port 3030:** The Undertow service isn't running. Start it with `bash start.sh` or `node service/server.js`.
The service binds `127.0.0.1` by default, so callers on another machine or in a container also get "connection refused" — set `UNDERTOW_HOST=0.0.0.0` (and `UNDERTOW_API_TOKEN`) in `service/.env`.

**`LOCAL EMBEDDINGS UNAVAILABLE` at startup** (only with `EMBEDDINGS_PROVIDER=local`): the embedding model couldn't be downloaded or found, so vector search is off (`/health` shows `embeddings.available: false`). If the model host is blocked on your network, set `EMBEDDINGS_REMOTE_HOST` to a mirror, or copy the model files into `EMBEDDINGS_MODEL_DIR` (default `service/.models/<model id>/`; the error lists the exact files) and set `EMBEDDINGS_OFFLINE=true`. A cache from an earlier install has the same layout and can be copied in.

**401 unauthorized:** `UNDERTOW_API_TOKEN` is set, so `/mcp` and mutating `/undertow/*` calls need an `Authorization: Bearer <token>` header (hooks included).

## Upgrading an install from November 2026 or earlier

These notes are for a clone last updated before the commits of 8 December 2026 (`git log -1 --format=%cs` in the clone shows the date of the code you run). No data migration is needed: new neuron properties are additive, and the service creates the one new constraint (for its per-day pursuit counters) at startup. Back up the graph first anyway ([backupAndRestoreDataGuide.md](backupAndRestoreDataGuide.md)). Then go through these in order.

### 1. The daemon config file is now local

Until 8 December 2026 `service/daemon-config.json` was a tracked file, and the service rewrote it whenever settings were changed over HTTP. It is now two files: `service/daemon-config.default.json` (tracked, the shipped defaults, never written by the service) and `service/daemon-config.json` (yours, not tracked, optional, only the keys that differ). The update renames the old tracked file to the defaults file. "Daemon settings" in `README.md` describes the layout.

Before you pull, put your old file aside and give git back the version it expects:

```bash
cp service/daemon-config.json ../daemon-config.before-upgrade.json
git checkout -- service/daemon-config.json
git pull
```

After the pull there is no `service/daemon-config.json` and the service runs on the shipped defaults. Compare your saved copy with `service/daemon-config.default.json` and write a new `service/daemon-config.json` holding only the keys you had changed, under `"daemons"`. Do not copy the old file back whole: it would pin every setting to its November value, including keys that have since been renamed (points 2 and 5).

If you pulled without doing this:

- **`git pull` stopped with "Your local changes to the following files would be overwritten"**: nothing was changed. Run the three commands above.
- **The pull reported a conflict in `service/daemon-config.default.json`, or `git status` shows that file as modified**: git followed the rename and carried your edits (committed, or stashed and re-applied by an autostash) into the defaults file. Save what you need from it, then put the shipped file back: `git checkout HEAD -- service/daemon-config.default.json`. If the pull was a merge that is still in progress, finish it with `git commit`.
- **Git said an autostash could not be applied and your changes are in the stash**: `git stash list` shows it. Write your old file out of it with `git show "stash@{0}:service/daemon-config.json" > ../daemon-config.before-upgrade.json`, restore the defaults file as in the previous point, and drop the entry with `git stash drop` once you have checked the saved copy.

The service logs `DAEMON DEFAULTS NOT LOADED` or `DAEMON DEFAULTS DAMAGED` at every start for as long as the defaults file is missing or unusable.

### 2. Pruning is off, under a new key, and archives instead of deleting

- The switch is now `spider.pruneUnusedNeurons`, and it ships `false`. The old key `spider.pruneEnabled` is ignored whatever its value; when it is set the service logs one warning asking you to remove it. A config kept from an old install, where that key was `true`, therefore prunes nothing.
- A pruned neuron is no longer deleted. It is renamed, marked superseded and keeps its content and edges, and can be listed and restored ("Pruning" in `README.md`, which also lists the criteria).
- **Do not switch pruning on for a graph that ran older code without reading this.** Pruning reads two counters on each neuron, `times_surfaced` and `times_dismissed`. Code from before 21 November 2026 did not count showings at all. Code from then until 8 December 2026 counted every candidate retrieved for a prompt as shown, and applied a turn's verdict to every candidate, whether or not anything about it reached the session. On such a graph the counters say "shown often and dismissed" about neurons that were never shown. To start the counters again from zero (optional; only needed if you intend to enable pruning):

  ```cypher
  // OPTIONAL. Resets the showing and dismissal counts of every current neuron.
  MATCH (n:Neuron) WHERE n.superseded IS NULL
  SET n.times_surfaced = 0, n.times_dismissed = 0;
  ```

  Nothing in recall reads these two counters, so flashes are not affected. `/undertow/stats`, the vault pages and the all-time figures of `GET /undertow/health` start over with them: `diversity` reads `insufficient data` until 20 neurons have been surfaced again, and `growthRatio.ratio` reads 0 until there is a dismissal. `times_pursued` and `base_score` are left as they are. After the reset a neuron needs `spider.pruneMinSurfaced` new showings and `spider.pruneMinDismissed` new dismissals before it can be pruned.
- `POST /undertow/daemon-config/spider` can switch pruning on, and needs no credentials unless `UNDERTOW_API_TOKEN` is set.

### 3. Summarize model

Dreamer and Wonder default to `claude-sonnet-5-5` (it was `claude-sonnet-5` until 28 November 2026). If your API key, gateway or provider module does not serve that model, set `UNDERTOW_SUMMARIZE_MODEL` in `service/.env` to one it does. Only 429 and 529 answers fall back to another model. When the provider rejects the model id, calls with it return nothing, so turns are not summarized; the service log shows `MODEL CALL REJECTED` (at most once every 10 minutes per model), `/health` answers `degraded` and lists the model under `llm.failing`, and `GET /undertow/health` raises `LLM_DEGRADED`.

### 4. Agent sessions

With no agent roster configured, no folder listed in `keeper.agentCwdPatterns` and no session declared an agent, every session is treated as a person's: what it writes goes to the live graph. If you run automated agents against the same service and want their writes held, configure one of the three ([docs/KEEPER.md](docs/KEEPER.md), "Agent sessions").

### 5. Lists that now ship empty

Three built-in lists were removed; re-enter what you relied on:

- `gobble.skipCommandPatterns` in `service/daemon-config.json`: commands Gobble should never ingest. The names of two text-to-speech scripts used to be built in.
- `prowler.privateTerms` in `service/daemon-config.json`: words Prowler must not research on the web. Its earlier name, `prowler.swarmLexicon`, is still read, and entries under both names apply; use the new name in a new file.
- `UNDERTOW_INGEST_EXCLUDE` in `service/.env`: projects `node ingest-history.js` must skip.

### 6. Health answers that are new

- `/health` can answer `degraded`, for failing embeddings or failing model calls (Step 8). A monitor that expects exactly `ok` needs to know.
- `GET /undertow/health` (and the `undertow_health_check` tool) judges the pursuit/dismissal ratio over the last 30 days, and only once at least 20 flashes were judged in that window. Until then, and again whenever a window is that thin, `status` is `UNKNOWN` unless an alert makes it `NEEDS_ATTENTION`. This is expected and not a fault.

### 7. Neo4j address

The service connects to `bolt://127.0.0.1:7687` by default (it was `bolt://localhost:7687`), because the container's port is published on the IPv4 loopback address only. If your Neo4j listens somewhere else, set `NEO4J_URI` in `service/.env`.

### 8. Push guard (contributors)

If you installed the push guard in this clone, run `sh scripts/install-hooks.sh` again after pulling: the hook is a copy of `scripts/pre-push-guard.sh` and does not update itself.

## Startup Script

For daily use, just run:
```bash
bash /path/to/Undertow/start.sh
```

This starts Neo4j (if not running) and the Undertow service. The service runs in the foreground — use a terminal tab or `&` for background.

## Flash Monitor

To see Undertow's activity in real-time, open another terminal:
```bash
node /path/to/Undertow/service/flash-monitor.js
```

This shows a live feed of flashes, ingestions, and pursuit tracking.
