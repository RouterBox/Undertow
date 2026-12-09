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
- `degraded` — Neo4j answers, but embedding calls are failing, or a model is failing or unreachable (`llm.state` below). The response adds a `degraded` list with one entry per cause:
  - `embeddings: <reason>`, the reason being `quota`, `auth`, `network`, `error`, or `model-load` (the local model could not be loaded; the load is tried again 10 minutes later, on the next embedding call). `embeddings` carries the details. Flashes still work, from keyword search instead of vector search, and the status returns to `ok` by itself after the next embedding call that succeeds.
  - `llm: <what is wrong>`, naming the model ids. `llm` carries the details.
- `error` (HTTP 503) — Neo4j cannot be reached.

An embedding provider that is not set up at all (no `GEMINI_API_KEY` with the Gemini provider) does not make the status `degraded`: look at `embeddings.state` (`unconfigured`, `untested`, `ok` or `degraded`) and `embeddings.available`.

`llm` reports the model calls since the service started:

- `state`: `untested` (no model called yet), `ok`, `failing` or `unreachable`. Only the last two make the status `degraded`.
- `failing`: the model ids the provider rejects (HTTP 400, 401, 402, 403 or 404: an unknown model id, a refused parameter, a bad key). A model stays here until a call to it works. Calls to it return nothing and no other model is tried, so the fix is in the configuration: the key, or `UNDERTOW_QUERY_MODEL`, `UNDERTOW_INGEST_MODEL`, `UNDERTOW_SUMMARIZE_MODEL`. The service log says `MODEL CALL REJECTED`, and the `degraded` entry says to check the model id and the key.
- HTTP 413 (request too large) and 422 (content the provider cannot process) reject that one request, not the model: the call returns nothing, the log says `MODEL REQUEST REJECTED`, and the model's state is left as it was. A model whose only calls so far got a 413 or 422 is listed under `models` with `state: null`, while the overall `state` reads `ok`.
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

These notes are for a clone last updated before the commits of 8 December 2026 (`git log -1 --format=%cs` in the clone shows the date of the code you run). No data migration is needed: new neuron properties are additive, and the service creates the one new constraint (for its per-day pursuit counters) at startup. Back up the graph first anyway ([backupAndRestoreDataGuide.md](backupAndRestoreDataGuide.md)). Then go through these in order, and finish with point 9.

Run every command in these notes from the root of the clone, in Git Bash on Windows or a shell on Linux and macOS. Not in Windows PowerShell 5.1: there `>` writes UTF-16, and the service cannot read a JSON file written that way. The commands name `origin/master`; if your clone follows another branch, use its name.

### 1. The daemon config file is now local

Until 8 December 2026 `service/daemon-config.json` was a tracked file, and the service rewrote it whenever settings were changed over HTTP. It is now two files: `service/daemon-config.default.json` (tracked, the shipped defaults, never written by the service) and `service/daemon-config.json` (yours, not tracked, optional, only the keys that differ). The update renames the old tracked file to the defaults file. "Daemon settings" in `README.md` describes the layout.

**Pull.** Put your old file aside, give git back the version it expects, and pull with a merge:

```bash
cp -n service/daemon-config.json ../daemon-config.before-upgrade.json
git checkout -- service/daemon-config.json
git pull --no-rebase
```

`-n` copies only if `../daemon-config.before-upgrade.json` does not exist yet: the second command throws your edits away, so if you have to run these commands again, a plain `cp` would overwrite your saved values with git's copy. `--no-rebase` makes the pull a merge whatever your git settings say, so these three commands also work when you committed edits to the file.

**Check.** Whatever happened, run:

```bash
git status
git diff origin/master -- service/daemon-config.default.json
git merge-base --is-ancestor origin/master HEAD && echo up to date
```

All is well when no merge or rebase is in progress, the `git diff` prints nothing, and the last command prints `up to date` (if it prints nothing, the pull did not happen). Otherwise find your case:

- **`git pull` stopped with "Your local changes to the following files would be overwritten" or "untracked working tree files would be overwritten", naming files other than `service/daemon-config.json`.** If `service/daemon-config.json` is also among the named files, take the next case first and come back here only if the pull stops again. Nothing was pulled; your config edits are already saved in `../daemon-config.before-upgrade.json`. Commit those other files, or put them aside with `git stash` (`git stash pop` after the upgrade; move an untracked file out of the way instead), then run only `git pull --no-rebase`.
- **`git pull` stopped with "Your local changes to the following files would be overwritten" (naming the config file), "cannot pull with rebase: You have unstaged changes", "Need to specify how to reconcile divergent branches", or "Not possible to fast-forward" (`pull.ff=only`).** Nothing was changed. Run the three commands under **Pull**; for "Not possible to fast-forward", run `git pull --no-rebase --no-ff` instead of the third.
- **The pull went through but the `git diff` prints something, or the pull stopped on a conflict in `service/daemon-config.default.json`.** Git followed the rename and carried your edits (from a commit of yours, or re-applied by an autostash) into the defaults file; with a clean merge, `git status` does not show it. If you have no saved copy from before the pull, save what git made: `cp service/daemon-config.default.json ../daemon-config.as-merged.json` (your values are in it, between conflict markers if there was a conflict). Then put the shipped file back and finish:

  ```bash
  git checkout origin/master -- service/daemon-config.default.json
  git commit -m "Restore the shipped daemon defaults"
  ```

  If a rebase is in progress (a plain `git pull` with `pull.rebase=true`), run `git rebase --continue` instead of `git commit` (it may open your editor for the commit message: save and close it); if it answers "No changes", your commit held only the config edits: run `git rebase --skip`. If `git commit` says there is nothing to commit, the edits were never committed and the file is already restored.
- **Git said the autostash could not be applied ("Your changes are safe in the stash").** Write your old file out of the stash, put the shipped file back, and drop the stash entry once you have checked the saved copy:

  ```bash
  git show "stash@{0}:service/daemon-config.json" > ../daemon-config.before-upgrade.json
  git checkout origin/master -- service/daemon-config.default.json
  git stash drop
  ```

Run the check again until it is clean.

**Write your local file.** After the pull there is no `service/daemon-config.json`, and the service runs on the shipped defaults. Compare your saved copy with `service/daemon-config.default.json` and write a new `service/daemon-config.json` holding only the keys you changed, under `"daemons"`. Look at `keeper.cwdRules` too, which you may never have changed but relied on (point 5).

Do not copy the old file back whole. Today that would change little: none of its values undoes a newer default (`spider.pruneEnabled` is ignored, point 2; `wonder.model` is no longer read). But each key in the local file overrides the defaults file after every later update too: a full copy pins every daemon's `enabled` switch, every number and the whole `keeper` block to today's values, and hides each default a later update changes.

The service logs `DAEMON DEFAULTS NOT LOADED` or `DAEMON DEFAULTS DAMAGED` at every start for as long as the defaults file is missing or unusable.

### 2. Pruning is off, under a new key, and archives instead of deleting

- The switch is now `spider.pruneUnusedNeurons`, and it ships `false`. The old key `spider.pruneEnabled` is ignored whatever its value. When it is `true` (as it shipped), Spider logs one warning asking you to remove it, at its first run after each start, not when the service starts. A config kept from an old install, where that key was `true`, therefore prunes nothing.
- A pruned neuron is no longer deleted. It is renamed, marked superseded and keeps its content and edges, and can be listed and restored ("Pruning" in `README.md`, which also lists the criteria).
- **Do not switch pruning on for a graph that ran older code without reading this.** Pruning reads two counters on each neuron, `times_surfaced` and `times_dismissed`. Code from before 21 November 2026 did not count showings at all (`times_surfaced` stayed 0), but it already applied each verdict on a flash to every neuron retrieved for that flash, whether or not anything about the neuron reached the session, so `times_dismissed` grew for neurons that were never shown. Code from then until 8 December 2026 also counted retrieved candidates as shown that were not (in `haiku` mode, every candidate). On such a graph the counters say "dismissed", and from late November "shown often", about neurons that were never shown. A graph that only ran the older code cannot be pruned yet (no showings), but once the new code has counted a few real showings, the old dismissals make neurons eligible. To start the counters again from zero (optional; only needed if you intend to enable pruning):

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

Four built-in lists were removed; re-enter what you relied on:

- `keeper.cwdRules` in `service/daemon-config.json`: until 8 December 2026 both the shipped config and Keeper's own code held one rule, a folder-name pattern with tier `drone`, so sessions whose working directory contained that name were drone sessions. Both now ship `[]`. If you relied on that rule, copy it from your saved file into the `keeper` block of the local file (a list is replaced whole, so write every rule you want).
- `gobble.skipCommandPatterns` in `service/daemon-config.json`: commands Gobble should never ingest. The names of two text-to-speech scripts used to be built in.
- `prowler.privateTerms` in `service/daemon-config.json`: words Prowler must not research on the web. Its earlier name, `prowler.swarmLexicon`, is still read, and entries under both names apply; use the new name in a new file.
- `UNDERTOW_INGEST_EXCLUDE` in `service/.env`: projects `node ingest-history.js` must skip.

### 6. Health answers that are new

- `/health` can answer `degraded`: for failing embeddings, or for a model that is failing or unreachable (`llm.state`; `untested` until the first model call). A monitor that expects exactly `ok` needs to know. `GET /undertow/health` raises `LLM_DEGRADED` (and `EMBEDDINGS_DEGRADED`) for the same conditions, which makes its `status` `NEEDS_ATTENTION`. Details in Step 8.
- `GET /undertow/health` (and the `undertow_health_check` tool) judges the pursuit/dismissal ratio over the last 30 days, and only once at least 20 flashes were judged in that window. Until then, and again whenever a window is that thin, `status` is `UNKNOWN` unless an alert makes it `NEEDS_ATTENTION`. This is expected and not a fault.

### 7. Neo4j address

The service connects to `bolt://127.0.0.1:7687` by default (it was `bolt://localhost:7687`). If your Neo4j listens somewhere else, set `NEO4J_URI` in `service/.env`.

Step 3 and `start.sh` now create the container with its ports published on `127.0.0.1` only. A container created earlier (`-p 7474:7474 -p 7687:7687`) keeps publishing them on every interface: it still works, but the database stays reachable from other machines, and `start.sh` warns about it at every start. To recreate it:

1. Back up the graph ([backupAndRestoreDataGuide.md](backupAndRestoreDataGuide.md)).
2. Check that the data lives in the `neo4j_data` volume: `docker container inspect neo4j --format '{{range .Mounts}}{{.Name}} {{.Destination}} {{end}}'` must include `neo4j_data /data`. Another entry ending in `/logs` (an unnamed volume the image declares), in either order, is normal. If `neo4j_data /data` is not there, stop here: a new container would not see your data.
3. `docker stop neo4j && docker rm neo4j`
4. `bash start.sh`. It creates the container again on the same `neo4j_data` volume, from the `neo4j:community` image already on the machine (Docker downloads one only if there is none). On its first start the new container also downloads the APOC and Graph Data Science plugins (`NEO4J_PLUGINS`), so the machine needs network access then.

### 8. Push guard (contributors)

If you installed the push guard in this clone, run `sh scripts/install-hooks.sh` again after pulling: the hook is a copy of `scripts/pre-push-guard.sh` and does not update itself.

### 9. Restart and check

Restart the service once the local file is written: stop it and run `bash start.sh` again (the script stops a service it finds on port 3030 first). Keeper's settings, `reservedNamespaces` and `vaultwatch` are read only at startup.

Nothing else needs installing. The Claude Code hooks of Step 5 have not changed since September 2026. The service's dependencies last changed on 10 November 2026: `npm install` in `service/` is needed only for a clone older than that.

Then check:

- **Startup log** (the console, and `service/logs/undertow-<UTC date>.log`): no `DAEMON DEFAULTS NOT LOADED` or `DAEMON DEFAULTS DAMAGED` line, and no warning that the local daemon settings are not valid JSON. The `Undertow online` line lists the daemons that are switched on. (The `spider.pruneEnabled` warning, if any, comes later, at Spider's first run.)
- **`curl -s http://127.0.0.1:3030/undertow/daemon-config`**: the merged settings. `daemons.spider.pruneUnusedNeurons` is `false` unless you chose otherwise, and the keys of your local file show your values, `daemons.keeper.cwdRules` among them.
- **`curl -s http://127.0.0.1:3030/undertow/keeper`**: `agentRoster` is `"off"` unless you configured a roster, and `config.cwdRules` is the list you expect.
- **`curl -s http://127.0.0.1:3030/health`**: `status` is `ok`; `embeddings.state` is `ok` within seconds of the start (`unconfigured` if you run without an embedding provider). `llm.state` reads `untested` until a model has been called, so look again after one full turn in a Claude Code session: it should read `ok`, with `llm.failing` empty.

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
