// Node tries each address of a host for only 250 ms before it moves to the
// next one (net's autoSelectFamily). On a link where the TCP handshake takes
// longer than that, every attempt times out and fetch fails with ETIMEDOUT
// ("fetch failed") although the host is reachable. Give each attempt longer.
import net from 'net';

export const CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

/** Raise the per-address connection attempt timeout for every socket in this process. */
export function applyConnectAttemptTimeout() {
  net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
  return CONNECT_ATTEMPT_TIMEOUT_MS;
}
