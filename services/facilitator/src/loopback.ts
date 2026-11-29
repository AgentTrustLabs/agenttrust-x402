/**
 * Loopback enforcement for HTTP servers (security hardening, d52042c4).
 *
 * The facilitator and the pairing server are single-user local services:
 * they must never be reachable from another host. The bind host is
 * operator-controlled through an env var, so the value is validated
 * fail-closed at startup instead of trusted.
 *
 * Precedent: the mock-mode facilitator already rejected non-loopback
 * hosts (`config.ts`, mock branch), and the x402 mock production guard
 * (`src/x402/mockModeGuard.ts`, `isLoopbackHost`) enforces the same
 * rule for the resource server in mock mode. This module applies the
 * identical rule to the facilitator in ALL modes and is reused by the
 * pairing launcher. The x402 resource server itself is deliberately
 * NOT restricted here: it is a public content server by design, and
 * its tests pin `resolveBindHost('0.0.0.0')` as an operator choice;
 * mock mode there is already guarded by `assertMockModeAllowed`.
 *
 * Rule (fail-closed): only the exact values `127.0.0.1`, `::1`, and
 * `localhost` (case-insensitive for the hostname, surrounding
 * whitespace ignored) count as loopback. Everything else — `0.0.0.0`,
 * a LAN or public IP, a hostname, an empty string, `127.1`,
 * `[::1]`, `localhost.` — is rejected.
 */

/** The only bind hosts a local-only server may use. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Loopback peer addresses as seen on an accepted socket. */
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Is this bind-host value loopback? See the module doc: only the three
 * exact values count; anything ambiguous is not loopback.
 */
export function isLoopbackHost(raw?: string): boolean {
  const value = raw?.trim().toLowerCase();
  return value !== undefined && value !== '' && LOOPBACK_HOSTS.has(value);
}

/**
 * Is this accepted-socket peer address loopback? `req.socket.remoteAddress`
 * for a loopback connection is `127.0.0.1`, `::1`, or the IPv4-mapped
 * form `::ffff:127.0.0.1`. Anything else — including `undefined`, which
 * means the peer cannot be established — is not loopback.
 */
export function isLoopbackPeerAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress !== undefined && LOOPBACK_PEERS.has(remoteAddress);
}
