/**
 * Prowler Daemon — External knowledge hunting
 *
 * UPSTREAM: Brave Search — fast web search, augments flashes
 *   Only fires when the user is genuinely asking about something external.
 *   NOT on every prompt. NOT on internal project discussion.
 *
 * DOWNSTREAM: Perplexity — deep research, writes neurons to graph
 *   Only fires on genuine technical topics worth researching.
 *   NOT on conversation metadata or train-of-thought labels.
 */

import { getDaemonConfig } from './loader.js';

const BRAVE_API = 'https://api.search.brave.com/res/v1/web/search';
import { randomUUID } from 'crypto';

const PERPLEXITY_API = 'https://api.perplexity.ai/chat/completions';

async function braveSearch(query, apiKey) {
  const url = `${BRAVE_API}?q=${encodeURIComponent(query)}&count=5`;
  const response = await fetch(url, {
    headers: { 'X-Subscription-Token': apiKey, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) return null;
  const data = await response.json();
  const results = (data.web?.results || []).slice(0, 3);
  return results.map(r => `${r.title}: ${r.description} (${r.url})`).join('\n');
}

// Detect if a prompt is genuinely asking about something external/researchable
function isResearchWorthy(prompt) {
  // Must be long enough to contain a real question
  if (prompt.length < 100) return false;

  // Must NOT be a coding/operational command
  if (/^(fix|edit|update|delete|add|remove|change|run|test|build|deploy|commit|push|read|write|create|grep|find|check|review|list|show|turn|toggle|restart|stop|start|do |ok |yes|no |sure|go ahead)/i.test(prompt.trim())) return false;

  // Must contain signals of external curiosity
  const researchSignals = /\b(what|how|why|compare|versus|vs|alternative|best practice|latest|trend|research|explore|investigate|recommend|should we|is there|does anyone|state of the art)\b/i;
  if (!researchSignals.test(prompt)) return false;

  // Must NOT be about internal project state
  const internalSignals = /\b(commit|push|pull|merge|deploy|restart|toggle|endpoint|hook|daemon|neuron|synapse|flash|monitor|server\.js|package\.json|\.env|neo4j|docker|settings\.json)\b/i;
  if (internalSignals.test(prompt)) return false;

  return true;
}

// Private terms: words that must never be sent to a web search, such as
// internal project, product or host names. The open web has no context for
// them, so research comes back about an unrelated subject that shares the
// name, and the term itself leaves the machine. Empty by default; list your
// own in the daemon config under prowler.privateTerms (case-insensitive
// substrings). A single string is read as a list of one. Any other value that
// is not a list cannot be used: it is reported once, because ignoring it in
// silence would send the terms it was meant to protect to the web.
let warnedBadPrivateTerms = false;

function privateTerms(daemonConfig, log = () => {}) {
  // swarmLexicon is the earlier name of the same list and is still read.
  return ['privateTerms', 'swarmLexicon']
    .flatMap(key => {
      const value = daemonConfig?.[key];
      if (Array.isArray(value)) return value;
      if (typeof value === 'string') return [value];
      if (value !== undefined && value !== null && !warnedBadPrivateTerms) {
        warnedBadPrivateTerms = true;
        log('research', 'warn', `prowler.${key} must be a list of strings (or one string) and is IGNORED as configured: no term from it is kept from web research`);
      }
      return [];
    })
    .map(term => String(term).trim().toLowerCase())
    .filter(Boolean);
}

function isPrivateTopic(text, terms) {
  const t = String(text || '').toLowerCase();
  // A bare PR/issue number is always about one of our own repos
  if (/\b(pr|pull request|issue)\s*#?\d+\b/i.test(t)) return true;
  return terms.some(term => t.includes(term));
}

// Detect if a topic string is a genuine researchable concept vs conversation metadata
function isResearchableTopic(topic) {
  if (!topic || topic.length < 5) return false;
  if (topic.length > 80) return false;

  // Reject conversation metadata patterns
  const metadataPatterns = /\b(confirmed|acknowledged|completed|detected|executed|logged|pushed|committed|restarted|toggled|verified|updated|created|deleted|fixed|built|shipped|processed|ingested)\b/i;
  if (metadataPatterns.test(topic)) return false;

  // Reject patterns that look like log entries or status updates
  if (/^\d|^[A-Z][0-9]|status|progress|milestone|commit|hook|endpoint|daemon|neuron|synapse/i.test(topic)) return false;

  // Reject very generic single-concept topics
  if (topic.split(/\s+/).length < 2) return false;

  // Must look like an actual technical concept
  const conceptSignals = /\b(architecture|pattern|algorithm|framework|protocol|design|system|model|strategy|technique|approach|principle|theory|implementation)\b/i;
  return conceptSignals.test(topic) || topic.split(/\s+/).length >= 3;
}

export default {
  name: 'prowler',
  type: 'upstream',
  description: 'Brave Search for external research, Perplexity for deep graph enrichment',
  defaultEnabled: true,

  /**
   * UPSTREAM: Brave Search — only fires on genuinely research-worthy prompts
   */
  async query({ prompt, keywords, session, config, log }) {
    const daemonConfig = getDaemonConfig('prowler');
    if (!daemonConfig.enabled) return [];

    const braveKey = process.env.BRAVE_API_KEY;
    if (!braveKey) return [];

    session.researchCount = session.researchCount || 0;
    const maxSearches = daemonConfig.maxSearchesPerSession || 10; // the shipped default
    if (session.researchCount >= maxSearches) return [];

    // Strict gate: only fire on genuinely research-worthy prompts
    if (!isResearchWorthy(prompt)) return [];

    // A prompt that names a private term never goes to the web
    if (isPrivateTopic(prompt, privateTerms(daemonConfig, log))) {
      log('research', 'info', 'brave skipped: prompt names a private term');
      return [];
    }

    const searchTerms = keywords.filter(w => w.length > 4).slice(0, 5).join(' ');
    if (searchTerms.length < 15) return [];

    session.researchCount++;
    log('research', 'info', `brave search: "${searchTerms}"`);

    try {
      const result = await braveSearch(searchTerms, braveKey);
      if (!result) return [];

      return [{
        name: `research: ${searchTerms.substring(0, 50)}`,
        flash: result.substring(0, 300),
        type: 'research',
        score: 0.4,
        daemon: 'research-brave'
      }];
    } catch (e) {
      if (e.name === 'TimeoutError') {
        log('research', 'info', 'brave timeout — skipped');
      } else {
        log('research', 'warn', `brave error: ${e.message}`);
      }
      return [];
    }
  },

  /**
   * DOWNSTREAM: Perplexity — only researches genuine technical topics
   */
  async deepResearch({ topics, session, runCypher, embedNeuron, log }) {
    const daemonConfig = getDaemonConfig('prowler');
    const perplexityKey = process.env.PERPLEXITY_API_KEY;

    if (!perplexityKey) return { neurons: 0 };
    if (!topics || topics.length === 0) return { neurons: 0 };

    // Filter to genuinely researchable topics that name no private term
    const terms = privateTerms(daemonConfig, log);
    const researchable = topics.filter(t => isResearchableTopic(t) && !isPrivateTopic(t, terms));
    const privateSkipped = topics.filter(t => isResearchableTopic(t) && isPrivateTopic(t, terms)).length;
    if (privateSkipped > 0) {
      log('research', 'info', `deep research: ${privateSkipped} topics skipped (private term)`);
    }
    if (researchable.length === 0) {
      log('research', 'info', `deep research: 0 researchable topics from ${topics.length} candidates`);
      return { neurons: 0 };
    }

    // Stop fires after every turn, so the budget is kept on the session: a
    // topic is tried once, and a session gets maxDeepResearchPerSession tries.
    const tried = session ? (session.deepResearchTopics ||= []) : [];
    const maxTries = daemonConfig.maxDeepResearchPerSession ?? 2;
    const researchTopics = researchable.filter(t => !tried.includes(t)).slice(0, Math.max(0, maxTries - tried.length));
    if (researchTopics.length === 0) return { neurons: 0 };

    let neuronsCreated = 0;
    log('research', 'info', `deep research: ${researchTopics.length} topics (filtered from ${topics.length})`);

    for (const topic of researchTopics) {
      // Checked again here, and claimed before the first await: another call
      // for the same session may have run while this one was waiting, and the
      // list above was fixed before that.
      if (tried.length >= maxTries) break;
      if (tried.includes(topic)) continue;
      tried.push(topic);
      try {
        // Check before the paid call, not after it.
        const neuronName = `Research: ${topic.substring(0, 40)}`;
        const existing = await runCypher(
          'MATCH (n:Neuron {name: $name}) RETURN n.name LIMIT 1',
          { name: neuronName }
        );
        if (existing.length > 0) continue;

        const response = await fetch(PERPLEXITY_API, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${perplexityKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: daemonConfig.perplexityModel || 'sonar',
            messages: [{
              role: 'user',
              content: `What are the latest developments, best practices, or important context about: ${topic}? Focus on practical, actionable information a developer would want to know. Keep it concise.`
            }],
            max_tokens: 500
          }),
          signal: AbortSignal.timeout(120000)
        });

        if (!response.ok) {
          log('research', 'warn', `perplexity ${response.status} for "${topic}"`);
          continue;
        }

        const result = await response.json();
        const answer = result.choices?.[0]?.message?.content;
        if (!answer || answer.length < 50) continue;

        {
          const flash = answer.replace(/[{}[\]]/g, '').substring(0, 100);
          const body = answer.replace(/[{}[\]]/g, '').substring(0, 500);

          await runCypher(`
            CREATE (n:Neuron {
              uid: $uid, name: $name, node_type: 'research', tier: 'T2_working',
              flash_summary: $flash, body: $body,
              source: 'perplexity', project: $project, base_score: 40, decay_score: 40,
              times_surfaced: 0, times_pursued: 0, times_dismissed: 0,
              created_at: datetime(), last_surfaced: datetime()
            })
          `, { uid: randomUUID(), name: neuronName, flash, body, project: session?.currentProject || 'general' });
          embedNeuron?.(neuronName, flash)?.catch(e => log('research', 'warn', `embedding failed for "${neuronName}": ${e.message}`));

          neuronsCreated++;
          log('research', 'info', `created neuron: ${neuronName}`);
        }
      } catch (e) {
        log('research', 'warn', `deep research error for "${topic}": ${e.message}`);
      }
    }

    log('research', 'info', `deep research complete: ${neuronsCreated} neurons`);
    return { neurons: neuronsCreated };
  }
};
