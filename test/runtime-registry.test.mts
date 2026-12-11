/**
 * Agent runtime registry: registration, heartbeat security, lease model.
 *
 * Two layers are pinned:
 *   1. RuntimeRegistry (real SQLite state DB in a temp dir) — persistence,
 *      sequence/replay rules, lease expiry, aggregation, restart recovery.
 *   2. Control-plane HTTP routes (real pairing handler) — enrolment proof,
 *      per-runtime credentials, owner-scoped views, /api/agents integration.
 * Synthetic identities only. No signing, no wallet, no chain.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { RuntimeRegistry } from '../src/pairing/runtimeRegistry.js';
import { SqliteRuntimeBackend } from '../src/pairing/runtimeSqlite.js';
import { mintRuntimeCredential, parseRuntimeBearer, runtimeSecretMatches, hashRuntimeSecret } from '../src/pairing/runtimeAuth.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_B = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A = '1004';
const AGENT_B = '9002';
const ENROLMENT = 'operator-enrolment-proof-for-tests';

function walletRecord(walletId: string, owner: string, agentId: string): WalletRecord {
  return {
    walletId, agentId, ownerWalletAddress: owner, network: CAIP2, genesisHash: GENESIS,
    accountAddress: null, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'unfunded',
    balanceMicroCcd: null, createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed', credentialIndex: null, threshold: null,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

interface Ctl {
  dir: string;
  port: number;
  tokenA: string;
  tokenB: string;
  registry: RuntimeRegistry;
  registryStatus: Record<string, string>;
  close: () => Promise<void>;
  reopen: () => void;
}

async function buildControlPlane(opts: { enrolment?: string } = {}): Promise<Ctl> {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-ctl-'));
  const dbPath = join(dir, 'state.db');
  const state = { registryStatus: { [AGENT_A]: 'Active', [AGENT_B]: 'Active' } as Record<string, string>, ownerA: OWNER_A as string, ownerB: OWNER_B as string };
  let backend = new SqliteRuntimeBackend(dbPath);
  let registry = new RuntimeRegistry(backend, { now: () => Date.now(), leaseSeconds: 30 });
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_a', OWNER_A, AGENT_A), 'created', 'test');
  walletStore.save(walletRecord('w_b', OWNER_B, AGENT_B), 'created', 'test');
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
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: perms,
    walletManager,
    provisioning,
    runtimeRegistry: registry,
    ...(opts.enrolment !== undefined ? { runtimeEnrolmentToken: opts.enrolment } : {}),
    resolveAgentOwner: async (agentId: string) =>
      state.registryStatus[agentId] === undefined
        ? ({ ok: false as const, reason: 'agent_not_found' })
        : ({ ok: true as const, ownerAccount: agentId === AGENT_A ? state.ownerA : state.ownerB, agentWallet: null, status: state.registryStatus[agentId], metadataHashHex: null, agentUri: null }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, tokenA, tokenB,
    get registry() { return registry; },
    get registryStatus() { return state.registryStatus; },
    reopen() {
      backend = new SqliteRuntimeBackend(dbPath);
      registry = new RuntimeRegistry(backend, { now: () => Date.now(), leaseSeconds: 30 });
    },
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close();
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  } as Ctl;
}

async function http(c: Ctl, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${c.port}${path}`, {
    method,
    headers: Object.keys(h).length ? h : undefined,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function registration(agentId: string, over: Record<string, unknown> = {}) {
  return {
    agentId, runtimeVersion: '0.1.0', protocolVersion: '1', network: CAIP2,
    capabilities: ['heartbeat'], startedAt: 1700000000, ...over,
  };
}

test('01. valid registration issues a credential; unknown/revoked agents fail closed', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const ok1 = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(ok1.status, 200, 'valid registration: ' + JSON.stringify(ok1.body));
    ok(String(ok1.body.credential).startsWith(ok1.body.runtimeId + '.'), 'credential shape id.secret');
    ok(!JSON.stringify(ok1.body).includes('secretHash'), 'no stored hash in response');
    const parsed = parseRuntimeBearer('Bearer ' + ok1.body.credential);
    ok(parsed !== null, 'credential parses');
    ok(parsed !== null && runtimeSecretMatches(parsed.secret, c.registry.get(ok1.body.runtimeId)!.secretHash), 'stored hash matches');

    const unknown = await http(c, 'POST', '/api/runtime/register', registration('777777'), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(unknown.status, 404, 'unknown agent rejected');
    c.registryStatus[AGENT_A] = 'Revoked';
    const revoked = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(revoked.status, 403, 'revoked agent rejected');
    eq(revoked.body.error, 'agent_revoked', 'explicit reason');
    const noAgent = await http(c, 'POST', '/api/runtime/register', registration(''), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(noAgent.status, 400, 'explicit agent id required');
    const noEnrolment = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A));
    eq(noEnrolment.status, 401, 'unauthorized runtime rejected');
  } finally { await c.close(); }
});

test('02. multiple runtime instances per agent; duplicate runtime id is deterministic', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const r1 = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    const r2 = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(r1.status, 200, 'first instance');
    eq(r2.status, 200, 'second instance');
    ok(r1.body.runtimeId !== r2.body.runtimeId, 'distinct runtime ids');
    eq(c.registry.listForAgent(AGENT_A).length, 2, 'two instances stored');
    // Re-register with the SAME runtime id: same identity, no new credential.
    const again = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A, { runtimeId: r1.body.runtimeId }), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(again.status, 200, 'reconnect');
    eq(again.body.runtimeId, r1.body.runtimeId, 'same runtime id');
    eq(again.body.credential, null, 'no new credential on reconnect');
    eq(c.registry.listForAgent(AGENT_A).length, 2, 'no duplicate row');
    // Same id for another agent is a conflict, not a silent takeover.
    const conflict = await http(c, 'POST', '/api/runtime/register', registration(AGENT_B, { runtimeId: r1.body.runtimeId }), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(conflict.status, 409, 'runtime id conflict');
  } finally { await c.close(); }
});

test('03. heartbeat: valid accepted, credentials enforced, cross-agent blocked', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const reg = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    const cred = reg.body.credential as string;
    const rtId = reg.body.runtimeId as string;
    const now = Math.floor(Date.now() / 1000);
    const hb = (over: Record<string, unknown> = {}) => ({ runtimeId: rtId, agentId: AGENT_A, sequence: 1, sentAt: now, health: 'ok', ...over });

    const noCred = await http(c, 'POST', '/api/runtime/heartbeat', hb());
    eq(noCred.status, 401, 'missing credentials');
    const badCred = await http(c, 'POST', '/api/runtime/heartbeat', hb(), { Authorization: 'Bearer ' + rtId + '.' + 'ab'.repeat(32) });
    eq(badCred.status, 401, 'invalid credentials');
    const crossAgent = await http(c, 'POST', '/api/runtime/heartbeat', hb({ agentId: AGENT_B }), { Authorization: `Bearer ${cred}` });
    eq(crossAgent.status, 403, 'runtime A cannot update agent B');
    eq(crossAgent.body.error, 'agent_mismatch', 'explicit reason');
    const okHb = await http(c, 'POST', '/api/runtime/heartbeat', hb(), { Authorization: `Bearer ${cred}` });
    eq(okHb.status, 200, 'valid heartbeat: ' + JSON.stringify(okHb.body));
    eq(okHb.body.status, 'online', 'first valid heartbeat → online');
    ok(okHb.body.leaseExpiresAt > now, 'server-computed lease');
    // Replay the same sequence.
    const replay = await http(c, 'POST', '/api/runtime/heartbeat', hb(), { Authorization: `Bearer ${cred}` });
    eq(replay.status, 409, 'replay rejected');
    eq(replay.body.error, 'stale_sequence', 'sequence must advance');
    // Stale timestamp.
    const stale = await http(c, 'POST', '/api/runtime/heartbeat', hb({ sequence: 2, sentAt: now - 3600 }), { Authorization: `Bearer ${cred}` });
    eq(stale.status, 409, 'stale timestamp rejected');
    // Malformed / oversized.
    const malformed = await http(c, 'POST', '/api/runtime/heartbeat', hb({ sequence: 'x' }), { Authorization: `Bearer ${cred}` });
    eq(malformed.status, 400, 'malformed rejected');
    const huge = await http(c, 'POST', '/api/runtime/heartbeat', hb({ sequence: 2, diagnostics: 'x'.repeat(4000) }), { Authorization: `Bearer ${cred}` });
    eq(huge.status, 413, 'oversized rejected');
    // Client cannot set the lease.
    const leaseInject = await http(c, 'POST', '/api/runtime/heartbeat', hb({ sequence: 3, leaseExpiresAt: now + 999999 }), { Authorization: `Bearer ${cred}` });
    eq(leaseInject.status, 200, 'extra field ignored, heartbeat valid');
    ok(leaseInject.body.leaseExpiresAt < now + 999999, 'client-supplied lease ignored');
    // No credential material in any response or stored event.
    const db = c.registry.eventsForOwner(OWNER_A, 100);
    ok(!JSON.stringify(db).includes(cred.split('.')[1]), 'secret never in events');
  } finally { await c.close(); }
});

test('04. lease: expiry → OFFLINE, degraded → DEGRADED, never registered → UNKNOWN, revoked → REVOKED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-lease-'));
  try {
    let nowMs = 1_700_000_000_000;
    const backend = new SqliteRuntimeBackend(join(dir, 'state.db'));
    const reg = new RuntimeRegistry(backend, { now: () => nowMs, leaseSeconds: 30 });
    const agent = AGENT_A;
    eq(reg.agentRuntimeStatus(agent).status, 'UNKNOWN', 'no registration → UNKNOWN');
    const r0 = reg.register({ agentId: agent, ownerWalletAddress: OWNER_A, network: CAIP2, runtimeVersion: '0.1.0', protocolVersion: '1', capabilities: [], startedAt: 1 }, mintRuntimeCredential);
    if (!r0.ok) throw new Error('register failed');
    const r = r0;
    ok(r.ok, 'registered');
    eq(reg.agentRuntimeStatus(agent).status, 'UNKNOWN', 'registered but never heartbeated is not ONLINE');
    const nowSec = Math.floor(nowMs / 1000);
    const h1 = reg.heartbeat({ runtimeId: r.record.runtimeId, agentId: agent, sequence: 1, sentAt: nowSec, health: 'ok' }, r.secret);
    ok(h1.ok, 'heartbeat accepted');
    eq(reg.agentRuntimeStatus(agent).status, 'ONLINE', 'inside lease → ONLINE');
    nowMs += 31_000;
    eq(reg.agentRuntimeStatus(agent).status, 'OFFLINE', 'lease expiry → OFFLINE');
    nowMs += 1000;
    const h2 = reg.heartbeat({ runtimeId: r.record.runtimeId, agentId: agent, sequence: 2, sentAt: Math.floor(nowMs / 1000), health: 'degraded' }, r.secret);
    ok(h2.ok, 'degraded heartbeat accepted');
    eq(reg.agentRuntimeStatus(agent).status, 'DEGRADED', 'degraded health → DEGRADED');
    reg.revoke(r.record.runtimeId);
    eq(reg.agentRuntimeStatus(agent).status, 'REVOKED', 'revoked → REVOKED');
    const after = reg.heartbeat({ runtimeId: r.record.runtimeId, agentId: agent, sequence: 3, sentAt: Math.floor(nowMs / 1000), health: 'ok' }, r.secret);
    eq(after.ok, false, 'revoked runtime cannot heartbeat');
    reg.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('05. state survives a control-plane restart; expiry is recomputed server-side', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const reg = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    const now = Math.floor(Date.now() / 1000);
    const hb = await http(c, 'POST', '/api/runtime/heartbeat', { runtimeId: reg.body.runtimeId, agentId: AGENT_A, sequence: 1, sentAt: now, health: 'ok' }, { Authorization: `Bearer ${reg.body.credential}` });
    eq(hb.status, 200, 'heartbeat');
    const before = c.registry.agentRuntimeStatus(AGENT_A);
    eq(before.status, 'ONLINE', 'online before restart');
    // Simulate restart: close the backend and reopen the SAME database.
    c.registry.close();
    c.reopen();
    const after = c.registry.agentRuntimeStatus(AGENT_A);
    eq(after.status, 'ONLINE', 'still ONLINE after reopen (evidence persisted)');
    eq(after.instances[0].lastSequence, 1, 'sequence persisted');
    eq(after.instances[0].runtimeId, reg.body.runtimeId, 'identity persisted');
  } finally { await c.close(); }
});

test('06. /api/agents reports runtime evidence; owner A cannot inspect owner B runtime', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const a = await http(c, 'GET', '/api/agents', undefined, { Authorization: `Bearer ${c.tokenA}` });
    eq(a.status, 200, 'agents A');
    eq(a.body.agents[0].status.runtimeStatus, 'UNKNOWN', 'no runtime → UNKNOWN (not ONLINE)');
    const regA = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    const now = Math.floor(Date.now() / 1000);
    await http(c, 'POST', '/api/runtime/heartbeat', { runtimeId: regA.body.runtimeId, agentId: AGENT_A, sequence: 1, sentAt: now, health: 'ok' }, { Authorization: `Bearer ${regA.body.credential}` });
    const a2 = await http(c, 'GET', '/api/agents', undefined, { Authorization: `Bearer ${c.tokenA}` });
    eq(a2.body.agents[0].status.runtimeStatus, 'ONLINE', 'genuine runtime evidence surfaced');
    ok(a2.body.agents[0].status.lastHeartbeatAt > 0, 'last heartbeat reported');
    ok(Array.isArray(a2.body.agents[0].status.runtimeInstances), 'instances reported');
    ok(!JSON.stringify(a2.body).includes(String(regA.body.credential).split('.')[1]), 'no credential in agents response');
    // Owner B cannot see A's runtime.
    const b = await http(c, 'GET', '/api/runtime/instances', undefined, { Authorization: `Bearer ${c.tokenB}` });
    eq(b.status, 200, 'B instances');
    eq((b.body.instances as any[]).length, 0, 'B sees no A runtime');
    const bCross = await http(c, 'GET', `/api/runtime/instances?agentId=${AGENT_A}`, undefined, { Authorization: `Bearer ${c.tokenB}` });
    eq(bCross.status, 403, 'cross-agent hint refused');
    const aView = await http(c, 'GET', '/api/runtime/instances', undefined, { Authorization: `Bearer ${c.tokenA}` });
    eq((aView.body.instances as any[]).length, 1, 'A sees own runtime');
    ok(!JSON.stringify(aView.body).includes(String(regA.body.credential).split('.')[1]), 'no credential in instance view');
    // Revoke is owner-scoped.
    const bRevoke = await http(c, 'POST', '/api/runtime/revoke', { runtimeId: regA.body.runtimeId }, { Authorization: `Bearer ${c.tokenB}` });
    eq(bRevoke.status, 404, 'B cannot revoke A runtime (404, no oracle)');
    const aRevoke = await http(c, 'POST', '/api/runtime/revoke', { runtimeId: regA.body.runtimeId }, { Authorization: `Bearer ${c.tokenA}` });
    eq(aRevoke.status, 200, 'A revokes own runtime');
    // Public discovery never exposes private runtime diagnostics.
    const disc = await http(c, 'GET', '/api/runtime/instances');
    eq(disc.status, 401, 'no unauthenticated private runtime data');
  } finally { await c.close(); }
});

test('07. credentials: parsing, hashing and constant-time comparison', () => {
  eq(parseRuntimeBearer(undefined), null, 'missing header');
  eq(parseRuntimeBearer('Bearer abc'), null, 'malformed');
  const minted = mintRuntimeCredential();
  const parsed = parseRuntimeBearer(`Bearer ${minted.runtimeId}.${minted.secret}`);
  ok(parsed !== null, 'round trip parses');
  ok(runtimeSecretMatches(minted.secret, minted.secretHash), 'own secret matches');
  ok(!runtimeSecretMatches('ff'.repeat(32), minted.secretHash), 'wrong secret rejected');
  eq(hashRuntimeSecret(minted.secret), minted.secretHash, 'hash is deterministic');
});

test('08. credential failures are throttled across requests on one server', async () => {
  const c = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    const reg = await http(c, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': ENROLMENT });
    eq(reg.status, 200, 'registered');
    const now = Math.floor(Date.now() / 1000);
    const hb = { runtimeId: reg.body.runtimeId, agentId: AGENT_A, sequence: 1, sentAt: now, health: 'ok' };
    const bad = { Authorization: 'Bearer ' + reg.body.runtimeId + '.' + 'ab'.repeat(32) };
    for (let i = 0; i < 10; i++) {
      const r = await http(c, 'POST', '/api/runtime/heartbeat', hb, bad);
      eq(r.status, 401, 'failed heartbeat ' + (i + 1) + ' refused');
    }
    const limited = await http(c, 'POST', '/api/runtime/heartbeat', hb, bad);
    eq(limited.status, 429, 'eleventh failed heartbeat throttled');
    eq(limited.body.error, 'rate_limited', 'throttle names the error');
  } finally { await c.close(); }

  const c2 = await buildControlPlane({ enrolment: ENROLMENT });
  try {
    for (let i = 0; i < 10; i++) {
      const r = await http(c2, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': 'wrong-proof' });
      eq(r.status, 401, 'failed enrolment ' + (i + 1) + ' refused');
    }
    const limited = await http(c2, 'POST', '/api/runtime/register', registration(AGENT_A), { 'X-AgentTrust-Enrolment': 'wrong-proof' });
    eq(limited.status, 429, 'eleventh failed enrolment throttled');
    eq(limited.body.error, 'rate_limited', 'enrolment throttle names the error');
  } finally { await c2.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`runtime-registry: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
