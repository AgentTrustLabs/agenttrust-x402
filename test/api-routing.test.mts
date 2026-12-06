/**
 * API route ownership (web/api-routing.mjs) — every path the website
 * calls through the session-free helper must have an owner.
 *
 * Regression: GET /api/agent was missing from ROUTE_OWNERSHIP, so
 * fetchRegistryOwner always threw `unknown_api_route:/api/agent` on the
 * real page and fell back to the registry listing (503 in staging) —
 * the registry owner never resolved and the identity panel showed
 * "not resolved" on every load. No earlier test caught it: the
 * harness mocks apiJsonTimeout, and the routing test pinned only
 * /api/wallet and /api/wallets. The pairing server serves /api/agent
 * (registry agent_of via resolveAgentOwner); it is a pairing route.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/api-routing.test.mts
 */
import { test } from 'node:test';
import { eq, ok } from './helpers.mjs';
import { routeOwnerFor, fetchJsonForPath, resolveApiConfig } from '../web/api-routing.mjs';

// Pairing same-origin (the server serving this website); resource and
// a2a unconfigured, exactly like staging.
const stagingConfig = resolveApiConfig({ pairing: '', resource: '__UNSET__', a2a: '__UNSET__' });

test('01. /api/agent is owned by the pairing service', () => {
  eq(routeOwnerFor('/api/agent'), 'pairing', '/api/agent routes to pairing');
  eq(routeOwnerFor('/api/agent?agentId=1004'), 'pairing', 'a query string does not change the owner');
});

test('02. every path the page calls through the session-free helper has an owner', () => {
  // Audited from the apiJsonTimeout call sites in web/prototype-v5-6.html
  // (6 Dec 2026): if any of these ever loses its owner, the call throws
  // unknown_api_route on the real page instead of reaching the server.
  // The list is re-audited whenever a new call site appears.
  const called = [
    '/api/agent',
    '/api/config',
    '/api/config?agentId=1004',
    '/api/vault/status',
    '/api/vault/lock',
    '/api/vault/unlock',
    '/api/permission?wallet=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    '/api/permission/grant',
    '/api/permission/control',
    '/api/permission/challenge',
    '/api/wallets?owner=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    '/api/wallet/challenge',
    '/api/wallet?walletId=w_10d170ca7938666a2fcf26e4',
    '/api/wallet/provision',
    '/api/wallet/control',
    '/api/wallet/balance?walletId=w_10d170ca7938666a2fcf26e4',
    '/api/wallet/balance?address=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    '/api/services',
    '/api/payments?limit=100',
    '/api/payments/abc',
    '/api/pair',
    '/api/owner/challenge',
    '/api/owner/authorization?walletAddress=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    '/api/challenge',
    '/api/approvals?wallet=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    '/api/approval/abc',
    '/api/x402/prepare',
    '/api/x402/confirm',
    '/api/x402/cancel',
    '/api/x402/access',
  ];
  for (const path of called) {
    ok(routeOwnerFor(path) !== null, path + ' has an owner');
  }
});

test('03. fetchJsonForPath fetches /api/agent instead of throwing unknown_api_route', async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ ok: true, agentId: '1004' }) };
  };
  const res = await fetchJsonForPath(mockFetch, stagingConfig, '/api/agent');
  eq(res.status, 200, 'the agent read succeeds');
  eq(calls.length, 1, 'one fetch');
  eq(calls[0], '/api/agent', 'same-origin pairing path, unchanged');
});

test('04. an unlisted path still throws unknown_api_route', async () => {
  const mockFetch = async () => { throw new Error('must not be called'); };
  let thrown = null;
  try {
    await fetchJsonForPath(mockFetch, stagingConfig, '/api/nope');
  } catch (err) {
    thrown = err;
  }
  ok(thrown !== null, 'an unlisted path throws');
  eq(String(thrown && thrown.message), 'unknown_api_route:/api/nope', 'the guard names the path');
});
