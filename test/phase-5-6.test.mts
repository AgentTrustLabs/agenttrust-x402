/**
 * Phase 5 (discovery honesty + scale) + Phase 6 (authorization and
 * permissions clarity) — Trust & Consistency remediation.
 *
 * Covers, at the module/store/HTTP/HTML level (no browser, no live wallet,
 * no payment, no broadcast, no live-DB mutation):
 *   D4/R-M07  owner-grant TTL 90 days + explicit scope, expiry fail-closed,
 *             live-grant expiry math, HTTP surfacing of scope + expiry.
 *   R-M06     web role table agrees with the backend table (1500 operator);
 *             dual roles listed where an account holds both.
 *   R-M01     bounded-concurrency discovery + overall timeout -> partial.
 *   R-M02     hasBadgeExtension; ENUMERATED chip (prototype HTML).
 *   R-M03     authorizationEnriched reflects actual resolutions only.
 *   R-L06     badge-only rows excluded from the owner-indexed list.
 *   R-M04/R-M05/R-M10/R-M11/R-M15/R-M16, claims #34/#46: prototype HTML
 *             copy + structure assertions (the page is not driven in a
 *             browser here; render is NOT TESTED, see the phase report).
 */
import { createServer, type AddressInfo } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { eq, ok, notOk } from './helpers.mjs';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  OwnerAuthorizationStore,
  grantExpiryFor,
  isGrantExpired,
  OWNER_GRANT_TTL_SECONDS,
  OWNER_GRANT_SCOPE,
} from '../src/pairing/ownerAuthorization.js';
import {
  discoverAgents,
  mergeDiscoveryRecords,
  splitDiscoveryLists,
} from '../web/discovery.mjs';
import {
  discoverAgentsForOwner,
  mergeDiscoveryRecords as mergeServer,
  splitDiscoveryLists as splitServer,
} from '../src/discovery/walletDiscovery.js';
import { identityRoleForAccount, identityRolesForAccount } from '../web/identity-verify.mjs';
import { expectedAccountFor } from '../services/facilitator/src/identity/roleBinding.js';
import { authorizationStatusLabel, verifyButtonView } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER_3O2G = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_4DWN = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OLD_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const SPONSOR = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const OWNER_4GQP = '4GQPp21cQWvzJhYUrpMqNnJ3c2WmkDuu3pj7FUjZXaAbRgZ9uh';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ─── D4: grant TTL + scope ─────────────────────────────────────────────

test('D4. TTL is 90 days and scope is the explicit provisioning+permissions value', () => {
  eq(OWNER_GRANT_TTL_SECONDS, 90 * 24 * 3600, '90 days in seconds');
  eq(OWNER_GRANT_SCOPE, 'provisioning + permissions', 'explicit scope');
});

test('D4. live-grant expiry math keeps the original authorizedAt (no silent extension)', () => {
  // Live grant 1004: authorizedAt 1795471072 = 2026-11-23T21:57:52Z.
  eq(grantExpiryFor(1795471072), 1803247072, '1004 expiry epoch');
  eq(new Date(grantExpiryFor(1795471072) * 1000).toISOString(), '2027-02-21T21:57:52.000Z', '1004 expiry date');
  // Live grant 1500: authorizedAt 1795585575 = 2026-11-25T05:46:15Z.
  eq(grantExpiryFor(1795585575), 1803361575, '1500 expiry epoch');
  eq(new Date(grantExpiryFor(1795585575) * 1000).toISOString(), '2027-02-23T05:46:15.000Z', '1500 expiry date');
  ok(!isGrantExpired(1795471072, 1795471072 + 100), 'active inside TTL');
  ok(isGrantExpired(1795471072, 1803247072), 'expired at exactly TTL');
  ok(!isGrantExpired(null, 1803247072), 'null authorizedAt never counts as expired');
});

test('D4. store: authorize stores expiry+scope; idempotent re-authorize keeps the original dates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p56-grant-'));
  try {
    let nowMs = 1795471072 * 1000;
    const store = new OwnerAuthorizationStore({ path: join(dir, 'state.db'), now: () => nowMs });
    try {
      const r1 = store.authorize({ walletAddress: OWNER_3O2G, agentId: '1004', network: CAIP2, challengeId: 'c1' });
      eq(r1.ok, true, 'authorize ok');
      eq(r1.record.authorizedAt, 1795471072, 'authorizedAt stored');
      eq(r1.record.expiresAt, 1803247072, 'expiresAt = authorizedAt + 90d');
      eq(r1.record.scope, 'provisioning + permissions', 'scope stored');
      eq(store.isAuthorized(OWNER_3O2G, '1004', CAIP2), true, 'authorized inside TTL');
      // 10 days later: idempotent, original dates untouched.
      nowMs += 10 * 86400 * 1000;
      const r2 = store.authorize({ walletAddress: OWNER_3O2G, agentId: '1004', network: CAIP2, challengeId: 'c2' });
      eq(r2.ok, true, 're-authorize ok');
      eq((r2 as { idempotent?: boolean }).idempotent, true, 'idempotent within TTL');
      eq(r2.record.authorizedAt, 1795471072, 'no silent extension of authorizedAt');
      eq(r2.record.expiresAt, 1803247072, 'no silent extension of expiry');
      // Past expiry: fail-closed, but the lapsed grant is still reported.
      nowMs = (1803247072 + 1) * 1000;
      eq(store.isAuthorized(OWNER_3O2G, '1004', CAIP2), false, 'expired grant authorizes nothing');
      eq(store.getActive(OWNER_3O2G, '1004', CAIP2), null, 'getActive null after expiry');
      const lapsed = store.getExpired(OWNER_3O2G, '1004', CAIP2);
      ok(lapsed !== null, 'lapsed grant reported');
      eq(lapsed!.authorizedAt, 1795471072, 'lapsed grant keeps original authorizedAt');
      eq(lapsed!.expiresAt, 1803247072, 'lapsed grant keeps original expiry');
      // A fresh signed challenge renews from NOW (new authorizedAt).
      const r3 = store.authorize({ walletAddress: OWNER_3O2G, agentId: '1004', network: CAIP2, challengeId: 'c3' });
      eq(r3.ok, true, 're-authorize after expiry works');
      eq(r3.record.authorizedAt, 1803247073, 'renewed authorizedAt is now');
      eq(r3.record.expiresAt, 1803247073 + OWNER_GRANT_TTL_SECONDS, 'renewed expiry is now + 90d');
      eq(store.isAuthorized(OWNER_3O2G, '1004', CAIP2), true, 'renewed grant authorizes');
      // Revocation still works on a live grant.
      eq(store.revoke(OWNER_3O2G, '1004', CAIP2).changed, true, 'revoke changes a live grant');
      eq(store.isAuthorized(OWNER_3O2G, '1004', CAIP2), false, 'revoked grant authorizes nothing');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D4. store: legacy rows without the new columns compute expiry from authorizedAt', () => {
  // A database created before the migration has no expires_at/scope
  // columns; rowToRecord must still report the computed expiry + scope.
  const dir = mkdtempSync(join(tmpdir(), 'p56-grant-legacy-'));
  try {
    const store = new OwnerAuthorizationStore({ path: join(dir, 'state.db'), now: () => 1795585575 * 1000 });
    try {
      store.authorize({ walletAddress: OWNER_3O2G, agentId: '1500', network: CAIP2, challengeId: 'c1' });
    } finally {
      store.close();
    }
    // Re-open: the migration adds the columns, the stored row keeps its dates.
    const reopened = new OwnerAuthorizationStore({ path: join(dir, 'state.db'), now: () => 1795585575 * 1000 });
    try {
      const rec = reopened.getActive(OWNER_3O2G, '1500', CAIP2);
      ok(rec !== null, 'legacy grant still active');
      eq(rec!.expiresAt, 1803361575, 'legacy grant expiry computed');
      eq(rec!.scope, 'provisioning + permissions', 'legacy grant scope defaulted');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── D4 over HTTP ──────────────────────────────────────────────────────

function keyFor(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return {
    signer: {
      async sign(d: ArrayBuffer) { return { 0: { 0: edSign(null, Buffer.from(d), privateKey).toString('hex') } }; },
      getSignatureCount() { return 1n; },
    },
    info: makeFakeAccountInfo({ address, verifyKey: rawPub }),
  };
}

test('D4. HTTP: GET /api/owner/authorization returns scope + expiry for a live grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p56-grant-http-'));
  const s = createPersistentStores(dir);
  const key = keyFor(OWNER_3O2G);
  const http = createServer(createPairingHandler({
    store: new PairingStore({ now: () => 1_000_000_000_000 }),
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', ownerPrimaryAccount: OWNER_3O2G, providerAccount: OWNER_4DWN },
    getAccountInfo: async (a: string) => (a === OWNER_3O2G ? (key.info as never) : null),
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    ownerAuthorizations: s.ownerAuthorizations,
  }));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const port = (http.address() as AddressInfo).port;
  const api = async (path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  try {
    const ch = await api('/api/owner/challenge', { ownerWalletAddress: OWNER_3O2G, agentId: '1004' });
    eq(ch.status, 200, 'challenge issued');
    const sig = await signMessage(AccountAddress.fromBase58(OWNER_3O2G), ch.json.message as string, key.signer as never);
    const auth = await api('/api/owner/authorize', { ownerWalletAddress: OWNER_3O2G, agentId: '1004', challengeId: ch.json.challengeId, signature: sig });
    eq(auth.status, 200, 'authorize ok');
    const st = await api(`/api/owner/authorization?walletAddress=${encodeURIComponent(OWNER_3O2G)}&agentId=1004`);
    eq(st.status, 200, 'read ok');
    eq(st.json.authorized, true, 'authorized');
    eq(st.json.scope, 'provisioning + permissions', 'scope surfaced');
    eq(typeof st.json.authorizedAt, 'number', 'authorizedAt surfaced');
    eq((st.json.expiresAt as number) - (st.json.authorizedAt as number), OWNER_GRANT_TTL_SECONDS, 'expiresAt = authorizedAt + 90d');
    const none = await api(`/api/owner/authorization?walletAddress=${encodeURIComponent(OWNER_3O2G)}&agentId=1500`);
    eq(none.json.authorized, false, 'no grant for 1500');
    eq(none.json.expiresAt, undefined, 'no expiry without a grant');
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── R-M06: role tables agree; dual roles shown ───────────────────────

test('R-M06. web role table agrees with the backend table for 1004/1500', () => {
  const cases: Array<[number, string, string]> = [
    [1004, 'token-owner', OWNER_4DWN],
    [1004, 'operator', OWNER_3O2G],
    [1500, 'token-owner', OWNER_3O2G],
    [1500, 'operator', OWNER_3O2G],
  ];
  for (const [agent, role, account] of cases) {
    eq(expectedAccountFor(agent, role as 'token-owner' | 'operator'), account, `backend binds ${agent}/${role}`);
    ok(identityRolesForAccount(agent, account).includes(role as 'token-owner' | 'operator'), `web lists ${role} for ${agent}`);
  }
  eq(identityRolesForAccount(1500, OWNER_3O2G).join('+'), 'token-owner+operator', '3o2g holds BOTH roles for 1500');
  eq(identityRolesForAccount(1004, OWNER_3O2G).join('+'), 'operator', '3o2g holds only operator for 1004');
  eq(identityRoleForAccount(1500, OWNER_3O2G), 'token-owner', 'primary role still token-owner for 1500');
  eq(identityRolesForAccount(1004, OLD_PAY_TO).length, 0, 'payTo has no roles');
  eq(identityRolesForAccount(1500, SPONSOR).length, 0, 'sponsor has no roles');
  eq(identityRolesForAccount(9999, OWNER_3O2G).length, 0, 'unknown agent has no roles');
});

test('R-M06. Verify button names both roles for a dual-role account', () => {
  const view = verifyButtonView('connected-unverified', { wallet: { account: OWNER_3O2G, agentId: '1500' } });
  eq(view.disabled, false, 'button enabled');
  ok(view.text.includes('token-owner + operator (agent 1500)'), 'button names both roles');
  const single = verifyButtonView('connected-unverified', { wallet: { account: OWNER_3O2G, agentId: '1004' } });
  ok(single.text.includes('operator (agent 1004)'), 'single role unchanged for 1004');
});

// ─── R-M07: grant scope + expiry in the authorization label ───────────

test('R-M07. authorization label shows scope, expiry and both roles when authorized', () => {
  const label = authorizationStatusLabel({
    authorized: true, role: 'operator', roles: ['token-owner', 'operator'], agentId: 1500,
    authorizedAt: 1795585575, expiresAt: 1803361575, scope: 'provisioning + permissions',
  });
  eq(label.value, 'AUTHORIZED', 'value');
  ok(label.detail.includes('Scope: provisioning + permissions'), 'scope shown');
  ok(label.detail.includes('Expires 2027-02-23T05:46:15.000Z'), 'expiry shown');
  ok(label.detail.includes('token-owner + operator'), 'both roles shown');
});

test('R-M07. authorization label names an expired grant as expired with its date', () => {
  const label = authorizationStatusLabel({
    authorized: false, expired: true, role: 'operator', roles: ['operator'], agentId: 1004,
    authorizedAt: 1795471072, expiresAt: 1803247072, scope: 'provisioning + permissions',
  });
  eq(label.value, 'NOT AUTHORIZED', 'value');
  ok(label.detail.includes('expired'), 'expired named');
  ok(label.detail.includes('2027-02-21T21:57:52.000Z'), 'expiry date shown');
  ok(label.detail.includes('Re-authorize'), 'renewal path named');
});

// ─── R-M01/R-M03: discovery parallelism, overall bound, enrichment ───

function buildSlowFetch(count: number, cardDelayMs: number) {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (url.includes('/agents?')) {
        const agents = Array.from({ length: count }, (_, i) => ({
          token_id: 1000 + i,
          owner_account: OWNER_3O2G,
          agent_uri: `https://example.com/agents/${1000 + i}/card.json`,
          metadata_hash_hex: 'aa'.repeat(32),
          status: 'Active',
        }));
        return { status: 200, json: async () => ({ agents, total: count }) };
      }
      await new Promise((r) => setTimeout(r, cardDelayMs));
      return { status: 200, json: async () => ({ name: 'No Badge Agent', capabilities: { extensions: [] } }) };
    } finally {
      inFlight--;
    }
  };
  return { fetchImpl, getMax: () => maxInFlight };
}

test('R-M01. browser discovery fetches 60 cards in parallel (bounded, faster than sequential)', async () => {
  const slow = buildSlowFetch(60, 50);
  const started = Date.now();
  const res = await discoverAgents(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
    checkAuthorization: async () => 'not_authorized' as const,
  });
  const elapsed = Date.now() - started;
  eq(res.agents.length, 60, 'all 60 agents returned');
  ok(slow.getMax() > 1, `parallel in flight (max ${slow.getMax()})`);
  ok(slow.getMax() <= 10, `concurrency capped at 10 (max ${slow.getMax()})`);
  ok(elapsed < 1500, `60 x 50ms cards finish in ${elapsed}ms, not ~3000ms sequential`);
});

test('R-M01. server discovery fetches 60 cards in parallel (bounded)', async () => {
  const slow = buildSlowFetch(60, 50);
  const started = Date.now();
  const res = await discoverAgentsForOwner(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
    checkAuthorization: async () => 'not_authorized' as const,
  });
  const elapsed = Date.now() - started;
  eq(res.agents.length, 60, 'all 60 agents returned');
  ok(slow.getMax() > 1, `parallel in flight (max ${slow.getMax()})`);
  ok(slow.getMax() <= 10, `concurrency capped at 10 (max ${slow.getMax()})`);
  ok(elapsed < 1500, `60 x 50ms cards finish in ${elapsed}ms, not ~3000ms sequential`);
});

test('R-M01. overall timeout returns partial results with overall-timeout, never a failure', async () => {
  const slow = buildSlowFetch(30, 100);
  const res = await discoverAgents(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet', overallTimeoutMs: 50,
    checkAuthorization: async () => 'not_authorized' as const,
  });
  eq(res.agents.length, 30, 'agents still listed after the bound');
  eq(res.partial, true, 'partial flagged');
  ok(res.unavailable.includes('overall-timeout'), 'overall-timeout recorded');
});

test('R-M03. authorizationEnriched is false when every check throws, true when checks resolve', async () => {
  const slow = buildSlowFetch(3, 0);
  const failed = await discoverAgents(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
    checkAuthorization: async () => { throw new Error('pairing down'); },
  });
  eq(failed.authorizationEnriched, false, 'throwing checker -> not enriched');
  ok(failed.agents.every((a) => a.relationship.authorization === 'unavailable'), 'per-agent unavailable');
  const resolved = await discoverAgents(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
    checkAuthorization: async () => 'not_authorized' as const,
  });
  eq(resolved.authorizationEnriched, true, 'resolved checks -> enriched');
  const serverFailed = await discoverAgentsForOwner(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
    checkAuthorization: async () => { throw new Error('pairing down'); },
  });
  eq(serverFailed.authorizationEnriched, false, 'server: throwing checker -> not enriched');
  const serverNoChecker = await discoverAgentsForOwner(slow.fetchImpl as never, {
    owner: OWNER_3O2G, network: 'testnet',
  });
  eq(serverNoChecker.authorizationEnriched, false, 'server: no checker -> not enriched');
  ok(serverNoChecker.agents.every((a) => a.relationship.authorization === 'unknown'), 'server: unknown without a checker');
});

// ─── R-M02/R-L06: badge extension + badge-only split ──────────────────

const INDEXER_RECORD_363 = {
  token_id: 363, owner_account: OWNER_4GQP,
  agent_uri: 'https://example.com/agents/363/card.json',
  metadata_hash_hex: 'bb'.repeat(32), status: 'Active',
};

test('R-M02. merge records hasBadgeExtension: false without an extension, true with one, null unread', () => {
  const noExt = mergeDiscoveryRecords({
    network: 'testnet', records: [INDEXER_RECORD_363],
    cardInfoByToken: { 363: { name: null, tokenAddress: null } },
  });
  eq(noExt[0].hasBadgeExtension, false, 'card fetched, no extension');
  const withExt = mergeDiscoveryRecords({
    network: 'testnet', records: [INDEXER_RECORD_363],
    cardInfoByToken: { 363: { name: 'Agent 363', tokenAddress: 'JyP9Y3DNsuL1NMnVnq4JE' } },
  });
  eq(withExt[0].hasBadgeExtension, true, 'card carries a badge extension');
  const unread = mergeDiscoveryRecords({ network: 'testnet', records: [INDEXER_RECORD_363] });
  eq(unread[0].hasBadgeExtension, null, 'card unread -> unknown, never guessed');
  const serverNoExt = mergeServer({
    network: 'testnet', records: [INDEXER_RECORD_363],
    cardInfoByToken: { 363: { name: null, tokenAddress: null } },
  });
  eq(serverNoExt[0].hasBadgeExtension, false, 'server module agrees');
});

test('R-L06. badge-only rows are excluded from the owner-indexed list, kept in badgeOnly', () => {
  const badge9999 = {
    badge_valid: true, checks: { hash_matches_on_chain: true },
    on_chain: { owner_account: OWNER_4GQP, status: 'Active', metadata_hash_hex: 'cc'.repeat(32) },
    token_address: 'JyP9Y3DNsuL1NMnVnq4JE', agent_uri: 'https://example.com/agents/9999/card.json',
  };
  const merged = mergeDiscoveryRecords({
    network: 'testnet', records: [INDEXER_RECORD_363], badgeByToken: { 9999: badge9999 },
  });
  eq(merged.length, 2, 'merge still keeps both records');
  const split = splitDiscoveryLists(merged as never);
  eq(split.agents.length, 1, 'owner-indexed list has only the indexer row');
  eq(split.agents[0].tokenId, 363, 'owner-indexed row is 363');
  eq(split.badgeOnly.length, 1, 'badge-only list keeps 9999');
  eq(split.badgeOnly[0].tokenId, 9999, 'badge-only row is 9999');
  const serverSplit = splitServer(mergeServer({
    network: 'testnet', records: [INDEXER_RECORD_363], badgeByToken: { 9999: badge9999 },
  }) as never);
  eq(serverSplit.agents.length, 1, 'server module agrees on the split');
  eq(serverSplit.badgeOnly.length, 1, 'server module keeps the badge-only row');
});

// ─── Prototype HTML: R-M02 card render (sandbox) ───────────────────────

function extractFunctionSource(name: string): string {
  const fnStart = html.indexOf(`function ${name}(`);
  ok(fnStart >= 0, `function ${name} exists`);
  const start = html.slice(Math.max(0, fnStart - 6), fnStart) === 'async ' ? fnStart - 6 : fnStart;
  let depth = 0;
  for (let j = html.indexOf('{', fnStart); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

test('R-M02/R-L06. discovery card renders ENUMERATED (never DISCOVERED) + no-badge reason + badge-only note', () => {
  const renderSrc = extractFunctionSource('renderDiscoveryResults');
  const authSrc = extractFunctionSource('discoveryAuthBadge');
  const verifySrc = extractFunctionSource('discoveryVerifyBadge');
  const escSrc = extractFunctionSource('escapeHtml');
  const grid = { innerHTML: '' };
  const statusEl = { textContent: '' };
  const badgeOnlyEl = { hidden: true, textContent: '' };
  const doc = {
    getElementById: (id: string) => {
      if (id === 'agents-discovery-grid') return grid;
      if (id === 'agents-discovery-status') return statusEl;
      if (id === 'agents-badgeonly-note') return badgeOnlyEl;
      return null;
    },
  };
  const factory = new Function('document', 'escapeHtml', 'discoveryAuthBadge', 'discoveryVerifyBadge', `return (${renderSrc});`) as any;
  const escapeHtml = new Function(`return (${escSrc});`)() as (s: unknown) => string;
  const discoveryAuthBadge = new Function(`return (${authSrc});`)() as (s: string) => [string, string];
  const discoveryVerifyBadge = new Function(`return (${verifySrc});`)() as (s: string) => [string, string];
  const render = factory(doc, escapeHtml, discoveryAuthBadge, discoveryVerifyBadge);
  render({
    network: 'testnet', owner: OWNER_4GQP, partial: true, unavailable: ['badge-check'],
    authorizationEnriched: false,
    agents: [{
      tokenId: 363, tokenAddress: null, ownerAccount: OWNER_4GQP, operatorAccount: null, operatorKnown: false,
      agentUri: 'https://example.com/agents/363/card.json', agentWallet: null, status: 'Active',
      metadataHashHex: 'bb'.repeat(32), registeredAt: null, lastEventBlock: null,
      sources: ['registry-indexer'], verification: 'unverified', badgeValid: null, name: null,
      hasBadgeExtension: false,
      relationship: { isOwner: true, isOperator: false, authorization: 'not_authorized' },
    }],
    badgeOnly: [{
      tokenId: 9999, tokenAddress: 'JyP9Y3DNsuL1NMnVnq4JE', ownerAccount: OWNER_4GQP,
      sources: ['badge-check'], verification: 'verified',
    }],
  }, 'api-discovery');
  ok(grid.innerHTML.includes('ENUMERATED'), 'neutral ENUMERATED chip');
  notOk(grid.innerHTML.includes('>DISCOVERED<'), 'no DISCOVERED chip text');
  notOk(grid.innerHTML.includes('badge-live">DISCOVERED'), 'no badge-live DISCOVERED chip');
  ok(grid.innerHTML.includes('UNVERIFIED'), 'verification still UNVERIFIED');
  ok(grid.innerHTML.includes('no badge extension on the agent card'), 'structural reason line shown');
  eq(badgeOnlyEl.hidden, false, 'badge-only note shown');
  ok(badgeOnlyEl.textContent.includes('#9999'), 'badge-only note names the token');
  ok(badgeOnlyEl.textContent.includes('not part of the owner-indexed list'), 'badge-only note explains the split');
  ok(statusEl.textContent.includes('Discovery is owner-indexed'), 'status text states owner-indexed');
});

// ─── Prototype HTML: copy + structure ──────────────────────────────────

test('R-M05. My Agents heading is qualified as owner-indexed', () => {
  ok(html.includes('My Agents — owned by this wallet'), 'heading qualified');
  ok(html.includes('Discovery is owner-indexed: it lists agents owned by the connected wallet'), 'owner-indexed stated in the primary view');
});

test('R-M10. failure state exists and is distinct from the empty state', () => {
  ok(html.includes('id="agents-discovery-failure"'), 'failure element exists');
  ok(html.includes('Discovery failed — no agent data shown.'), 'failure text');
  ok(html.includes('return { ok: false, count: 0, error: disc.error }'), 'failed run returns ok:false, never a bare 0');
  ok(html.includes('if (emptyEl) emptyEl.hidden = !discovery.ok || discoveredCount !== 0;'), 'empty state hidden on failure');
});

test('R-M04. account change clears discovery results on every route', () => {
  ok(html.includes('function clearDiscoveryResults()'), 'clear helper exists');
  ok(html.includes('if (currentAccount !== lastDiscoveryOwnerAccount) {'), 'account-change detection in onStateChange');
  ok(html.includes('clearDiscoveryResults();'), 'onStateChange clears');
});

test('R-M11. provisioning gate is named explicitly in the UI', () => {
  ok(html.includes('Only the configured primary owner account can provision — the on-chain token-owner cannot provision.'), 'explicit gate text');
  ok(html.includes('provisioning is a signed action'), 'gate difference documented');
});

test('R-M15. Permissions form defaults equal the documented policy (1/10/100)', () => {
  ok(html.includes('id="perm-tx-limit" class="form-input" type="number" min="1" max="100000000" value="1"'), 'per-payment default 1');
  ok(html.includes('id="perm-daily-limit" class="form-input" type="number" min="1" max="100000000" value="10"'), 'daily default 10');
  ok(html.includes('id="perm-period-limit" class="form-input" type="number" min="1" max="100000000" value="100"'), 'period default 100');
  ok(html.includes('id="perm-period-seconds" class="form-input" type="number" min="60" max="31622400" value="604800"'), 'period length 7 days');
  ok(html.includes("setVal('perm-tx-limit', '1');"), 'no-permission path fills 1, not blank');
  ok(html.includes('Defaults match the documented bounded policy'), 'defaults labelled as the documented policy');
});

test('R-M16. no-session Permissions shows unknown — connect first, not the empty row', () => {
  ok(html.includes('Unknown — connect first. No policy data was loaded because there is no active owner session.'), 'unknown row text');
  ok(html.includes('if (tableBody) tableBody.innerHTML = permUnknownRow;'), 'no-session path uses the unknown row');
});

test('Claim #34. Revoke/Save consequences are stated in the UI copy', () => {
  ok(html.includes('Revoke disables the policy immediately and invalidates outstanding approvals'), 'revoke consequence');
  ok(html.includes('Save replaces the existing policy for the selected agent'), 'save consequence');
});

test('Claim #46. dashboard/analytics reload stats + chart on navigation', () => {
  const at = html.indexOf("if (baseRoute === 'dashboard' || baseRoute === 'analytics') {");
  ok(at >= 0, 'dashboard/analytics route branch exists');
  const block = html.slice(at, at + 500);
  ok(block.includes('loadRealStats();'), 'stats reload on navigation');
  ok(block.includes("renderAnalyticsChart('7D');"), 'chart reloads on navigation');
});

test('R-M07. role summary surfaces grant scope + expiry', () => {
  ok(html.includes("Scope: ' + escapeHtml(grantScope || 'provisioning + permissions') + '. Expires '"), 'role summary shows scope + expiry');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\nphase-5-6: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
