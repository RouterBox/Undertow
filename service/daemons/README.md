# Undertow Daemon Plugin System

Daemons are pluggable actors that read from and/or write to the Neo4j graph.

## Daemon Interface

Every daemon exports an object with:

```javascript
export default {
  name: 'daemon-name',
  type: 'upstream' | 'downstream' | 'projection' | 'input',
  description: 'What this daemon does',
  defaultEnabled: true,

  // For upstream daemons (query-time): return candidate neurons
  async query({ prompt, keywords, session, runCypher, config }) → [{ name, flash, type, score, daemon }]

  // For downstream daemons (batch): enrich the graph
  async run({ runCypher, callAnthropic, config, log }) → { processed, created, pruned }

  // For projection daemons: generate output files
  async project({ runCypher, config, log }) → { files }

  // For input daemons: ingest external sources
  async ingest({ source, runCypher, callAnthropic, config, log }) → { neurons }
}
```

Not all methods are required — only implement what your daemon type needs.

## Configuration

Two files, merged by `loader.js` when the config is loaded:

- `service/daemon-config.default.json`: the shipped defaults. Tracked in git and never written by the service. Do not edit it.
- `service/daemon-config.json`: this install's own settings. Not tracked, optional, and holding only the keys that differ. `UNDERTOW_DAEMON_CONFIG` overrides its path. It is the only file `POST /undertow/daemon-config/:daemon` writes.

The local file overrides the defaults key by key inside each `daemons.<name>` block and inside `global`. The merge is one level deep, so a list or object value replaces the default whole. A key that is in neither file falls back to the default in the daemon's own code.

Each daemon can be switched on or off (`enabled`) and has its own settings. A daemon reads them with `getDaemonConfig('<name>')`; read them when the daemon runs, not once at import, so that a change made over HTTP applies without a restart. (Keeper and vaultwatch read theirs once, at startup.)

If the defaults file is missing or unusable, every daemon runs on the defaults in its code, switched on or off as `BUILT_IN_DEFAULTS` in `loader.js` says, and the service logs the problem at every start. A test keeps `BUILT_IN_DEFAULTS` equal to the `enabled` values of the shipped file, so add a new daemon to both.
