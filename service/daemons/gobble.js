// gobble.js — Gobble daemon (memory ingestion from tool events)
// Extracted from server.js — no behavior changes

import { resolveModel } from '../llm.js';
import { supersedeNeuron } from '../supersede.js';
import { HELD_NAMESPACE, freeHeldName } from '../held.js';

const INGEST_SYSTEM_PROMPT = `You are Undertow's memory writer. You evaluate tool events from a Claude Code session and decide what's worth remembering in a persistent knowledge graph.

You receive: tool_name, tool_input (partial), tool_response (partial).

ALWAYS SKIP (these are noise — return {"action":"skip"} immediately):
- Read/Glob/Grep on any file (these are just lookups, not decisions)
- Bash commands: ls, cd, pwd, which, echo, cat, head, tail, sleep, curl health checks, docker ps, git status, git log, git diff, npm install, pip install
- TTS/speech commands (a text-to-speech script or similar)
- Any tool call that is the agent narrating, navigating, or gathering information
- File edits that are routine (fixing typos, import changes, formatting)
- Test runs and their output
- MCP tool calls that are just reading/listing data

ONLY REMEMBER (must meet ALL criteria):
1. A DECISION was made (choosing X over Y, with reasoning)
2. Or a NEW INSIGHT emerged (connection between topics, pattern recognition, realization)
3. Or a SIGNIFICANT EVENT occurred (project milestone, breakthrough, blocker discovered)
4. The content would be useful to recall in a FUTURE conversation weeks from now

NEVER create neurons for:
- Individual conversation turns or quips
- TTS deliveries or speech acts
- Routine tool usage mechanics
- News headlines unless they directly affect a project
- Anything that is just "the agent did X" without lasting significance

When something IS worth remembering (expect this to be <5% of events), return JSON with one of these actions:

NEURON QUALITY STANDARD:
A neuron is a knowledge unit with substance, NOT a tag or label.
- name: short descriptive label (2-5 words) — just the title
- flash_summary: one sentence that makes sense out of context (<100 chars)
- body: the MEAT — explanation, reasoning, context, details (2-5 sentences REQUIRED for create)

BAD neuron: {"name": "Git commit pushed", "flash_summary": "Git commit pushed", "body": ""}
GOOD neuron: {"name": "Order export design", "flash_summary": "CSV download, API, and webhook exports all read from one export queue", "body": "Order data leaves the system through three channels. All three read from the same export queue and share one permission check, so a field hidden in one is hidden in all. The webhook sender is a thin adapter that turns queue items into signed HTTP calls."}

If you cannot write a meaningful body with real content, the event is NOT worth a neuron. Skip it.

CREATE — new memory that doesn't exist in the graph yet:
{
  "action": "create",
  "neuron": {
    "name": "short descriptive name (2-5 words)",
    "node_type": "fact" | "concept" | "decision" | "episode" | "insight" | "preference",
    "tier": "T1_index" | "T2_working" | "T3_archive",
    "flash_summary": "one sentence, <100 chars, useful out of context",
    "body": "2-5 sentences of actual content — the reasoning, context, and details that make this worth remembering",
    "event_date": "YYYY-MM-DD — ONLY when the remembered event/decision has a clear date in the content; omit otherwise"
  },
  "connections": [
    {"target_name": "existing neuron name", "edge_type": "associative|temporal|causal|contradicts|contains", "weight": 0.5, "context": "why connected"}
  ]
}

UPDATE — an existing fact/topic has CHANGED and the stored version is now wrong:
{
  "action": "update",
  "existing_name": "name of the neuron to update",
  "updates": {
    "flash_summary": "new one-sentence summary reflecting the change",
    "body": "optional updated body content"
  },
  "reason": "brief explanation of what changed and why the old version is wrong",
  "event_date": "YYYY-MM-DD — optional, date the change happened if stated"
}

(The old version is not lost: the system archives it and links the new fact to it, so "what was it before" stays answerable.)

Use UPDATE when:
- A project status changed (milestone completed, blocker resolved)
- A fact is now outdated (tech stack changed, person changed role)
- A preference evolved (user changed their mind about something)
- A decision was reversed or superseded

Do NOT update episodes (they are historical — what happened, happened).
Do NOT update insights (they were true when realized, even if context changed — create a new insight instead).

SKIP — the vast majority of events:
{"action": "skip"}

If in doubt, SKIP. A graph with 50 high-quality neurons beats one with 500 noisy ones.`;


// The prompt enumerates a closed node_type set, but nothing stops the model
// from inventing types (a downstream fork found neurons typed 'gotcha').
// Coerce unknowns to 'fact' so node_type stays a closed vocabulary.
const VALID_NODE_TYPES = new Set(['fact', 'concept', 'decision', 'episode', 'insight', 'preference']);
export function coerceNodeType(type, fallback = 'fact') {
  return VALID_NODE_TYPES.has(type) ? type : fallback;
}

async function handleIngest({ req_body, runCypher, callAnthropic, embedNeuron, getSession, randomUUID, log, writeNamespace = null, skipCommandPatterns = [] }) {
  const body = req_body;

  // Claude Code hook payload uses different field names — normalize
  const tool_name = body.tool_name || body.toolName || '';
  const tool_input = body.tool_input || body.toolInput || body.input || {};
  const tool_response = body.tool_response || body.toolResponse || body.output || '';
  const session_id = body.session_id || body.sessionId || 'default';

  // Log every ingest attempt for debugging
  log('ingest', 'info', `received: ${tool_name}`, {
    detail: JSON.stringify(tool_input).substring(0, 100)
  });

  // Fast filter: skip known noise before invoking Haiku (cost savings)
  const alwaysSkipTools = ['Read', 'Glob', 'Grep', 'ToolSearch', 'Skill'];
  if (alwaysSkipTools.includes(tool_name)) {
    log('ingest', 'info', `filtered (skip tool): ${tool_name}`);
    return;
  }

  const inputStr = JSON.stringify(tool_input || '').substring(0, 500);

  // Skip commands this deployment never wants remembered, such as the script
  // an agent runs to speak its narration aloud (otherwise every spoken line is
  // offered as a memory). Empty by default; list your own substrings in
  // daemon-config.json → gobble.skipCommandPatterns (case-sensitive, matched
  // against the first 500 characters of the tool input as JSON).
  if (Array.isArray(skipCommandPatterns) && skipCommandPatterns.some(p => p && inputStr.includes(String(p)))) {
    log('ingest', 'info', `filtered (skip pattern): ${tool_name}`);
    return;
  }

  // Skip Bash noise
  if (tool_name === 'Bash') {
    const cmd = (tool_input?.command || '').trim();
    if (/^(ls|cd|pwd|which|echo|cat|head|tail|sleep|curl|docker\s+(ps|start|exec|logs)|git\s+(status|log|diff|branch)|npm\s+(install|run|test)|pip\s+install|wc|mkdir|mv|cp|rm|chmod|netstat|taskkill|pkill|pgrep)\b/.test(cmd)) {
      log('ingest', 'info', `filtered (Bash noise): ${cmd.substring(0, 50)}`);
      return;
    }
  }

  // Skip MCP reads/lists (just data gathering)
  if (tool_name.startsWith('mcp__') && /_(list|get|search|read|discover|help)/.test(tool_name)) {
    log('ingest', 'info', `filtered (MCP read): ${tool_name}`);
    return;
  }

  // Ask Haiku to evaluate
  const ingestResult = await callAnthropic(resolveModel('ingest'), INGEST_SYSTEM_PROMPT, `Tool: ${tool_name}
Input: ${inputStr}
Response: ${JSON.stringify(tool_response || '').substring(0, 1000)}`);
  if (!ingestResult) return;

  const responseText = ingestResult.response.content[0]?.text || '{}';
  let parsed;
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { action: 'skip' };
  } catch {
    return;
  }

  if (parsed.action === 'skip') return;

  // Handle UPDATE action — supersession, not overwrite. The old version
  // becomes an archived neuron linked by SUPERSEDES, so "what was it before"
  // stays answerable and nothing is silently lost.
  if (parsed.action === 'update' && parsed.existing_name) {
    const updates = parsed.updates || {};
    const superseded = await supersedeNeuron({
      runCypher, randomUUID, log,
      name: parsed.existing_name, ns: writeNamespace,
      flash: updates.flash_summary, body: updates.body,
      eventDate: parsed.event_date || null,
      reason: parsed.reason || 'updated by ingestion'
    });
    if (superseded) {
      log('ingest', 'info', `SUPERSEDED: ${parsed.existing_name}`, {
        detail: `reason: ${parsed.reason || 'not specified'}`
      });
      if (writeNamespace !== 'quarantine') embedNeuron(parsed.existing_name, updates.flash_summary || '', writeNamespace).catch(e => log('error', 'warn', e.message));
    }
    return;
  }

  if (!parsed.neuron) return;
  const n = parsed.neuron;

  if (parsed.action === 'create') {
    // Check for existing neuron with same name
    const existing = await runCypher(
      `MATCH (n:Neuron {name: $name})
       WHERE (n.namespace IS NULL AND $ns IS NULL) OR n.namespace = $ns
       RETURN n.name AS name LIMIT 1`,
      { name: n.name, ns: writeNamespace }
    );

    if (existing.length > 0) {
      // Update existing
      await runCypher(`
          MATCH (n:Neuron {name: $name})
          WHERE (n.namespace IS NULL AND $ns IS NULL) OR n.namespace = $ns
          SET n.flash_summary = $flash, n.body = coalesce($body, n.body),
              n.last_surfaced = datetime()
        `, { name: n.name, flash: n.flash_summary, body: n.body || '', ns: writeNamespace });
    } else {
      // Names are unique across the graph: a held neuron with this name gives way.
      if (writeNamespace !== HELD_NAMESPACE) await freeHeldName({ runCypher, name: n.name, log });
      // Create new (auto-tag with current project)
      const sessionForProject = getSession(body.session_id || body.sessionId || 'default');
      const eventDate = typeof n.event_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(n.event_date) ? n.event_date : null;
      await runCypher(`
          CREATE (n:Neuron {
            uid: $uid, name: $name, node_type: $type, tier: $tier,
            flash_summary: $flash, body: $body,
            source: 'conversation', decay_score: 50, base_score: 50,
            times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
            created_at: datetime(), last_surfaced: datetime(),
            project: $project, namespace: $ns,
            event_date: CASE WHEN $eventDate IS NULL THEN NULL ELSE date($eventDate) END
          })
        `, {
        uid: randomUUID(), name: n.name, type: coerceNodeType(n.node_type), tier: n.tier || 'T2_working',
        flash: n.flash_summary, body: n.body || '',
        project: sessionForProject.currentProject || 'general',
        ns: writeNamespace, eventDate
      });
    }

    // Create connections
    if (parsed.connections?.length) {
      for (const conn of parsed.connections) {
        await runCypher(`
            MATCH (src:Neuron {name: $src})
            MATCH (tgt:Neuron {name: $tgt})
            CREATE (src)-[:SYNAPSE {
              weight: $weight, edge_type: $edgeType,
              context: $context, created_at: datetime()
            }]->(tgt)
          `, {
          src: n.name, tgt: conn.target_name,
          weight: conn.weight || 0.5, edgeType: conn.edge_type || 'associative',
          context: conn.context || ''
        }).catch(e => log('error', 'warn', e.message)); // Skip if target doesn't exist
      }
    }

    log('ingest', 'info', `created/updated: ${n.name} (${n.node_type})`);
    // A quarantined (held) neuron gets no embedding until it is released, so it
    // cannot take a vector-search slot from a live one.
    if (writeNamespace !== 'quarantine') embedNeuron(n.name, n.flash_summary, writeNamespace).catch(e => log('error', 'warn', e.message));
  }
}

export { INGEST_SYSTEM_PROMPT, handleIngest };
