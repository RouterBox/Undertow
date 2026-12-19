#!/usr/bin/env node
// Replay: how many turns would Dreamer's repeat-turn check (repeat-turn.js)
// leave unsummarized? Reads Claude Code transcripts, splits them into turns
// with Dreamer's own parseTurn, and runs each session's turns in time order
// through the same key and memory the service uses. Reads only; calls no model
// and touches no graph.
//
//   node replay-repeat-turn.js <from> <to> [--projects <dir>] [--hours <n>] [--kept <session>@<time>]...
//
//   <from> <to>   ISO times; turns that began in [from, to) are counted. Turns
//                 from the window before <from> are replayed first, uncounted,
//                 so the memory is warm as it would be in a running service.
//   --projects    transcript root (default ~/.claude/projects)
//   --hours       the window, dreamer.repeatTurnHours (default 6)
//   --kept        a turn whose real summary was NOT empty (session id or its
//                 first characters, and the time its prompt arrived, to the
//                 nearest 5 s). The replay cannot know what a summary held, so
//                 it takes every other summary as empty: that is the case most
//                 favourable to skipping. Each --kept turn is reported.
//
// What it cannot see: which turns the Keeper never passed to Dreamer (a
// repeated prompt, a session left out by tier), and flashes or feedback that
// were waiting for a verdict. Both make the real number of skipped calls lower
// than the replay's, never higher.

import { createReadStream, readdirSync, statSync } from 'fs';
import { createInterface } from 'readline';
import { homedir } from 'os';
import { join } from 'path';
import { parseTurn } from './daemons/dreamer.js';
import { turnKey, repeatOfEmptyTurn, noteTurn, DEFAULT_REPEAT_TURN_HOURS } from './repeat-turn.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const from = Date.parse(args[0]);
const to = Date.parse(args[1]);
if (!Number.isFinite(from) || !Number.isFinite(to)) {
  console.error('usage: node replay-repeat-turn.js <from ISO> <to ISO> [--projects <dir>] [--hours <n>] [--kept <session>@<ISO>]...');
  process.exit(2);
}
const root = opt('--projects', join(homedir(), '.claude', 'projects'));
const hours = Number(opt('--hours', DEFAULT_REPEAT_TURN_HOURS));
const kept = all('--kept').map(k => { const [sid, at] = k.split('@'); return { sid, at: Date.parse(at), seen: false, skipped: null }; });
const warmFrom = from - hours * 3600_000;

// Every turn of one transcript: the lines from one prompt up to the next,
// handed to parseTurn exactly as the service would read them at that Stop.
async function turnsOf(path) {
  const out = [];
  let lines = [];
  let at = null;
  const close = () => {
    if (lines.length && at !== null && at >= warmFrom && at < to) out.push({ at, key: turnKey(parseTurn(lines.join('\n'))) });
    lines = [];
  };
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    const alone = parseTurn(line);
    if (!alone) continue;
    if (alone.prompt !== null) {
      close();
      let stamp = null;
      try { stamp = Date.parse(JSON.parse(line).timestamp); } catch { /* no time: the turn is not counted */ }
      at = Number.isFinite(stamp) ? stamp : null;
    }
    lines.push(line);
  }
  close();
  return out;
}

const days = new Map();
let sessions = 0;
for (const dir of readdirSync(root)) {
  let files;
  try { files = readdirSync(join(root, dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
  for (const file of files) {
    const path = join(root, dir, file);
    if (statSync(path).mtimeMs < warmFrom) continue;
    const sid = file.replace(/\.jsonl$/, '');
    const turns = (await turnsOf(path)).sort((a, b) => a.at - b.at);
    if (turns.some(t => t.at >= from)) sessions++;
    const session = {};
    for (const t of turns) {
      const mark = kept.find(k => sid.startsWith(k.sid) && Math.abs(t.at - k.at) <= 5000);
      const skipped = repeatOfEmptyTurn(session, t.key, hours, t.at) !== null;
      if (!skipped) noteTurn(session, t.key, !mark, t.at);
      if (mark) { mark.seen = true; mark.skipped = skipped; }
      if (t.at < from) continue;
      const day = new Date(t.at).toISOString().slice(0, 10);
      const d = days.get(day) ?? days.set(day, { turns: 0, summarized: 0, skipped: 0 }).get(day);
      d.turns++;
      if (skipped) d.skipped++; else d.summarized++;
    }
  }
}

const total = { turns: 0, summarized: 0, skipped: 0 };
console.log(`window ${hours} h, ${sessions} session(s) with turns in range`);
console.log('day         turns  summarized  skipped');
for (const [day, d] of [...days].sort()) {
  console.log(`${day}  ${String(d.turns).padStart(5)}  ${String(d.summarized).padStart(10)}  ${String(d.skipped).padStart(7)}`);
  for (const k of Object.keys(total)) total[k] += d[k];
}
const share = total.turns ? ((100 * total.skipped) / total.turns).toFixed(1) : '0.0';
console.log(`total       ${String(total.turns).padStart(5)}  ${String(total.summarized).padStart(10)}  ${String(total.skipped).padStart(7)}  (${share}% skipped)`);
for (const k of kept) {
  console.log(`kept turn ${k.sid}@${new Date(k.at).toISOString()}: ${!k.seen ? 'NOT FOUND in the transcripts' : k.skipped ? 'SKIPPED (a turn that held something would be lost)' : 'summarized'}`);
}
if (kept.some(k => !k.seen || k.skipped)) process.exitCode = 1;
