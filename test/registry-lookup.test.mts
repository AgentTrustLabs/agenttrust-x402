/**
 * Authoritative CIS-8004 registry lookup: identity, revocation, cache
 * freshness, and failure semantics. The reader is a fixture (no live node in
 * tests); every case is about what the service is allowed to conclude.
 */

import { eq, ok } from './helpers.mjs';
import {
  RegistryLookupService, InMemoryRegistryCache, CIS8004_CONTRACT, TESTNET_CAIP2,
  type RegistryAgentRecord,
} from '../src/a2a/registryLookup.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

function record(over: Partial<RegistryAgentRecord> = {}): RegistryAgentRecord {
  return {
    token_id: 1004, owner_account: OWNER, agent_uri: 'https://agents.example/1004/card.json',
    metadata_hash_hex: 'ab'.repeat(32), status: 'Active', ...over,
  };
}

function service(over: Partial<ConstructorParameters<typeof RegistryLookupService>[0]> = {}) {
  let clock = 1_800_000_000;
  const cache = new InMemoryRegistryCache();
  const svc = new RegistryLookupService({
    readAgent: async () => record(),
    cache,
    nowSeconds: () => clock,
    ...over,
  });
  return { svc, cache, setClock: (v: number) => { clock = v; }, advance: (s: number) => { clock += s; } };
}

test('12. an existing active token is verified (active, owner present)', async () => {
  const { svc } = service();
  const out = await svc.lookup('1004');
  eq(out.status, 'active', 'active');
  eq(out.ownerAccount, OWNER, 'owner reported');
  eq(out.stale, false, 'fresh');
});

test('13. an unknown token is never registry-active', async () => {
  const { svc } = service({ readAgent: async () => null });
  const out = await svc.lookup('999999');
  eq(out.status, 'not_found', 'not found');
  eq(out.ownerAccount, null, 'no owner invented');
});

test('14. a non-token agent id is refused', async () => {
  const { svc } = service();
  eq((await svc.lookup('ext-agent-1')).status, 'not_found', 'external ids are not registry tokens');
  eq((await svc.lookup('0')).status, 'not_found', 'zero is not a token');
});

test('15. wrong network is rejected', async () => {
  const { svc } = service({ readAgent: async () => record({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' }) });
  const out = await svc.lookup('1004');
  eq(out.status, 'unavailable', 'a Mainnet record is not accepted as Testnet evidence');
  ok(out.reason.includes('network mismatch'), 'reason names it: ' + out.reason);
  eq(out.ownerAccount, null, 'no owner from a mismatched record');
});

test('16. wrong contract is rejected', async () => {
  const { svc } = service({ readAgent: async () => record({ contract: '12801.0' }) });
  const out = await svc.lookup('1004');
  eq(out.status, 'unavailable', 'another contract is not this registry');
  ok(out.reason.includes('contract mismatch'), 'reason: ' + out.reason);
  const right = service({ readAgent: async () => record({ contract: CIS8004_CONTRACT, network: TESTNET_CAIP2 }) });
  eq((await right.svc.lookup('1004')).status, 'active', 'the expected contract/network is accepted');
});

test('17. metadata hash mismatch is detected', () => {
  const rec = record({ metadata_hash_hex: 'ab'.repeat(32) });
  eq(RegistryLookupService.metadataHashMatches(rec, 'ab'.repeat(32)), true, 'match');
  eq(RegistryLookupService.metadataHashMatches(rec, 'cd'.repeat(32)), false, 'mismatch');
  eq(RegistryLookupService.metadataHashMatches(rec, null), null, 'no card hash → unknown, never true');
  eq(RegistryLookupService.metadataHashMatches(null, 'ab'.repeat(32)), null, 'no record → unknown');
});

test('18. a revoked token is not active', async () => {
  const { svc } = service({ readAgent: async () => record({ status: 'Revoked' }) });
  const out = await svc.lookup('1004');
  eq(out.status, 'revoked', 'revoked');
  eq(out.ownerAccount, null, 'a revoked token yields no owner for trust');
});

test('18b. an unknown status string is not active', async () => {
  const { svc } = service({ readAgent: async () => record({ status: 'Frozen' }) });
  eq((await svc.lookup('1004')).status, 'unavailable', 'unknown status is never active');
});

test('19. RPC/chain unavailable yields UNKNOWN, never ACTIVE', async () => {
  const { svc } = service({ readAgent: async () => { throw new Error('node unreachable'); } });
  const out = await svc.lookup('1004');
  eq(out.status, 'unavailable', 'unavailable');
  eq(out.ownerAccount, null, 'no owner');
  ok(out.reason.includes('node unreachable'), 'reason preserved');
});

test('20. a stale cache never hides a revocation', async () => {
  let status = 'Active';
  const { svc, advance } = service({ readAgent: async () => record({ status }) });
  eq((await svc.lookup('1004')).status, 'active', 'first read active (cached)');
  status = 'Revoked';
  // Within TTL: the cache serves the fresh entry (documented, bounded staleness).
  eq((await svc.lookup('1004')).status, 'active', 'within TTL the fresh cache is served');
  advance(61);
  // After TTL with a FAILING registry: the stale entry must not be reported active.
  let down = false;
  const failing = service({ readAgent: async () => { if (down) throw new Error('registry down'); return record(); } });
  eq((await failing.svc.lookup('1004')).status, 'active', 'populated while the registry is up');
  down = true;
  failing.advance(61);
  const out = await failing.svc.lookup('1004');
  eq(out.status, 'unavailable', 'failed refresh is unavailable');
  eq(out.ownerAccount, null, 'the stale owner is never reported as active');
  eq(out.stale, true, 'staleness is explicit');
  // After TTL with a working registry: the revocation is seen.
  eq((await svc.lookup('1004')).status, 'revoked', 'expired cache re-reads the registry and sees the revocation');
});

test('20b. cache entries carry source, timestamp and expiry', async () => {
  const { svc, cache } = service();
  await svc.lookup('1004');
  const entry = cache.get('1004')!;
  ok(entry.source.includes('CIS-8004'), 'source recorded');
  ok(entry.fetchedAt > 0 && entry.expiresAt > entry.fetchedAt, 'timestamp + expiry');
});

test('20d. a metadata hash mismatch rejects the card in the verification pipeline', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { keyIdForPublicKey, signAgentCard } = await import('../src/a2a/cardSignature.js');
  const { verifyExternalAgentCard } = await import('../src/a2a/identityVerification.js');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const kid = keyIdForPublicKey(publicKey);
  const card = {
    name: 'A', description: 'd', version: '1.0.0',
    supportedInterfaces: [{ url: 'https://a.example/a2a/agents/1004', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: [{ id: 'echo', name: 'E', description: 'e', tags: ['t'] }],
  };
  const now = 1_800_000_000;
  const signed = signAgentCard(card, { agentId: '1004', network: TESTNET_CAIP2, keyId: kid, privateKey, issuedAt: now, expiresAt: now + 600 }).card;
  const cardBody = JSON.stringify(signed);
  const goodHash = (await import('node:crypto')).createHash('sha256').update(cardBody).digest('hex');
  const base = {
    cardUrl: 'https://a.example/a2a/agents/1004/.well-known/agent-card.json',
    expectedAgentId: '1004', network: TESTNET_CAIP2, nowSeconds: now + 10,
    resolveKey: (k: string) => (k === kid ? { ok: true as const, publicKey } : { ok: false as const, reason: 'key_not_found' as const }),
    fetchDocument: async (url: string) => ({ ok: true as const, body: url === 'https://a.example/registered-card.json' ? cardBody : cardBody }),
    registryLookupAsync: async () => ({ status: 'active' as const, ownerAccount: OWNER, agentUri: 'https://a.example/registered-card.json', metadataHashHex: goodHash }),
  };
  const accepted = await verifyExternalAgentCard(base);
  eq(accepted.status, 'TRUSTED', 'matching metadata hash + owner → trusted: ' + JSON.stringify(accepted.reasons));
  const mismatched = await verifyExternalAgentCard({ ...base, registryLookupAsync: async () => ({ status: 'active' as const, ownerAccount: OWNER, agentUri: 'https://a.example/registered-card.json', metadataHashHex: 'cd'.repeat(32) }) });
  eq(mismatched.status, 'REJECTED', 'metadata hash mismatch is rejected');
  ok(mismatched.reasons.some((r) => r.includes('metadata hash mismatch')), 'reason names it');
});

test('20c. concurrent lookups do not corrupt the cache (one record per token)', async () => {
  const { svc, cache } = service();
  await Promise.all([svc.lookup('1004'), svc.lookup('1004'), svc.lookup('1004')]);
  const entry = cache.get('1004')!;
  eq(entry.tokenId, '1004', 'single consistent entry');
  eq(entry.record?.status, 'Active', 'record intact');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`registry-lookup: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
