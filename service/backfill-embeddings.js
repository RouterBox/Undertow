#!/usr/bin/env node
/**
 * Backfill embeddings for live neurons that have none, using the configured
 * embedding provider (see embeddings.js).
 *
 * Live graph only: the NULL namespace, current (non-superseded) versions.
 * Neurons in other namespaces (held ones among them) and archived versions are
 * never searched by live recall, so they are not embedded here.
 *
 * Usage:
 *   node backfill-embeddings.js              # Backfill all missing
 *   node backfill-embeddings.js --dry-run    # Count how many need backfill
 *   node backfill-embeddings.js --batch 50   # Process N at a time (default 20)
 */

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { realpathSync } from 'fs';
import neo4j from 'neo4j-driver';
import { getEmbeddings, isAvailable } from './embeddings.js';
import { livePredicate } from './namespaces.js';

const LIVE = { ns: null };

/**
 * Embed live neurons that have no embedding, `batchSize` at a time.
 * Returns { total, processed, failed }.
 */
export async function backfill({ runCypher, embed = getEmbeddings, batchSize = 20, dryRun = false, pauseMs = 1000, log = console.log }) {
  // Count neurons needing embeddings
  const missing = await runCypher(`
    MATCH (n:Neuron)
    WHERE ${livePredicate('n')} AND n.embedding IS NULL
    RETURN count(n) AS count
  `, LIVE);
  const total = Number(missing[0]?.count?.low ?? missing[0]?.count ?? 0);
  log(`Neurons needing embeddings: ${total}`);

  let processed = 0;
  let failed = 0;
  if (dryRun || total === 0) return { total, processed, failed };

  while (processed < total) {
    // Fetch batch of neurons without embeddings
    const batch = await runCypher(`
      MATCH (n:Neuron)
      WHERE ${livePredicate('n')} AND n.embedding IS NULL
      RETURN n.name AS name, n.flash_summary AS flash, coalesce(n.body,'') AS body
      LIMIT $limit
    `, { ...LIVE, limit: neo4j.int(batchSize) });

    if (batch.length === 0) break;

    // Full text (name + flash + body) — matches embedNeuron in server.js
    const texts = batch.map(n => `${n.name}. ${n.flash || ''} ${n.body}`.slice(0, 1500));
    log(`  Embedding batch ${Math.floor(processed / batchSize) + 1}: ${batch.length} neurons...`);

    const embeddings = await embed(texts);

    let embeddedInBatch = 0;
    for (let i = 0; i < batch.length; i++) {
      if (embeddings[i]) {
        await runCypher(
          `MATCH (n:Neuron {name: $name}) WHERE ${livePredicate('n')} SET n.embedding = $embedding`,
          { ...LIVE, name: batch[i].name, embedding: Array.from(embeddings[i]) }
        );
        processed++;
        embeddedInBatch++;
      } else {
        failed++;
        log(`    Failed: ${batch[i].name}`);
      }
    }

    log(`  Progress: ${processed}/${total} (${failed} failed)`);

    // The next fetch returns the neurons that are still without an embedding:
    // when a whole batch failed it would be the same batch again, for ever.
    if (embeddedInBatch === 0) {
      log('  No neuron in this batch could be embedded: stopping. Check the embedding provider and run again.');
      break;
    }

    // Rate limit: a hosted provider's free tier has limits
    if (processed < total && pauseMs > 0) {
      await new Promise(r => setTimeout(r, pauseMs));
    }
  }

  log(`\nBackfill complete: ${processed} embedded, ${failed} failed`);
  return { total, processed, failed };
}

async function main() {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  dotenv.config({ path: join(__dirname, '.env') });

  // 127.0.0.1, not localhost: the documented container publishes Neo4j on IPv4
  // loopback only, and a runtime may resolve localhost to ::1 first.
  const NEO4J_URI = process.env.NEO4J_URI || 'bolt://127.0.0.1:7687';
  const NEO4J_USER = process.env.NEO4J_USER || 'neo4j';
  const NEO4J_PASS = process.env.NEO4J_PASS;
  if (!NEO4J_PASS) {
    console.error('NEO4J_PASS not set. Copy service/.env.example to service/.env and configure it.');
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const batchSize = parseInt(args[args.indexOf('--batch') + 1]) || 20;

  if (!isAvailable()) {
    console.error('No embedding provider is available: set GEMINI_API_KEY in .env, or EMBEDDINGS_PROVIDER=local.');
    process.exit(1);
  }

  const driver = neo4j.driver(NEO4J_URI, neo4j.auth.basic(NEO4J_USER, NEO4J_PASS));
  const runCypher = async (query, params = {}) => {
    const session = driver.session();
    try {
      const result = await session.run(query, params);
      return result.records.map(r => r.toObject());
    } finally {
      await session.close();
    }
  };

  try {
    await backfill({ runCypher, batchSize, dryRun });
  } finally {
    await driver.close();
  }
}

/**
 * True when the file at `metaUrl` is the script node was started with
 * (`argv1`). Real paths are compared, so it holds when the script is reached
 * through a symlink or a junction, in another letter case on a
 * case-insensitive file system, or named without its extension.
 */
export function isMainModule(argv1, metaUrl) {
  if (typeof argv1 !== 'string' || !argv1) return false;
  const real = (p) => {
    try { return realpathSync.native(p); } catch { return null; }
  };
  const self = real(fileURLToPath(metaUrl));
  if (!self) return false;
  const same = (p) => p !== null && (p === self || (process.platform === 'win32' && p.toLowerCase() === self.toLowerCase()));
  // node resolves a script named without its extension by trying these.
  return [argv1, `${argv1}.js`, `${argv1}.mjs`].some(candidate => same(real(candidate)));
}

// Run only as a script, so the module can be imported (by a test) without connecting.
if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
