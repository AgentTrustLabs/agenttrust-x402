/**
 * Explicit agent selection (PR2).
 *
 * Pins that the pairing backend never substitutes the configured default
 * agent (or a singleton wallet) when a caller names nothing, names an
 * invalid id, or names another owner's agent. Two synthetic owners, two
 * agents, two wallets in one process, real HTTP routes.
 * Offline: fixtures only; nothing is signed, broadcast or settled.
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
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
// Synthetic owner A = the configured default agent's owner; B is unrelated.
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_B = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_A = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const SENDER_B = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const AGENT_A = '1004';
const AGENT_B = '9002';

function walletRecord(walletId: string, owner: string, agentId: string, sender: string): WalletRecord {
  return {
    walletId, agentId, ownerWalletAddress: owner, network: CAIP2, genesisHash: GENESIS,
    accountAddress: sender, signingPublicKeyHex: 'aa'.repeat(32), status: 'active',
    fundingStatus: 'funded', balanceMicroCcd: '1000', createdAt: 1700000000, updatedAt: 1700000000,
    deploymentStatus: 'deployed', recoveryCredentialStatus: 'installed', credentialIndex: 1,
    threshold: 1, pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32),
    agentCredentialId: null, recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

interface Stack {
  dir: string;
  port: number;
  tokenA: string;
  tokenB: string;
  close: () => Promise<void>;
}

async function buildStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'explicit-agent-'));
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_a', OWNER_A, AGENT_A, SENDER_A), 'created', 'test');
  walletStore.save(walletRecord('w_b', OWNER_B, AGENT_B, SENDER_B), 'created', 'test');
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
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, tokenA, tokenB,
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

test('01. /api/agent without agentId is 400, never the configured default agent', async () => {
  const s = await buildStack();
  try {
    const missing = await get(s, '/api/agent');
    eq(missing.status, 400, 'missing agentId is refused');
    eq(missing.body.error, 'agentId_required', 'explicit error');
    eq(missing.body.agentId, undefined, 'no agent facts served');
    const invalid = await get(s, '/api/agent?agentId=agent-1');
    eq(invalid.status, 400, 'malformed agentId is refused');
    eq(invalid.body.error, 'invalid_agentId', 'explicit error');
    const empty = await get(s, '/api/agent?agentId=');
    eq(empty.status, 400, 'empty agentId is refused, not defaulted');
  } finally { await s.close(); }
});

test('02. /api/agent does not silently answer for 1004 when another id is requested', async () => {
  const s = await buildStack();
  try {
    // No registry resolver wired: an explicit id fails closed (503) instead of
    // answering with the default agent's facts.
    const other = await get(s, `/api/agent?agentId=${AGENT_B}`);
    eq(other.status, 503, 'unresolvable registry is 503, not a default-agent answer');
    eq(other.body.agentId, undefined, 'no agent payload');
    const same = await get(s, `/api/agent?agentId=${AGENT_A}`);
    eq(same.status, 503, 'even the default id is never answered from config alone');
  } finally { await s.close(); }
});

test('03. two owners resolve their own wallet only; no singleton fallback', async () => {
  const s = await buildStack();
  try {
    const listA = await get(s, `/api/wallets?owner=${OWNER_A}`, s.tokenA);
    const listB = await get(s, `/api/wallets?owner=${OWNER_B}`, s.tokenB);
    eq(listA.status, 200, 'A list');
    eq(listB.status, 200, 'B list');
    eq((listA.body.wallets as any[]).length, 1, 'A sees exactly one wallet');
    eq(listA.body.wallets[0].walletId, 'w_a', 'A sees A wallet');
    eq(listB.body.wallets[0].walletId, 'w_b', 'B sees B wallet');
    const foreign = await get(s, '/api/wallet?walletId=w_b', s.tokenA);
    eq(foreign.status, 404, 'A cannot read B wallet');
    const own = await get(s, '/api/wallet?walletId=w_a', s.tokenA);
    eq(own.status, 200, 'A reads A wallet');
    eq(own.body.wallet.agentId, AGENT_A, 'A wallet belongs to agent A');
  } finally { await s.close(); }
});

test('04. approvals bind the session agent; another agent id is refused', async () => {
  const s = await buildStack();
  try {
    const own = await get(s, `/api/approvals?wallet=${OWNER_A}&agent=${AGENT_A}`, s.tokenA);
    eq(own.status, 200, 'own agent approvals');
    const other = await get(s, `/api/approvals?wallet=${OWNER_A}&agent=${AGENT_B}`, s.tokenA);
    eq(other.status, 403, 'another agent id is refused');
    eq(other.body.error, 'agent_mismatch', 'explicit agent error');
    const foreignOwner = await get(s, `/api/approvals?wallet=${OWNER_B}&agent=${AGENT_B}`, s.tokenA);
    eq(foreignOwner.status, 403, 'another owner is refused');
    eq(foreignOwner.body.error, 'owner_mismatch', 'owner error');
  } finally { await s.close(); }
});

test('05. balance by address only accepts the session owner or its own wallet account', async () => {
  const s = await buildStack();
  try {
    const ownSender = await get(s, `/api/wallet/balance?address=${SENDER_A}`, s.tokenA);
    eq(ownSender.status, 200, 'own agent wallet account accepted');
    const ownOwner = await get(s, `/api/wallet/balance?address=${OWNER_A}`, s.tokenA);
    eq(ownOwner.status, 200, 'session owner account accepted');
    const foreignSender = await get(s, `/api/wallet/balance?address=${SENDER_B}`, s.tokenB === '' ? undefined : s.tokenA);
    eq(foreignSender.status, 404, 'another agent wallet account refused');
    const foreignById = await get(s, '/api/wallet/balance?walletId=w_b', s.tokenA);
    eq(foreignById.status, 404, 'another wallet id refused');
  } finally { await s.close(); }
});

test('06. provisioning and activity stay on the session agent/owner', async () => {
  const s = await buildStack();
  try {
    const provOwn = await get(s, '/api/wallet/provisioning?walletId=w_a', s.tokenA);
    eq(provOwn.status, 200, 'own provisioning');
    const provForeign = await get(s, '/api/wallet/provisioning?walletId=w_b', s.tokenA);
    eq(provForeign.status, 404, 'foreign provisioning');
    const actOwn = await get(s, '/api/activity', s.tokenA);
    eq(actOwn.status, 200, 'own activity');
    for (const e of actOwn.body.events as any[]) ok(e.walletAddress === OWNER_A, 'only A events');
    const actForeign = await get(s, `/api/activity?wallet=${OWNER_B}`, s.tokenA);
    eq(actForeign.status, 403, 'foreign activity hint');
  } finally { await s.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`explicit-agent-selection: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
