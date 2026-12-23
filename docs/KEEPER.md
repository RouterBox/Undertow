# The Keeper — Session Attachment & Memory Formation Gating

**Status.** Built: the session ledger (`service/daemons/keeper.js`, persisted to
`service/keeper-ledger.json`), tiers and cwd rules, earned promotion (by turns
and by sustained tool use), habituation, the quarantine namespace for observer
writes, and the agent-session rules (held insights, deliberate ingest, the `off`
guard). `GET /undertow/keeper` shows the ledger and its counters;
`POST /undertow/keeper {session_id, tier}` overrides a session's tier by hand.
Not built: retro-attach on promotion (Wonder catches up on the next Stop
instead), any automatic graduation, expiry or sweep of quarantined neurons, a
tier panel on `/undertow/stats`, and a hook-side short-circuit. "Economics of
the fast path", "Implementation sketch" and "Relationship to the wider roadmap"
at the end are the original design notes, kept for the reasoning; where they
differ from this paragraph, this paragraph describes the code.

## The problem

Undertow was built in the frame of one human talking to one Claude. Its hooks are
global in `~/.claude/settings.json`, so every Claude Code session on the machine
gets the full subconscious: Impulse's vector search + Haiku flash on every prompt,
Gobble on every tool call, Wonder and Dreamer on every stop.

On a machine that also runs automation, most sessions are not conversations.
As an example of the shape: on one machine, counted over its session
transcripts, close to nine sessions in ten had at most two prose turns
(headless `claude -p` runs: a job scheduler, worker agents in temporary
checkouts, a chat gateway), and about one in a hundred was a conversation of
five turns or more. Your numbers will differ; the imbalance is the point.

Globally hooked, the subconscious then spends most of its energy on robots. The
cost is not just tokens:

1. **Graph poisoning** — Gobble/Dreamer would ingest neurons from templated
   automation chatter. The involuntary *write* path is more dangerous than the
   involuntary read path: bad flashes waste a prompt, bad neurons persist.
2. **Wasted injection** — flashes into headless prompts have no human reader, and
   injected context perturbs agents that are supposed to be deterministic.
3. **Domain-score pollution** — dozens of temporary checkout directories
   masquerade as projects.
4. **Latency tax** on every automated pipeline tick.

## The frame

**The Keeper** is the lighthouse keeper of the subconscious. A keeper does not
merely block: they hold a solitary watch over dark water, guide the real vessels
safely in, and warn the rest off the rocks. (The theoretical ancestor is Freud's
*censor* — the agency deciding what may reach consciousness — but the persona is
the lightkeeper, which is the watch Undertow actually needs.) That is precisely
the missing organ: Undertow has eight daemons that generate, surface, and groom
memory, and none that decides *whose experience deserves memory at all*.

The governing principle: **the subconscious attends to persons, not processes.**
A body does not attach consciousness to every reflex. Attachment must be earned
or declared — never assumed.

That imbalance points at the key signal: **sustained conversational
turn-taking is the cheap, reliable tell that a human is present.**

## Design: three independent mechanisms

Defense in depth. Each mechanism works even when the others misfire.

### 1. Session tiers (identity)

Every session gets a tier in a lightweight **session ledger** kept by the service
(in-memory map + JSON persistence, like toggle state):

| Tier | Who | Involuntary in (flashes) | Involuntary out (ingestion) | Voluntary (MCP tools) |
|---|---|---|---|---|
| `conscious` | Human conversation | ✅ full | ✅ full | ✅ |
| `observer` | Automation whose *outcome* should be remembered (nightly research cron) | ❌ | ✅ quarantined summarize-on-stop only | ✅ |
| `drone` | Ordinary automation (scheduler ticks, worker agents, fan-out subagents) | ❌ | ❌ | ✅ read; a deliberate `undertow_ingest` writes live (see "Deliberate and involuntary writes") |
| `off` | Explicitly excluded | ❌ | ❌ | ❌ |

**`off` excludes a folder entirely, hooks and MCP tools alike.** A cwd rule with
tier `off` (`cwdRules: [{ "pattern": "some-folder", "tier": "off" }]`) is how a
deployment keeps a whole folder out of Undertow: a second person's workspace, a
client project. The five hook routes return nothing for such a session, and one
guard ahead of every other route (`offGuard` in `keeper.js`) answers 403
when a request names an off folder (`cwd` or `caller_cwd`, in the body or the
query string) or an off session (`session_id`): query, neighbors, stats,
patterns, health, logs, the held list, chase, feedback, correct, ingest. A tool
call to one of the hook routes is refused the same way. Every MCP tool call carries `via: "mcp"` and, when the client
declares it, the folder its session runs in. The built-in `/mcp` endpoint runs
inside the service and cannot see that folder itself, so the client sends it in
the `X-Undertow-Cwd` request header; a stdio MCP server started in the session's
folder sends its own working directory as `caller_cwd` on every call: a field
that only marks the request as a tool call (for this guard, and for a
deliberate ingest, see "Deliberate and involuntary writes"), so a session in
an ordinary folder sees no other difference (`cwd` itself feeds project
scoring and the query cache). Refusals
are logged at most once a minute per route, without the folder's path.

**Limits.** The `cwd` and the `session_id` are whatever the caller says they
are. The guard stops a session in an excluded folder from reading memory
through the tools it is given. It does not stop a process that calls the HTTP
API directly and leaves both out.

On the built-in `/mcp` endpoint a tool call is refused only when the service
can tell where it comes from, which takes one of three things: the
`X-Undertow-Cwd` header on the MCP entry, a `cwd` argument given to the tool
(`undertow_query` has one), or a `session_id` argument that is the session's
real id (the hooks registered that id at tier `off`). `undertow_stats`,
`undertow_patterns`, `undertow_logs`, `undertow_health_check` and
`undertow_correct` take no session id, `undertow_neighbors` passes one on only
with `held: true`, and the other tools accept any string as one. So a session in an off folder that reaches `/mcp` through an entry without
the header can still read memory. The header is fixed per MCP entry, which
suits a project-scoped entry, not one user-scoped entry shared by every folder.

`POST /undertow/keeper` is the manual override and is exempt from the session
check, because it must be able to lift an `off`: the session id in its body
names the session it changes, not the caller. A session at tier `off` can
therefore set its own tier back with that route. (A request that names an off
*folder* in `cwd` is still refused there.)

The real separation for a different person is not to give their sessions the
MCP server at all, or to run a separate Undertow instance for them.
`UNDERTOW_API_TOKEN`, kept from them, closes `/mcp` and every mutating route;
the read-only GET routes stay open to anything that can reach the port.

**Tier assignment, in priority order:**

1. **Explicit contract** — `undertow_tier` in the hook payload, declared as
   `UNDERTOW_TIER=conscious|observer|drone|off` in the *client's* environment.
   Env vars inherit to child processes, so one line in each program that
   starts automated sessions (a scheduler's worker spawns, a gateway's `claude`
   subprocesses, cron definitions) declares its entire process tree. A
   deployment usually owns most of its automation, so the explicit contract
   alone covers nearly everything. The principle: automation declares itself.
   The service itself reads only the `undertow_tier` field of the request
   body; `UNDERTOW_TIER` is the suggested name for the variable a client reads
   to fill that field in.

   **Scope caveat:** the tier travels in the request body, and the service is a
   separate process — a client-side env var only reaches it if the client puts
   it in the payload. A client that builds its own request body can; **stock
   Claude Code HTTP hooks cannot**, so for hook-only users this mechanism is
   unreachable. For them the
   service reads `UNDERTOW_DEFAULT_TIER` from *its own* environment as the tier
   for sessions that declare nothing (applied at ledger-entry creation only —
   it never overrides an earned or declared tier).
2. **Behavioral promotion** (mechanism 2) for undeclared sessions.
3. **Default: `candidate`** — a probationary state, not a tier. Candidates get
   *nothing* involuntary while the Keeper watches.

### 2. Earned attachment (behavior)

Undeclared sessions start as candidates and **earn** `conscious`:

- SessionStart registers the session in the ledger. No LLM work, no injection.
- Each UserPromptSubmit increments a prose-turn counter — a fast path that
  touches the ledger and returns empty *before* any pipeline work.
- **Promotion rule:** on the Nth prose prompt (default N=3) with human-plausible
  cadence (inter-prompt gaps ≥ a few seconds — scheduler one-shots never get
  there, paste-storms don't look human), the session is promoted to `conscious`.
- **Agentic promotion (second path):** deep agentic work is one substantial
  prompt followed by hours of tool use — it never accumulates prose turns, so
  prompt count alone silently starves real humans (a session can be gated for
  days without one promotion). A candidate with ≥1 real
  prompt, sustained tool volume (default 150 PostToolUse events), and a
  long-lived session (default ≥1 h) is promoted too. One-shots and heartbeat
  ticks are short-lived and never reach both thresholds; tool events also
  refresh the ledger TTL so multi-day sessions don't lose their progress.
- **Starvation diagnostic:** a candidate gated 50 times with zero promotions
  logs one loud hint pointing at `promoteAfterTurns`/`agenticToolEvents`/
  `UNDERTOW_DEFAULT_TIER` — silent correctness must not look like silent
  breakage.
- **Retro-attach on promotion:** the first flash-eligible turn triggers Wonder to
  read the transcript-so-far (it already knows how), so memory catches up
  mid-conversation. The human loses flashes for two prompts, then gets a
  better-informed subconscious than they would have had at turn one.
- **Expiry:** ledger entries expire on Stop-without-promotion or after a TTL, so
  the ledger stays tiny despite thousands of drone sessions.

Why earned rather than detected: signals like TTY-ness or print-mode flags in
hook payloads are fragile and platform-dependent. Turn-taking is observable from
the hooks we already have, needs no new inputs, and is exactly the signal the
corpus validated. (If a reliable interactive-mode marker exists in hook input,
use it as an *instant* promotion shortcut — verify at build time, don't depend
on it.)

### 3. Memory formation requires provenance (the graph defends itself)

Independent of tiering, the write path gets a constitutional rule: **only
`conscious` sessions form live memories directly.**

- Every neuron records `origin_session`, `origin_tier` (feeds the planned
  Source/`DERIVED_FROM` provenance model). *Built so far:* the insights Dreamer
  writes (new insights) record `origin_session` and
  `origin_kind`: `agent`, `human`, `unknown` (a turn held because a roster did
  not answer) or `roster-unanswered` (written live while a roster did not
  answer; see "When a roster does not answer"). Gobble's neurons and
  superseding updates do not record it, and `origin_tier` is not recorded.
- Involuntary writes from `observer` sessions land in **quarantine** — a
  namespace that is excluded from flash recall (`drone` sessions write nothing
  involuntarily). The design intent is that quarantined neurons that later
  prove useful graduate to the live graph and the rest decay and are swept.
  *Built so far:* a human session can release a held neuron by using it (see
  "Release" below); there is no Janitor review and no sweep.
- Consequence: a misclassified session **cannot poison recall**. Worst case it
  stages junk that dies quietly. This bounds the blast radius of every detection
  failure.

### 4. Habituation (turn-level gating inside conscious sessions)

Session tiers catch automated *sessions*, but a conscious session that runs a
polling loop (waiting on a background task, periodic status checks, timer
wakeups) still emits machine-like *turns* — each one burning a Haiku call and
inflating surface counts on the same few neurons.

The fix is the neurological one: **habituation** — the subconscious stops
reacting to a repeated stimulus. The Keeper fingerprints each prompt
(lowercased, id/number tokens normalized away, hashed) and keeps a small
per-session cache. A prompt near-identical to one seen within
`habituationHours` (default 6) is fast-pathed: no embedding, no Haiku, no
promotion credit — but the session stays alive in the ledger. The first
occurrence of any prompt shape flashes normally; only the repeats go silent.
For example, "task 4821 completed" flashes, and "task 4822 completed" two
seconds later is habituated at zero cost.

**A habituated turn is a heartbeat, so no daemon takes a turn there.** The Keeper
also remembers *why* a session's latest prompt was habituated (`repeat` for a
near-identical fingerprint, `plumbing` for harness notifications) until the next
real prompt clears it. At Stop, a `repeat` turn skips every daemon (Wonder, Dreamer,
Spider, Janitor, Prowler); at PostToolUse it skips Gobble. A `plumbing` turn skips
only Wonder's pre-warm, because task notifications often carry real work that
Dreamer should still process. The flag is per session id and in memory only, so
parallel turns in one session share it (last prompt wins).

### 5. Agent sessions: held insights

Long-running agents reach `conscious` by tool volume, and what Dreamer then
writes from their turns is mostly not worth keeping. As an example: of the
insights written on one install in one day, every one came from an agent
session, about half were status or chatter, about a fifth were false within a
day, and almost none was ever flashed. Tiers decide whether a session is
attended to at all; this
mechanism decides what a *conscious* session may write when the one on the
other end is an agent.

**Who is an agent session** (`keeper.sessionKind`, first match wins). It is a
fact someone states, never inferred from how the session behaves: three varied
prompts a few seconds apart look like a conversation whoever sends them.

1. **A roster lists the session id.** It beats a declaration of `human`. A roster is a URL that returns, as
   JSON, the agent sessions that are running now. Whatever program starts
   your agent sessions (an orchestrator, a job runner, a CI system) can
   publish one; Undertow only reads it, with a plain `GET` and no headers of
   its own. The answer is HTTP 200 with

   ```json
   { "sessions": [ { "session_id": "<id as the hooks send it>", "name": "<label>", "kind": "<kind>" } ] }
   ```

   or the same list as a bare array. `session_id` is required; `name`
   (shown in logs and in `GET /undertow/keeper`) and `kind` are optional.
   Every entry is an agent session. `agentRosterKinds` is for a roster that
   also lists sessions which are not agents: its default `[]` means kind is
   not looked at, and when it is not empty an entry that has a `kind` counts
   only if that kind is listed (an entry with no `kind` always counts). Also
   accepted, for endpoints written to an earlier shape: the list under
   `contexts`, and `sessionId` for the id. Anything else (no answer in 1.5
   seconds, a status other than 200-299, a body that is not this JSON) means
   the roster did not answer. The contract is at the top of
   `service/agent-roster.js`. The Keeper asks at Stop, after the hook response has
   been sent, and before deciding a release; each roster gets 1.5 seconds and
   the combined answer is cached for 60 (5 when a roster did not answer). A
   hit is remembered in the ledger (`keeper.markAgent` sets `agentFlag`), so a
   later roster outage does not un-flag the session. A roster that does not
   answer keeps counting with the last list it gave, so a session it listed a
   minute ago is still an agent while the program behind the roster restarts.
2. **Declared:** `POST /undertow/keeper {"session_id": "...", "kind": "agent"}`
   (or `"human"`; `null` clears it). Declaring `human` is refused (HTTP 409,
   with the reason) when a roster lists the session, when a roster does not
   answer, or when `agentRosters` is set but holds no usable URL. It does beat
   the directory list below, so a person can work in a folder their agents
   use: whatever starts the person's session declares it. The cost: any local
   program that can reach the service can declare a session that is on no
   roster human, and from then on that session writes live and may release held
   neurons. List agents on a roster where that matters. A declaration lives in
   the session's ledger entry, so it survives a restart and goes when the entry
   expires (48 hours idle by default, four times that for a conscious session).
3. **Its cwd contains an entry of `agentCwdPatterns`** (case-insensitive
   substrings). This is for an agent that is on no roster. Paths and patterns
   are compared in lower case with `/` for either separator and no trailing
   separator, so `agent-runs/bot1`, `agent-runs\bot1` and `agent-runs/bot1/`
   match the same folders. A match is remembered on the session's ledger
   entry: once any event of a session came from a listed folder, the session
   stays an agent session whatever folder its other events name, for as long
   as that pattern is configured and the session is not declared human.

**When a roster does not answer** and the session is on its last good list
neither, nobody can say who the session is. `agentRosterUnreachable` decides
what it is taken for. The same applies when `agentRosters` is set but holds no
usable URL.

- **`"live"` (the default): a person's.** Its insights, updates and tool-event
  ingests are written as usual, so a roster outage never costs a person their
  memory. The price: an agent session first seen during the outage writes live
  until the roster answers again. Nothing confirmed that such a turn was a
  person's, so the new insights it writes carry
  `origin_kind: 'roster-unanswered'` instead of `'human'`, and can be found
  later:

  ```cypher
  MATCH (n:Neuron) WHERE n.origin_kind = 'roster-unanswered'
  RETURN n.name, n.origin_session, n.created_at ORDER BY n.created_at DESC;
  ```

  Tool-event ingests and updates that supersede an existing neuron record no
  `origin_kind`, so they are not marked. `GET /undertow/keeper` counts these
  answers (`rosterUnreachable`) and lists the sessions concerned
  (`rosterUnansweredSessions`, below); the log has one warning a minute at
  most.
- **`"hold"`: unknown.** The turn is **held as unknown**: summarized by the
  ordinary prompt, and **everything it offers is written to the held tier,
  whatever its kind**, with `origin_kind: 'unknown'` and no `durable_kind`. Its
  tool-event ingests are dropped. The durable-kinds rule and the agent prompt
  below apply only to a session known to be an agent. A held insight can be
  released; one written live cannot be taken back.

Whichever is set, releasing a held neuron and declaring a session human wait
for the roster: both are refused while it does not answer.

Under `"hold"`, **nothing such a turn offers is dropped, and nothing of it goes
live:**

- An **update to an existing neuron** is held as a carrier neuron named
  `Update: <target> (<uid8>)`, with `held_update_of` naming the neuron it
  would update. The live neuron is not touched. Releasing the carrier applies
  it as the usual supersession of the live target and removes the carrier; if
  the target no longer exists, the carrier is released as an ordinary neuron.
  `GET /undertow/held` marks these with `update_of`. A carrier is made only
  for a neuron that was shown to the session in that turn, the same rule as
  for an update applied at once. An update that names any other neuron is
  held as a new insight under the name it gave, so releasing it can never
  replace a live neuron the turn was not shown. When a neuron already has
  that name (usually the one the update meant), it is held under the name
  plus a short suffix, `<name> (held <uid8>)`, instead of being dropped: the
  person who reviews it decides what it corrects. Such an insight is not
  checked as an echo of the neurons injected into the session.
- The **connections** an insight offered are kept as data on the held neuron
  (`held_connections`). On release the edges are made to the targets that
  exist in the live graph, and the release answer says how many
  (`connections_created`). Spider links the neuron as well on its next run.

The session is not flagged, so its next turn asks again, and a session declared
`human` is not affected. With no roster configured at all, nothing is unknown:
declaration and the directory list decide.

Everything else is a human session and behaves exactly as before. A person's
own session is on no roster, so they can work in any directory without being
treated as an agent, unless that directory is listed.

**Config** (`daemons.keeper` in the install's own `service/daemon-config.json`;
the Keeper reads its settings once, at service start, so a change needs a
restart, also one made through `POST /undertow/daemon-config/keeper`). The
values below are the defaults, except the roster URL, which is an example:

```json
{
  "daemons": {
    "keeper": {
      "agentRosters": ["http://127.0.0.1:8080/sessions"],
      "agentRosterKinds": [],
      "agentRosterUnreachable": "live",
      "agentCwdPatterns": [],
      "agentInsights": false,
      "agentIngest": false
    }
  }
}
```

A list-valued setting that is not a list is ignored with a warning.
`agentRosters` is checked more strictly: entries that are not http(s) URLs are
dropped with a warning, and a value that was set but holds no usable URL is
not read as "no roster". It is reported at startup and as `agentRoster:
"invalid"` in `GET /undertow/keeper`, and until it is fixed no held neuron is
released and no session can be declared human.

The lists ship empty: **a deployment that runs agents must configure a roster,
list a directory, or declare the sessions, or every session is treated as
human and writes to the live graph.** `agentInsights` is the off switch for this whole mechanism: `false`
(the default) sends what an agent session writes through the held tier
described below; `true` summarizes an agent session like a person's, as
before this mechanism existed.

**Known gap.** A session that the program behind a roster has not listed yet
is not on the roster for its first moments; a turn that ends in that window, while
the roster answers, is summarized as a person's would be.

A call from the `undertow_query` MCP tool is a deliberate request, not a
person prompting: the Keeper does not count it as a prompt (no turn-taking
credit, no habituation, no ledger entry), and it is answered whatever the
session's tier, unless that tier is `off`.

**Seeing it.** The service logs one line when a roster flags a session, and
one the first time a session is classed agent, saying by which rule.
`GET /undertow/keeper` lists flagged sessions under `agentSessions`, recent
sessions with their `kind` and `why`, the roster state `agentRoster` (`off`:
none configured; `configured`; `invalid`: the setting holds no usable URL),
`rosterUnreachable` (how often a roster gave no answer for a session it never
listed), `rosterUnansweredSessions` (the sessions taken for a person's under
`"live"` because no roster answered: full session id, first and last time,
count; the newest 100, since the last restart), and a `held` block of counters since
the last restart: agent turns summarized, turns where the model offered no
insight, insights offered, dropped for no durable kind, skipped because the
name was taken, written to the held tier, turns held as unknown with the
insights and the updates held on those turns, released, and releases refused.

**What does not change for an agent session:** its tier, its flashes, pursuit
detection and train of thought.

**Gobble writes nothing from an agent session.** A tool event carries whatever
the agent read: a file, a web page, a message, a notification. Turned into a
neuron, that text can later be flashed into any other session. So a
PostToolUse ingest from an agent session is dropped before Gobble sees it, at
the conscious tier and at the observer tier alike. One from a session a
configured roster could not answer for is written as usual under
`agentRosterUnreachable: "live"` and dropped under `"hold"`. With no roster
configured and no cwd match, Gobble behaves as before. `agentIngest: true`
turns this off. The explicit ingest endpoints (`/undertow/external-ingest`,
`/undertow/ingest-url`, `/undertow/ingest-file`) are deliberate calls and are
not gated, and neither is a deliberate call of the `undertow_ingest` tool (next
section). `GET /undertow/keeper` counts `agentIngestsDropped` and
`unknownIngestsDropped`; the log has one line for the first ingest dropped
from each session.

**Deliberate and involuntary writes.** `POST /undertow/ingest` receives two
kinds of write, and only one of them is gated.

- **Involuntary:** the PostToolUse hook fires on every tool call, whether or
  not anyone meant to remember anything. Everything above applies to it
  unchanged: the tier gate, the habituated-turn skip, and no writes from an
  agent session (nor, under `"hold"`, from one a roster could not answer
  for). An idle agent's ticks create nothing.
- **Deliberate:** an agent calls the `undertow_ingest` MCP tool because it
  decided something is worth remembering. That is accepted from **any**
  session, an agent's, a candidate's or one the Keeper has never seen, and
  written to the live graph (or to the namespace the client declares; it is
  never forced into `quarantine`).

An ingest is deliberate when it is a tool call, by the same test the `off`
guard uses (`toolCall` in `keeper.js`): the request carries `via: "mcp"` (the
built-in `/mcp` endpoint marks every call) or a non-empty `caller_cwd` (the
folder a standalone MCP server reports). Nothing else makes it deliberate: not
the tool name, and not a missing `hook_event_name`. A hook payload carries
neither field. The decision is `ingestIntent` in `keeper.js`; the route is
`service/ingest-route.js`.

A deliberate ingest:

- **must name its session.** Without a `session_id`, or with the literal
  `default`, it is refused and written nowhere; the answer is
  `{"status": "refused", "reason": "..."}` and one log line says why. Otherwise
  the answer is `{"status": "accepted"}`, which means taken for evaluation,
  not written: a hook call still gets `{}`.
- **goes through the same Gobble** as a hook ingest: the noise filters, the
  deployment's skip patterns, the model's judgement (which may skip thin
  input) and the neuron quality standard all still apply.
- **is not counted as activity.** It adds no tool-volume credit toward
  promotion, notes no hook, and creates no ledger entry, so it cannot change
  how the session's hook traffic is classified.
- **is tagged with a project** like any other neuron: the project the session
  is already known to work in, otherwise the folder the caller reported
  (`caller_cwd`, or `cwd`), otherwise `general`.
- **is still refused from an excluded folder.** Tier `off` (a session or a
  folder) is refused by `offGuard` before the route runs.
- is logged once when accepted, with the first 8 characters of the session id
  and the tool name, no content.

The limit is the one stated above for every tool call: `via`, `caller_cwd` and
`session_id` are whatever the caller sends over loopback HTTP. The rule
separates a write an agent chose to make from one a hook made for it; it is not
authentication. The built-in `/mcp` endpoint additionally offers
`undertow_ingest` only when the service runs with
`UNDERTOW_MCP_ALLOW_MUTATIONS` on.

**What changes, at Stop (Dreamer):**

- **The rule.** An insight is written only if it is one of three kinds and will
  still be true and useful a month from now: a `lesson` (a root cause or a way
  something fails, and how to recognise or avoid it), a `procedure` (how to do
  something that will need doing again), or a `decision` (a design or policy
  choice with its reason). Never written: the state of work (pull requests,
  branches, commits, merges, deploys, restarts, queues, to-do lists), a review
  verdict on one commit, forecasts and plans, anything only true "now". Also
  never written: private content the agent read, meaning anything that quotes
  or restates a message, text/SMS, e-mail, calendar item, voicemail or
  notification, or personal details of a third person taken from one (names
  with contact details, addresses, account, case or incident numbers). That
  exclusion is stated in the prompt only; no code detects such content. The
  prompt states this, and the code drops any insight that does not declare one
  of the three kinds. The kind is stored as `durable_kind`.
- **Held, not live.** The insight is written into the `quarantine` namespace,
  which no recall path reads, so it is never flashed. It has no edges: edges do
  not cross a namespace boundary. It has no embedding either until it is
  released, so it cannot take a vector-search slot from a live neuron (the same
  now holds for observer ingest into quarantine). Its name is not printed in
  the service log.
- **No rewrites.** An agent session does not update (supersede) existing
  neurons; that would put its text into the live graph past the hold.
- **No actor names.** The prompt tells the model not to say who did, said or
  decided something. Who wrote it is recorded by the system instead:
  `origin_session` (the session id) and `origin_kind: 'agent'` (or
  `'unknown'` for a turn held because a roster did not answer, under
  `"hold"`). A person's
  words relayed inside an agent session are therefore marked as coming from an
  agent session, and are held like the rest.

**Finding what is held.** `GET /undertow/held` (MCP: `undertow_held`) lists
held neurons newest first: name, uid, kind, flash summary, the session that
wrote it, when, and `name_taken` when a live neuron now has the same name.
Read one in full with `GET /undertow/neuron?name=...&namespace=quarantine`
(MCP: `undertow_neighbors` with `held: true`). Listing and reading are open
to any caller, and every such read is logged (endpoint `held`): how many rows
or which uid prefix, and the caller's `session_id` when the request gives one.
The log line carries no names. `/undertow/stats`, `/undertow/health` and the boot-time
embedding check count the live graph only; stats reports `held` separately.
`POST /undertow/correct` acts on the live graph unless given a `namespace`.

**Reserved namespaces.** A deployment can keep namespaces for its own use that
no client may name: list them in `reservedNamespaces` at the top level of
`service/daemon-config.json` (default `[]`; read at service start), for example
`["vault-keep"]`. A request that names one, in its body or its query string, is
refused before any route runs: HTTP 403 with a reason, or an empty result on
the hook routes (`query`, `session-start`, `ingest`, `summarize`, `rehydrate`),
where an error body would be ignored. It is never redirected to the live graph,
and each refusal is logged as a warning. `quarantine` is not reserved: the held
tier stays readable as described above. The guard covers what clients send; it
does not hide a reserved namespace from maintenance code or from someone
querying the database directly.

**Release.** A held neuron joins the live graph when a **human session** uses
it: `POST /undertow/chase {neuron, session_id}`, or `POST /undertow/feedback`
with verdict `used` or `useful` and a `session_id`. All of these must hold:

- the session id has a ledger entry that **real hook traffic** made: the
  Keeper has seen a hook payload (one carrying `hook_event_name`) for it. An id
  made known by a bare POST does not qualify, and an `undertow_query` MCP call
  creates no entry at all;
- **if a roster is configured: it answers, and does not list the session.**
  The rosters are asked on every release, also for a session declared human:
  an agent a roster lists cannot release even before its first Stop, and while
  a roster does not answer every session is refused (try again), whatever
  `agentRosterUnreachable` says. A roster setting that holds no usable URL
  refuses every release until it is fixed;
- the session is not an agent by declaration or by cwd (the request's `cwd`
  or the one in the ledger: a match on either makes it an agent, unless the
  session was declared human).

**With no roster configured, the first and the last rule are all there is to go
on, and they decide.** On an install that marks agents only by folder or by
declaration, any other session whose hooks reach Undertow counts as a person's
and may release.

**What "hook-driven" is worth.** The first rule keeps a neuron from being
released by accident: by a tool call that carries an invented session id, or
by a script that never ran a session. It is not a security boundary.
A hook payload is an HTTP request like any other, so a caller on the loopback
interface that posts one with `hook_event_name` set makes its id qualify.

A chase or verdict that fails any of this releases nothing: the response says
the neuron is held and why (`status: "held"`), nothing is rewarded and a
`used`/`useful` verdict is not applied. Release sets `namespace` to live,
records `released_at` and `released_by`, embeds the neuron, and marks it
un-spidered so Spider links it on its next run.

A chase lands in one namespace: the live graph by default, or the caller's own
(`namespace` in the request, or the session's). A client in its own namespace
chases its own neurons; holding and release exist only on the live graph.

When an insight from a person's turn, or an ingest, is written under a name a held
neuron has, the held one is renamed at once to `<name> (held <first 8 of uid>)`,
so the new one is not refused. Other writers do not do this yet.

If a live neuron has taken the name since, a chase by name means the live one.
Release the held one by uid (`POST /undertow/chase {uid, session_id}`, the uid
from the listing): it joins the live graph as `<name> (held <first 8 of uid>)`,
and the response gives the new name.

The limit of this: `session_id` is whatever the caller sends over loopback
HTTP, and so is a hook payload. The checks above raise the bar: they stop an
agent releasing its own insight through ordinary tool use or an invented id,
and, when a roster lists it, by declaring itself human. They do not stop a
caller on the loopback interface that declares itself human while no roster
lists it, that deliberately sends a real human session's id, or that forges
hook payloads for an id of its own while the roster does not list it.

**Not built:** nothing surfaces held neurons on its own, so one that nobody
looks up stays held; there is no expiry or sweep of old held neurons yet; two
insights about the same event are not detected as duplicates; and train of
thought links live neurons whoever the session is, so an agent session's
temporal edges still go to the live graph with no origin recorded.

### The voluntary path is how automation participates

The "we want future agents to know why we did what we did" use case is real —
but ambient ingestion of automation chatter is the wrong organ for it. The right
shape:

- Drones may **read** (`undertow_query` MCP tool) — a fan-out agent that wants
  context asks for it. Pull, not push; zero idle cost.
- A workflow that produces something worth remembering submits it
  **deliberately**: the worker that closes a ticket writes its distilled
  "what/why" artifact and calls `undertow_ingest`. Such a deliberate write goes
  to the live graph through Gobble's usual judgement (see "Deliberate and
  involuntary writes"). The memory-worthy output of automation is a *curated
  artifact*, not a transcript.

Only a small part of a raw transcript is worth remembering. Don't
ambient-ingest the rest.

## Economics of the fast path

Cost per excluded event must round to zero:

- Every endpoint checks the ledger **first** — before embeddings, before Haiku,
  before Neo4j. `drone`/`off`/unpromoted-candidate → immediate empty 200.
  (The 60s query cache already proves this pattern in the codebase.)
- Optional second stage: hooks short-circuit locally on `UNDERTOW_TIER=off|drone`
  and never make the HTTP call at all — worth doing for a scheduler's tick
  cadence.
- `/undertow/stats` grows a tier panel: sessions seen by tier, events
  fast-pathed, estimated Haiku calls avoided. The Keeper should be able to show
  what it saved.

## Failure analysis

| Failure | Outcome | Why it's acceptable |
|---|---|---|
| Human session never promotes (types 2 prompts, leaves) | No flashes that session | A 2-prompt session is below the "worth remembering" bar by design |
| Automation fakes conversational cadence | Gets flashes; its writes still quarantined until… it *is* behaving like a conversation | Mechanism 3 bounds the damage; explicit contract prevents it for owned automation |
| Automation forgets to declare its tier | Behavioral gate still holds (one-shots never reach turn 3) | Defense in depth |
| Service down | Hooks already fail open/cheap (curl timeout) | Unchanged from today |

## Implementation sketch

1. Session ledger in the service + `keeper.js` daemon (assignment, promotion,
   expiry, stats). Config in `daemon-config.json` (N, cadence floor, TTL,
   default tier).
2. Fast-path tier check at the top of query/ingest/summarize/session-start.
3. `UNDERTOW_TIER` plumbed through hook scripts; one-line declarations added to
   each program the deployment owns that starts sessions (scheduler spawns,
   gateway spawns, crons).
4. Quarantine namespace + provenance fields on ingest; Janitor learns to sweep
   expired quarantine; promotion path for pursued quarantined neurons.
5. Retro-attach: promotion event triggers Wonder on transcript-so-far.
6. Stats panel.

Order matters: **1–2 stop the bleeding** (robots go dark), 3 makes it explicit,
4–6 make it complete.

## Relationship to the wider roadmap

- Quarantine + origin provenance is the first concrete piece of the
  Source/`DERIVED_FROM` metadata model planned for the knowledge-base
  generalization.
- Tiers are the mechanism that later lets *interesting* automation (an observer
  research cron) participate safely — the relaxed "agent memory" mission without
  giving every robot a subconscious.
