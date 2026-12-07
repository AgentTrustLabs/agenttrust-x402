/**
 * Unified agent registry, status and activity aggregation (PR3).
 *
 * Pins the ONE owner-scoped agent contract:
 *   GET /api/agents[?agentId=]       GET /api/activity/recent
 *
 * Status is five separate channels + a derived display state, never one
 * misleading ACTIVE flag: a registered, funded agent with no runtime
 * evidence is FUNDED, never ONLINE. Two synthetic owners, two agents,
 * real HTTP routes. Offline: fixtures only.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager, InMemoryPermissionBackend } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { deriveAgentStatus, registryStatusOf, verificationStatusOf } from '../src/pairing/agentStatus.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_B = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_A = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SENDER_B = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const AGENT_A = '1004';
const AGENT_B = '9002';

function walletRecord(walletId: string, owner: string, agentId: string, sender: string, funding: 'funded' | 'unfunded' = 'funded'): WalletRecord {
  return {
    walletId, agentId, ownerWalletAddress: owner, network: CAIP2, genesisHash: GENESIS,
    accountAddress: sender, signingPublicKeyHex: 'aa'.repeat(32), status: 'active',
    fundingStatus: funding, balanceMicroCcd: '1000', createdAt: 1700000000, updatedAt: 1700000000,
    deploymentStatus: 'step1_deployed', recoveryCredentialStatus: 'installed', credentialIndex: 1,
    threshold: 1, pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32),
    agentCredentialId: null, recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

interface Stack {
  dir: string;
  port: number;
  tokenA: string;
  tokenB: string;
  perms: PermissionManager;
  activityBackend: InMemoryPermissionBackend;
  close: () => Promise<void>;
}

async function buildStack(opts: { registryStatus?: Record<string, string>; verifyFails?: Set<string> } = {}): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'unified-agents-'));
  const store = new PairingStore({});
  const activityBackend = new InMemoryPermissionBackend();
  const perms = new PermissionManager({ backend: activityBackend });
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_a', OWNER_A, AGENT_A, SENDER_A), 'created', 'test');
  walletStore.save(walletRecord('w_b', OWNER_B, AGENT_B, SENDER_B, 'unfunded'), 'created', 'test');
  const sessions = new SessionManager();
  const tokenA = sessions.createSession({ walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, pairingId: 'pa' }).token;
  const tokenB = sessions.createSession({ walletAddress: OWNER_B, agentId: AGENT_B, network: CAIP2, pairingId: 'pb' }).token;
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
    findByAgent: (a: string, n: string) => walletStore.findByAgent(a, n),
  } as never;
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER_A },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async (agentId: string) => {
      if (opts.verifyFails?.has(agentId)) return { trusted: false, verdict: 'REJECTED', reason: 'card_hash_mismatch' } as never;
      return { trusted: true, verdict: 'TRUSTED' } as never;
    },
    permissions: perms,
    walletManager,
    provisioning,
    resolveAgentOwner: async (agentId: string) => ({
      ok: true as const,
      ownerAccount: agentId === AGENT_A ? OWNER_A : OWNER_B,
      agentWallet: null,
      status: opts.registryStatus?.[agentId] ?? 'Active',
      metadataHashHex: null,
      agentUri: null,
    }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, tokenA, tokenB, perms, activityBackend,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function get(s: Stack, path: string, token?: string) {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    headers: token === undefined ? undefined : { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('01. status model: registered + funded + no runtime is never ONLINE', () => {
  const view = deriveAgentStatus({
    registry: { status: 'Active' },
    verification: { trusted: true, verdict: 'TRUSTED' },
    wallet: { status: 'active', fundingStatus: 'funded' },
  });
  eq(view.registryStatus, 'active', 'registry active');
  eq(view.verificationStatus, 'verified', 'verified');
  eq(view.walletStatus, 'provisioned', 'wallet provisioned');
  eq(view.fundingStatus, 'funded', 'funded');
  eq(view.runtimeStatus, 'not_registered', 'runtime never claimed');
  eq(view.overallStatus, 'FUNDED', 'funded display state');
  ok(!JSON.stringify(view).includes('ONLINE'), 'no ONLINE anywhere');
  ok(!JSON.stringify(view).includes('ACTIVE'), 'no ACTIVE flag');
  ok(view.reasons.some((r) => r.includes('runtime not registered')), 'reason states no liveness evidence');
});

test('02. status model: unknown inputs stay unknown; revoked and unverified win', () => {
  const bare = deriveAgentStatus({ registry: null, verification: null, wallet: null });
  eq(bare.registryStatus, 'unknown', 'registry unknown');
  eq(bare.verificationStatus, 'unknown', 'verification unknown');
  eq(bare.walletStatus, 'unknown', 'wallet unknown');
  eq(bare.fundingStatus, 'unknown', 'funding unknown');
  eq(bare.overallStatus, 'MISSING', 'nothing known');
  const revoked = deriveAgentStatus({ registry: { status: 'Revoked' }, verification: { trusted: true, verdict: 'TRUSTED' }, wallet: null });
  eq(revoked.overallStatus, 'REVOKED', 'revoked wins');
  const unverified = deriveAgentStatus({ registry: { status: 'Active' }, verification: { trusted: false, verdict: 'REJECTED' }, wallet: null });
  eq(unverified.overallStatus, 'UNVERIFIED', 'verification failure reflected');
  const registered = deriveAgentStatus({ registry: { status: 'Active' }, verification: { trusted: true, verdict: 'TRUSTED' }, wallet: null });
  eq(registered.overallStatus, 'REGISTERED', 'registered without wallet');
  eq(registryStatusOf('active'), 'active', 'case-insensitive');
  eq(registryStatusOf('weird'), 'unknown', 'unknown string stays unknown');
  eq(verificationStatusOf({ trusted: false, verdict: 'INCONCLUSIVE' }), 'inconclusive', 'inconclusive mapped');
});

test('03. /api/agents: no session is 401; invalid session is 401', async () => {
  const s = await buildStack();
  try {
    const anon = await get(s, '/api/agents');
    eq(anon.status, 401, 'no session');
    const bad = await get(s, '/api/agents', 'garbage');
    eq(bad.status, 401, 'invalid session');
  } finally { await s.close(); }
});

test('04. /api/agents: owner A sees only A agents; B only B; cross-owner refused', async () => {
  const s = await buildStack();
  try {
    const a = await get(s, '/api/agents', s.tokenA);
    eq(a.status, 200, 'A list');
    eq(a.body.ownerWalletAddress, OWNER_A, 'A owner from session');
    eq((a.body.agents as any[]).map((x) => x.agentId).join(','), AGENT_A, 'A sees only agent A');
    eq(a.body.agents[0].walletId, 'w_a', 'A wallet joined');
    eq(a.body.selectedAgentId, AGENT_A, 'selected = session agent, no default lookup');
    const b = await get(s, '/api/agents', s.tokenB);
    eq(b.body.ownerWalletAddress, OWNER_B, 'B owner');
    eq((b.body.agents as any[]).map((x) => x.agentId).join(','), AGENT_B, 'B sees only agent B');
    const cross = await get(s, `/api/agents?agentId=${AGENT_B}`, s.tokenA);
    eq(cross.status, 404, 'A asking B agent');
    eq(cross.body.error, 'agent_not_found', 'no existence oracle');
    const ghost = await get(s, '/api/agents?agentId=777777', s.tokenA);
    eq(ghost.status, 404, 'unknown agent');
    eq(JSON.stringify(cross.body), JSON.stringify(ghost.body), 'identical bodies');
    const invalid = await get(s, '/api/agents?agentId=agent-x', s.tokenA);
    eq(invalid.status, 400, 'malformed agent id');
  } finally { await s.close(); }
});

test('05. /api/agents: funded wallet without runtime evidence is not ONLINE', async () => {
  const s = await buildStack();
  try {
    const a = await get(s, '/api/agents', s.tokenA);
    const st = a.body.agents[0].status;
    eq(st.runtimeStatus, 'not_registered', 'runtime not registered');
    eq(st.overallStatus, 'FUNDED', 'funded, not online');
    const b = await get(s, '/api/agents', s.tokenB);
    eq(b.body.agents[0].status.fundingStatus, 'unfunded', 'B unfunded from record');
    eq(b.body.agents[0].status.overallStatus, 'PROVISIONED', 'provisioned, not online');
  } finally { await s.close(); }
});

test('06. /api/agents: verification failure and revoked registry reflected accurately', async () => {
  const s = await buildStack({ registryStatus: { [AGENT_A]: 'Revoked' }, verifyFails: new Set([AGENT_A]) });
  try {
    const a = await get(s, '/api/agents', s.tokenA);
    eq(a.body.agents[0].status.registryStatus, 'revoked', 'revoked registry');
    eq(a.body.agents[0].status.overallStatus, 'REVOKED', 'revoked wins');
    const s2 = await buildStack({ verifyFails: new Set([AGENT_A]) });
    try {
      const a2 = await get(s2, '/api/agents', s2.tokenA);
      eq(a2.body.agents[0].status.verificationStatus, 'rejected', 'verification failure');
      eq(a2.body.agents[0].status.overallStatus, 'UNVERIFIED', 'unverified displayed');
    } finally { await s2.close(); }
  } finally { await s.close(); }
});

test('07. /api/activity/recent: owner-scoped, no cross-owner rows, session agent bound', async () => {
  const s = await buildStack();
  try {
    s.activityBackend.logActivity({ at: 1700000100, kind: 'permission_granted', walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, detail: 'policy=bounded_auto' });
    s.activityBackend.logActivity({ at: 1700000200, kind: 'payment_reserved', walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, detail: 'amount=1 reservation=r1' });
    s.activityBackend.logActivity({ at: 1700000300, kind: 'payment_finalized', walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, detail: 'amount=1' });
    s.activityBackend.logActivity({ at: 1700000400, kind: 'permission_granted', walletAddress: OWNER_B, agentId: AGENT_B, network: CAIP2, detail: 'policy=bounded_auto' });
    const anon = await get(s, '/api/activity/recent');
    eq(anon.status, 401, 'no session');
    const a = await get(s, '/api/activity/recent', s.tokenA);
    eq(a.status, 200, 'A activity');
    const events = a.body.events as any[];
    ok(events.length >= 3, 'A rows present');
    for (const e of events) {
      ok(e.agentId === AGENT_A || e.agentId === 'undefined', 'only A agent rows');
    }
    ok(!events.some((e) => e.detail === 'policy=bounded_auto' && e.at === 1700000400), 'B row never leaks');
    const reserved = events.find((e) => e.kind === 'payment_reserved');
    const finalized = events.find((e) => e.kind === 'payment_finalized');
    eq(reserved.settled, false, 'reserved is not settled');
    eq(finalized.settled, true, 'finalized is settled');
    ok(Array.isArray(a.body.limitations), 'limitations reported, not an empty-success claim');
    const foreignOwner = await get(s, `/api/activity/recent?wallet=${OWNER_B}`, s.tokenA);
    eq(foreignOwner.status, 403, 'foreign owner hint');
    const foreignAgent = await get(s, `/api/activity/recent?agentId=${AGENT_B}`, s.tokenA);
    eq(foreignAgent.status, 403, 'foreign agent hint');
  } finally { await s.close(); }
});

test('08. /api/activity/recent: duplicates from two sources are shown once', async () => {
  const s = await buildStack();
  try {
    s.activityBackend.logActivity({ at: 1700000500, kind: 'permission_granted', walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, detail: 'policy=bounded_auto' });
    const first = await get(s, '/api/activity/recent', s.tokenA);
    const keys = (first.body.events as any[]).map((e) => `${e.kind}|${e.at}|${e.agentId}|${e.detail}`);
    eq(new Set(keys).size, keys.length, 'no duplicate logical events');
  } finally { await s.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`unified-agent-registry: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
