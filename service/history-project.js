// history-project.js — the project tag for neurons ingested from a past session.
//
// Claude Code records the session's working directory as `cwd` on transcript
// entries. The first one found is mapped with the same function the service
// applies to the cwd of a live hook event, so a historical neuron and a live
// one from the same working directory carry the same project.
//
// The name of the directory that holds the transcript is not used: it is the
// cwd with separators and dots rewritten to '-', which cannot be turned back
// into the cwd (a '-' may be a separator or part of a folder name), so a key
// derived from it would match no live project and be scored as cross-project
// everywhere. A transcript with no cwd gets 'general', which every project
// treats as its own.
//
// No side effects on import (ingest-history.js itself connects to Neo4j).

import { mapCwdToProject } from './daemons/impulse.js';

/**
 * @param {string[]} lines the transcript's JSONL lines
 * @returns {string} project key, or 'general'
 */
export function historyProject(lines) {
  if (!Array.isArray(lines)) return 'general';
  for (const line of lines) {
    let cwd;
    try { cwd = JSON.parse(line)?.cwd; } catch { continue; }
    if (typeof cwd !== 'string') continue;
    const project = mapCwdToProject(cwd);
    if (project) return project;
  }
  return 'general';
}
