/**
 * Wallet-centric multi-agent discovery — unit tests for web/discovery.mjs.
 *
 * The 16-case matrix from docs/wallet-centric-discovery.md, exercised at
 * unit level with injected mock fetch (test/fixtures/wallet-discovery-
 * fixtures.mjs). Fully offline: no network, no chain, no signatures.
 * 1004/1500 are regression fixtures only — the module under test never
 * allowlists them (case 16 proves a brand-new token flows through).
 */

import { eq, ok, notOk } from './helpers.mjs';
import {
  discoverAgents,
  fetchAgentsByOwner,
  fetchBadgeCheck,
  fetchCardInfo,
  isPublicHttpsUrl,
  mergeDiscoveryRecords,
  classifyAgent,
  tokenAddressFromCard,
  networkNameForCaip2,
  indexerAgentsUrl,
  isValidAccountAddress,
  TESTNET_CAIP2,
  MAINNET_CAIP2,
} from '../web/discovery.mjs';
import {
  OWNER_3O2G,
  OWNER_4DWN,
  CARD_URL_1004,
  CARD_URL_1500,
  CARD_URL_9999,
  TOKEN_ADDRESS_1004,
  TOKEN_ADDRESS_1500,
  INDEXER_RECORD_1500,
  INDEXER_RECORD_1004,
  INDEXER_RECORD_9999,
  INDEXER_RECORD_7777,
  BADGE_CHECK_1500,
  BADGE_CHECK_1004,
  BADGE_CHECK_7777,
  CARD_1004,
  CARD_1500,
  CARD_NO_BADGE,
  buildMockFetch,
  buildAuthChecker,
} from './fixtures/wallet-discovery-fixtures.mjs';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const authBoth = buildAuthChecker({
  [`${OWNER_3O2G}:1500`]: 'authorized',
  [`${OWNER_4DWN}:1004`]: 'not_authorized',
});

// ─── URL / validation primitives ─────────────────────────────────────────

test('indexer URL uses owner (not owner_account) and an explicit network', () => {
  const url = indexerAgentsUrl(OWNER_3O2G, 'testnet', 500, 0);
  ok(url.includes(`owner=${encodeURIComponent(OWNER_3O2G)}`), 'owner param present');
  notOk(url.includes('owner_account'), 'no owner_account param (silently ignored by the indexer)');
  ok(url.includes('network=testnet'), 'network passed explicitly');
});

test('account validation accepts 50-char base58, rejects the rest', () => {
  ok(isValidAccountAddress(OWNER_3O2G), '3o2g… valid');
  ok(isValidAccountAddress(OWNER_4DWN), '4dWn… valid');
  notOk(isValidAccountAddress('3o2g'), 'short string rejected');
  notOk(isValidAccountAddress('0'.repeat(50)), '0 is not base58');
  notOk(isValidAccountAddress(''), 'empty rejected');
  notOk(isValidAccountAddress(null), 'null rejected');
});

test('networkNameForCaip2 maps only the pinned testnet/mainnet CAIP-2 ids', () => {
  eq(networkNameForCaip2(TESTNET_CAIP2), 'testnet', 'testnet CAIP-2 maps');
  eq(networkNameForCaip2(MAINNET_CAIP2), 'mainnet', 'mainnet CAIP-2 maps');
  eq(networkNameForCaip2('ccd:9dd9ca4d19e226f0e17a8b24c9e0a27c5d1d8e5a'), null, 'unknown CAIP-2 maps to null, never guessed');
  eq(networkNameForCaip2(''), null, 'empty maps to null');
});

test('tokenAddressFromCard parses the badge extension, null otherwise', () => {
  eq(tokenAddressFromCard(CARD_1004), TOKEN_ADDRESS_1004, '1004 card yields its token address');
  eq(tokenAddressFromCard(CARD_1500), TOKEN_ADDRESS_1500, '1500 card yields its token address');
  eq(tokenAddressFromCard(CARD_NO_BADGE), null, 'card without badge extension yields null');
  eq(tokenAddressFromCard({}), null, 'empty card yields null');
  eq(tokenAddressFromCard(null), null, 'null card yields null');
  eq(
    tokenAddressFromCard({ capabilities: { extensions: [{ params: { tokenAddress: 'not-a-caip2-address' } }] } }),
    null,
    'malformed tokenAddress yields null',
  );
});

// ─── The 16-case matrix ──────────────────────────────────────────────────

// (1) wallet with one agent
test('(1) wallet with one agent: 3o2g discovers exactly 1500', async () => {
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.ok, true, 'ok');
  eq(res.agents.length, 1, 'one agent');
  eq(res.agents[0].tokenId, 1500, 'token 1500');
  eq(res.agents[0].name, 'AgentTrust A2A Text Utility Agent', 'card name shown');
  eq(res.agents[0].tokenAddress, TOKEN_ADDRESS_1500, 'token address resolved from the card');
  eq(res.agents[0].verification, 'verified', 'badge-check verified');
  eq(res.agents[0].badgeValid, true, 'badge valid');
  eq(res.partial, false, 'not partial');
});

// (2) wallet with multiple agents
test('(2) wallet with multiple agents: 3o2g discovers 1500 + 9999', async () => {
  const res = await discoverAgents(buildMockFetch('multi'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents.length, 2, 'two agents');
  eq(res.agents.map((a) => a.tokenId).join(','), '1500,9999', 'sorted by token id');
  eq(res.agents[1].verification, 'unverified', '9999 unverified (no card, no badge)');
  ok(res.partial, 'partial: card/badge unavailable for 9999');
  ok(res.unavailable.includes('badge-check'), 'badge-check listed unavailable');
});

// (3) wallet with zero agents
test('(3) wallet with zero agents: empty list is ok, not an error', async () => {
  const res = await discoverAgents(buildMockFetch('empty'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.ok, true, 'ok');
  eq(res.agents.length, 0, 'zero agents');
  eq(res.partial, false, 'not partial — an empty registry answer is a real answer');
});

// (4) wallet as owner
test('(4) wallet as owner: 3o2g isOwner for 1500, not for 1004', async () => {
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents[0].relationship.isOwner, true, '3o2g owns 1500');
  const res4 = await discoverAgents(buildMockFetch('live'), { owner: OWNER_4DWN, network: 'testnet', checkAuthorization: authBoth });
  eq(res4.agents[0].relationship.isOwner, true, '4dWn owns 1004');
  eq(res4.agents[0].ownerAccount, OWNER_4DWN, 'on-chain owner is 4dWn, not the operator');
});

// (5) wallet as operator
test('(5) wallet as operator: 3o2g isOperator for 1500; 4dWn is not operator for 1004', async () => {
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents[0].relationship.isOperator, true, '3o2g operates 1500');
  eq(res.agents[0].operatorKnown, true, 'operator known for 1500');
  const res4 = await discoverAgents(buildMockFetch('live'), { owner: OWNER_4DWN, network: 'testnet', checkAuthorization: authBoth });
  eq(res4.agents[0].relationship.isOperator, false, '4dWn does not operate 1004');
  eq(res4.agents[0].operatorAccount, OWNER_3O2G, 'operator of 1004 is 3o2g, shown separately from owner');
  eq(res4.agents[0].operatorKnown, true, 'operator known for 1004');
});

// (6) wallet as authorized account
test('(6) wallet as authorized account: 3o2g authorized for 1500', async () => {
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents[0].relationship.authorization, 'authorized', 'authorized');
  eq(res.authorizationEnriched, true, 'enriched when a checker is supplied');
});

// (7) wallet finds an agent but is not authorized
test('(7) agent found but not authorized: 4dWn sees 1004 as NOT AUTHORIZED, still listed', async () => {
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_4DWN, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents.length, 1, 'agent still listed');
  eq(res.agents[0].relationship.authorization, 'not_authorized', 'not authorized');
  eq(res.agents[0].relationship.isOwner, true, 'ownership is independent of authorization');
});

// (8) wallet with a pending agent
test('(8) pending agent: checker returning pending flows through distinctly', async () => {
  const pending = buildAuthChecker({ [`${OWNER_3O2G}:1500`]: 'pending' });
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: pending });
  eq(res.agents[0].relationship.authorization, 'pending', 'pending, not authorized and not not_authorized');
});

// (9) network mismatch
test('(9) network mismatch: unknown network throws, never queries testnet as if it were the wallet network', async () => {
  let threw = null;
  try {
    await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'devnet' });
  } catch (e) {
    threw = e;
  }
  ok(threw && threw.message === 'invalid_network', 'invalid network rejected');
  // mainnet is accepted as a name (unit-level mapping only; no live mainnet wallet test in scope).
  const res = await discoverAgents(buildMockFetch('live'), { owner: OWNER_3O2G, network: 'mainnet', checkAuthorization: authBoth });
  eq(res.network, 'mainnet', 'mainnet name accepted');
});

// (10) wallet account changed
test('(10) account changed: same mock, second run shows the other wallet agents, no stale state', async () => {
  const fetchImpl = buildMockFetch('live');
  const first = await discoverAgents(fetchImpl, { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(first.agents[0].tokenId, 1500, 'first run: 1500');
  const second = await discoverAgents(fetchImpl, { owner: OWNER_4DWN, network: 'testnet', checkAuthorization: authBoth });
  eq(second.agents[0].tokenId, 1004, 'second run: 1004, not a stale 1500');
  eq(second.owner, OWNER_4DWN, 'owner field follows the new account');
});

// (11) refresh / relogin
test('(11) refresh/relogin: re-running discovery re-fetches and returns the same agents', async () => {
  const fetchImpl = buildMockFetch('live');
  const first = await discoverAgents(fetchImpl, { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  const callsAfterFirst = fetchImpl.calls.length;
  ok(callsAfterFirst > 0, 'first run fetched');
  const second = await discoverAgents(fetchImpl, { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  ok(fetchImpl.calls.length > callsAfterFirst, 'second run re-fetched (no stale cache in the module)');
  eq(second.agents[0].tokenId, first.agents[0].tokenId, 'same agent after refresh');
});

// (12) discovery service unavailable
test('(12) discovery service unavailable: indexer down throws discovery_unavailable', async () => {
  let threw = null;
  try {
    await discoverAgents(buildMockFetch('live', { indexerThrows: true }), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  } catch (e) {
    threw = e;
  }
  ok(threw && threw.message === 'discovery_unavailable', 'indexer failure is discovery_unavailable, not an empty list');
});

// (13) partial discovery results
test('(13) partial results: badge-check down for 1500 keeps the agent, marks unverified + partial', async () => {
  const res = await discoverAgents(buildMockFetch('live', { badgeFailsFor: new Set([TOKEN_ADDRESS_1500]) }), {
    owner: OWNER_3O2G,
    network: 'testnet',
    checkAuthorization: authBoth,
  });
  eq(res.agents.length, 1, 'agent still shown');
  eq(res.agents[0].verification, 'unverified', 'unverified, never rejected on unavailability');
  eq(res.partial, true, 'partial');
  ok(res.unavailable.includes('badge-check'), 'badge-check listed unavailable');
});

// (14) duplicate registry / on-chain records
test('(14) duplicates: indexer returning 1500 twice merges to one record', async () => {
  const res = await discoverAgents(buildMockFetch('duplicate'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  eq(res.agents.length, 1, 'one merged agent');
  eq(res.agents[0].sources.join(','), 'registry-indexer,badge-check', 'sources unioned');
  eq(res.agents[0].verification, 'verified', 'merged record still verified');
});

// (15) agent ID unknown to the frontend
test('(15) unknown agent id: 9999 is shown with operator UNKNOWN, never inferred', async () => {
  const res = await discoverAgents(buildMockFetch('multi'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  const unknown = res.agents.find((a) => a.tokenId === 9999);
  ok(unknown, '9999 listed');
  eq(unknown.operatorKnown, false, 'operator unknown for 9999');
  eq(unknown.operatorAccount, null, 'no operator invented');
  eq(unknown.relationship.isOperator, false, 'isOperator false, not guessed');
  eq(unknown.relationship.isOwner, true, 'isOwner still true from the on-chain record');
  eq(unknown.relationship.authorization, 'not_authorized', 'authorization still checked per token');
});

// (16) a new agent added with NO frontend code change
test('(16) new agent, no frontend change: 7777 flows through end to end', async () => {
  const res = await discoverAgents(buildMockFetch('new-agent'), { owner: OWNER_3O2G, network: 'testnet', checkAuthorization: authBoth });
  const fresh = res.agents.find((a) => a.tokenId === 7777);
  ok(fresh, '7777 discovered without any code mentioning 7777');
  eq(fresh.name, 'Brand New Agent', 'card name read');
  eq(fresh.verification, 'verified', 'badge-check verified for the new agent');
  eq(fresh.operatorKnown, false, 'operator honestly unknown for the new agent');
});

// ─── Merge / classify contract ───────────────────────────────────────────

test('merge: badge-check wins for owner/status/hash, indexer wins for registeredAt/agentWallet', () => {
  const merged = mergeDiscoveryRecords({
    network: 'testnet',
    records: [INDEXER_RECORD_1500],
    badgeByToken: { 1500: BADGE_CHECK_1500 },
    cardInfoByToken: { 1500: { name: 'AgentTrust A2A Text Utility Agent', tokenAddress: TOKEN_ADDRESS_1500 } },
  });
  eq(merged.length, 1, 'one record');
  eq(merged[0].ownerAccount, OWNER_3O2G, 'owner from badge on-chain');
  eq(merged[0].registeredAt, '2026-11-25T05:12:01.593+00:00', 'registeredAt from indexer');
  eq(merged[0].agentWallet, '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe', 'agentWallet from indexer');
  eq(merged[0].verification, 'verified', 'verified');
  eq(merged[0].name, 'AgentTrust A2A Text Utility Agent', 'name from card');
});

test('merge: badge-check for a token the indexer missed is still included', () => {
  const merged = mergeDiscoveryRecords({
    network: 'testnet',
    records: [],
    badgeByToken: { 1004: BADGE_CHECK_1004 },
    cardInfoByToken: {},
  });
  eq(merged.length, 1, 'badge-only record included');
  eq(merged[0].tokenId, 1004, 'token 1004');
  eq(merged[0].sources.join(','), 'badge-check', 'sources honest');
  eq(merged[0].verification, 'verified', 'verified from badge alone');
});

test('merge: badge_valid false is rejected, not unverified', () => {
  const rejected = { ...BADGE_CHECK_1500, badge_valid: false, checks: { ...BADGE_CHECK_1500.checks, hash_matches_on_chain: false } };
  const merged = mergeDiscoveryRecords({ network: 'testnet', records: [INDEXER_RECORD_1500], badgeByToken: { 1500: rejected } });
  eq(merged[0].verification, 'rejected', 'contradiction is rejected');
  eq(merged[0].badgeValid, false, 'badgeValid false');
});

test('classify: no authorization checker yields unknown, never a guess', async () => {
  const [agent] = mergeDiscoveryRecords({ network: 'testnet', records: [INDEXER_RECORD_1500], badgeByToken: { 1500: BADGE_CHECK_1500 } });
  const classified = await classifyAgent(agent, { owner: OWNER_3O2G });
  eq(classified.relationship.authorization, 'unknown', 'unknown without a checker');
});

test('classify: throwing authorization checker yields unavailable, never not_authorized', async () => {
  const [agent] = mergeDiscoveryRecords({ network: 'testnet', records: [INDEXER_RECORD_1500], badgeByToken: { 1500: BADGE_CHECK_1500 } });
  const classified = await classifyAgent(agent, {
    owner: OWNER_3O2G,
    checkAuthorization: async () => {
      throw new Error('pairing down');
    },
  });
  eq(classified.relationship.authorization, 'unavailable', 'unavailable on checker failure');
});

test('classify: garbage authorization value yields unknown', async () => {
  const [agent] = mergeDiscoveryRecords({ network: 'testnet', records: [INDEXER_RECORD_1500], badgeByToken: { 1500: BADGE_CHECK_1500 } });
  const classified = await classifyAgent(agent, { owner: OWNER_3O2G, checkAuthorization: async () => 'maybe' });
  eq(classified.relationship.authorization, 'unknown', 'unknown on garbage value');
});

test('fetchAgentsByOwner rejects an invalid owner before any fetch', async () => {
  const fetchImpl = buildMockFetch('live');
  let threw = null;
  try {
    await fetchAgentsByOwner(fetchImpl, { owner: 'not-an-account', network: 'testnet' });
  } catch (e) {
    threw = e;
  }
  ok(threw && threw.message === 'invalid_owner_account', 'invalid owner rejected');
  eq(fetchImpl.calls.length, 0, 'no request was made');
});

test('fetchBadgeCheck returns null on non-200, never throws', async () => {
  const res = await fetchBadgeCheck(buildMockFetch('live'), 'JyP9NoSuchToken');
  eq(res, null, 'null on 404');
});

test('fetchCardInfo returns name + tokenAddress from the card', async () => {
  const info = await fetchCardInfo(buildMockFetch('live'), CARD_URL_1004);
  eq(info.name, 'AgentTrust Gateway', 'name');
  eq(info.tokenAddress, TOKEN_ADDRESS_1004, 'token address');
  const missing = await fetchCardInfo(buildMockFetch('live'), CARD_URL_9999);
  eq(missing, null, 'unreachable card yields null');
});

test('fetchCardInfo never fetches a loopback/private card URL (SSRF guard)', async () => {
  const fetchImpl = buildMockFetch('live');
  const callsBefore = fetchImpl.calls.length;
  eq(await fetchCardInfo(fetchImpl, 'http://127.0.0.1:4518/api/config'), null, 'loopback card yields null');
  eq(await fetchCardInfo(fetchImpl, 'http://10.0.0.5/card.json'), null, 'private card yields null');
  eq(await fetchCardInfo(fetchImpl, 'http://api.sabokun.my.id/agenttrust/.well-known/agent-card.json'), null, 'plain http card yields null');
  eq(fetchImpl.calls.length, callsBefore, 'no request was made for any of them');
  ok(isPublicHttpsUrl('https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json'), 'public https card allowed');
});

test('discoverAgents rejects an invalid owner before any fetch', async () => {
  const fetchImpl = buildMockFetch('live');
  let threw = null;
  try {
    await discoverAgents(fetchImpl, { owner: 'bad', network: 'testnet' });
  } catch (e) {
    threw = e;
  }
  ok(threw && threw.message === 'invalid_owner_account', 'invalid owner rejected');
  eq(fetchImpl.calls.length, 0, 'no request was made');
});

// ─── runner ──────────────────────────────────────────────────────────────

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${e.message}`);
  }
}
console.log(`\nwallet-discovery: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
