// daemon-config-route.js — the handler for POST /undertow/daemon-config/:daemon.
//
// Change settings of one daemon. Only the keys sent are written, and only to
// this install's own file (daemon-config.json); the shipped defaults file is
// never written. See daemons/loader.js.
//
// It lives outside server.js so it can be tested without starting the service.

import { saveDaemonConfig } from './daemons/loader.js';

/** deps: log, and (for tests) save = saveDaemonConfig and the file paths it is given. */
export function createDaemonConfigRoute({ log, save = saveDaemonConfig, paths = undefined }) {
  return async function daemonConfigRoute(req, res) {
    const daemonName = req.params.daemon;
    try {
      const config = await save(daemonName, req.body, paths);
      log('config', 'info', `daemon config updated: ${daemonName}`, { detail: JSON.stringify(req.body) });
      res.json({ status: 'ok', config: config.daemons[daemonName] });
    } catch (e) {
      // An unknown daemon, or a body that is not a JSON object, is the caller's mistake, not a failure of the service.
      const status = e.status === 400 ? 400 : 500;
      log('config', status === 400 ? 'warn' : 'error', e.message);
      res.status(status).json({ error: e.message });
    }
  };
}
