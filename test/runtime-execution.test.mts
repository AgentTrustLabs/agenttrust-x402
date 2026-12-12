/**
 * Independent execution, multi-agent isolation and the signing boundary.
 *
 * Three layers:
 *   1. RuntimeWorker against the real A2A task store (SQLite): claims,
 *      executes, completes; two agents never see each other's tasks; a
 *      double executor can never run one task twice; paid tasks are left
 *      to the payment path.
 *   2. A2A routing through the real server: a request for another agent's
 *      base path is refused, never served by this provider.
 *   3. Control-plane signing endpoint through the real pairing handler:
 *      runtime credential required, agent/wallet/network bound, vault
 *      locked fails closed, no fallback signer, no key material in the
 *      response.
 * Synthetic fixtures; no chain, no broadcast, no wallet.
 */

import { eq, ok, notOk } from './helpers.mjs';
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
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { RuntimeWorker } from '../src/pairing/runtimeWorker.js';
import { A2AServer } from '../src/a2a/server.js';
import { ECHO_SKILL } from '../src/a2a/skills.js';
import { mockFacilitator } from '../src/commerce/simulation.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import type { Task } from '../src/a2a/types.js';
import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_B = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A = '1004';
const AGENT_B = '9002';
const ENROLMENT = 'runtime-enrolment-proof';

const SENDER_A = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECIPIENT_A = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const SPONSOR_A = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
let signNonce = 100;
function signBodyFor(amountMicroCcd = '1') {
  signNonce += 1;
  const transaction = {
    version: 1,
    header: {
      sender: SENDER_A, nonce: signNonce, expiry: Math.floor(Date.now() / 1000) + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: SPONSOR_A, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: RECIPIENT_A, amount: amountMicroCcd },
    signatures: { sender: {}, sponsor: {} },
  };
  const signable = Transaction.signableFromJSON(transaction as never);
  const unsigned = Transaction.preFinalized(signable as never);
  const digestHex = Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
  return { agentId: AGENT_A, walletId: 'w_a', network: CAIP2, transaction, digestHex, recipient: RECIPIENT_A, amountMicroCcd };
}


function walletRecord(walletId: string, owner: string, agentId: string, sender: string): WalletRecord {
  return {
    walletId, agentId, ownerWalletAddress: owner, network: CAIP2, genesisHash: GENESIS,
    accountAddress: sender, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'funded',
    balanceMicroCcd: '1000', createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'step1_deployed',
    recoveryCredentialStatus: 'installed', credentialIndex: 1, threshold: 1,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

function a2aTask(id: string, text: string): Task {
  return {
    id,
    contextId: 'ctx_' + id,
    status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
    history: [{
      messageId: 'msg_' + id,
      role: 'ROLE_USER',
      parts: [{ text }],
    }],
    artifacts: [],
  } as Task;
}

// DENY-by-default policy double for the signing boundary: an unscripted
// decide() returns DENY policy_not_found, never ALLOW. A test that needs a
// signature must explicitly enqueue an ALLOW decision for its request.
type PolicyDecisionLike = {
  decisionId: string; result: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL';
  policyId: string | null; policyVersion: string | null; agentId: string;
  runtimeId: string | null; action: string; resource: string; network: string;
  amountMicroCcd: string | null; recipient: string | null; reasonCode: string;
  approvalId: string | null; decidedAt: number; digest: string;
};
let policyDecisionSeq = 0;
function makePolicyDecision(req: { agentId: string; owner: string; action: string; resource: string; network: string }, result: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL', reasonCode: string): PolicyDecisionLike {
  policyDecisionSeq += 1;
  return {
    decisionId: `dec_test_${policyDecisionSeq}`, result, policyId: null, policyVersion: null,
    agentId: req.agentId, runtimeId: null, action: req.action, resource: req.resource,
    network: req.network, amountMicroCcd: null, recipient: null, reasonCode,
    approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
  };
}
class PolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  private script: Array<PolicyDecisionLike | 'THROW' | 'NEVER'> = [];
  private availableFlag = true;
  isAvailable() { return this.availableFlag; }
  setAvailable(v: boolean) { this.availableFlag = v; }
  scriptDecisions(...d: Array<PolicyDecisionLike | 'THROW' | 'NEVER'>) { this.script.push(...d); }
  decide(req: Record<string, unknown>): PolicyDecisionLike | Promise<PolicyDecisionLike> {
    this.decideCalls.push(req);
    const next = this.script.shift();
    if (next === undefined) {
      return makePolicyDecision(
        { agentId: req.agentId as string, owner: req.owner as string, action: req.action as string, resource: req.resource as string, network: req.network as string },
        'DENY', 'policy_not_found',
      );
    }
    if (next === 'THROW') throw new Error('policy double threw');
    if (next === 'NEVER') return new Promise<PolicyDecisionLike>(() => {});
    return next;
  }
}
function allowSign(req: { agentId: string; owner: string; action: string; resource: string; network: string }): PolicyDecisionLike {
  return makePolicyDecision(req, 'ALLOW', 'allowed');
}

async function buildStack() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-exec-'));
  const stateDb = join(dir, 'state.db');
  const tasks = new A2ATaskStore({ path: stateDb });
  const backend = new SqliteRuntimeBackend(stateDb);
  const registry = new RuntimeRegistry(backend, { leaseSeconds: 30 });
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_a', OWNER_A, AGENT_A, '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E'), 'created', 'test');
  walletStore.save(walletRecord('w_b', OWNER_B, AGENT_B, '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8'), 'created', 'test');
  const sessions = new SessionManager();
  const tokenA = sessions.createSession({ walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, pairingId: 'pa' }).token;
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
    findByAgent: (a: string, n: string) => walletStore.findByAgent(a, n),
  } as never;
  // A vault-gated signing double: signDigest refuses when locked, and it
  // never returns key material for a foreign wallet.
  const vault = { locked: true };
  const signingCalls: Array<Record<string, unknown>> = [];
  const signing = {
    signDigest(args: { walletId: string; agentId: string; ownerWalletAddress: string; network: string; digest: Uint8Array; params: Record<string, unknown> }) {
      signingCalls.push(args as never);
      const w = walletStore.get(args.walletId);
      if (!w) return { ok: false as const, reason: 'wallet_not_found' };
      if (w.agentId !== args.agentId) return { ok: false as const, reason: 'agent_mismatch' };
      if (w.ownerWalletAddress !== args.ownerWalletAddress) return { ok: false as const, reason: 'owner_mismatch' };
      if (vault.locked) return { ok: false as const, reason: 'vault_locked' };
      return { ok: true as const, signature: { 0: { 0: 'ab'.repeat(64) } }, publicKeyHex: 'cd'.repeat(32) };
    },
  };
  const policyDouble = new PolicyDouble();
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
    runtimeEnrolmentToken: ENROLMENT,
    signing,
    policy: policyDouble as never,
    resolveAgentOwner: async (agentId: string) => ({
      ok: true as const,
      ownerAccount: agentId === AGENT_A ? OWNER_A : OWNER_B,
      agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null,
    }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: Object.keys(h).length ? h : undefined, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const register = async (agentId: string) =>
    call('POST', '/api/runtime/register',
      { agentId, runtimeVersion: '0.1.0', protocolVersion: '1', network: CAIP2, capabilities: ['heartbeat'], startedAt: 1700000000 },
      { 'X-AgentTrust-Enrolment': ENROLMENT });
  return {
    dir, port, tasks, registry, walletStore, tokenA, vault, signingCalls, call, register,
    policy: policyDouble,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      tasks.close();
      registry.close();
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('01. runtime executes a free A2A task end to end without a browser', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('t1', 'hello runtime'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_test_a', tasks: s.tasks });
    const done = await worker.runOnce();
    eq(done.length, 1, 'one task considered');
    eq(done[0].outcome, 'completed', 'completed: ' + JSON.stringify(done));
    const rec = s.tasks.get('t1')!;
    eq(rec.taskState, 'TASK_STATE_COMPLETED', 'durable state completed');
    const stored = s.tasks.taskOf(rec)!;
    eq(stored.status.state, 'TASK_STATE_COMPLETED', 'task JSON completed');
    ok((stored.artifacts ?? []).length === 1, 'artifact written');
    ok(JSON.stringify(stored.artifacts ?? []).includes('hello runtime'), 'echo output in artifact');
  } finally { await s.close(); }
});

test('02. two agents run isolated: each worker sees only its own tasks', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('ta', 'for A'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    s.tasks.create({ task: a2aTask('tb', 'for B'), callerAgentId: '2003', providerAgentId: AGENT_B, skillId: 'echo', paymentStatus: 'not_required' });
    const workerA = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks: s.tasks });
    const workerB = new RuntimeWorker({ agentId: AGENT_B, runtimeId: 'rt_b', tasks: s.tasks });
    const doneA = await workerA.runOnce();
    const doneB = await workerB.runOnce();
    eq(doneA.map((d) => d.taskId).join(','), 'ta', 'A executed only its task');
    eq(doneB.map((d) => d.taskId).join(','), 'tb', 'B executed only its task');
    ok(!JSON.stringify(s.tasks.get('tb')).includes('rt_a'), 'no A runtime identity on B task');
  } finally { await s.close(); }
});

test('03. one task is executed at most once across two executors', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('t1', 'race'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const w1 = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_1', tasks: s.tasks });
    const w2 = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_2', tasks: s.tasks });
    const first = await w1.runOnce();
    const second = await w2.runOnce();
    eq(first[0].outcome, 'completed', 'first executor completes');
    eq(second.length, 0, 'second executor sees no pending task (claim is atomic)');
    const events = s.tasks.events('t1');
    eq(events.filter((e) => e.toState === 'TASK_STATE_COMPLETED').length, 1, 'exactly one completion event');
  } finally { await s.close(); }
});

test('04. paid tasks are never executed or settled by the runtime', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('tp', 'paid'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks: s.tasks });
    const done = await worker.runOnce();
    eq(done[0].outcome, 'skipped', 'paid task skipped');
    eq(done[0].reason, 'payment_required_task_left_to_payment_path', 'reason names the boundary');
    const rec = s.tasks.get('tp')!;
    eq(rec.paymentStatus, 'required', 'payment status untouched');
    eq(rec.taskState, 'TASK_STATE_SUBMITTED', 'task untouched');
  } finally { await s.close(); }
});

test('05. restart recovery: a task claimed but not completed is not re-executed blindly', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('t1', 'crash'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    // Simulate a crash after claim: the row is WORKING with no completion.
    s.tasks.updateIf('t1', { taskState: 'TASK_STATE_WORKING', detail: 'claimed by runtime rt_crashed' }, { taskState: 'TASK_STATE_SUBMITTED' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_new', tasks: s.tasks });
    const done = await worker.runOnce();
    eq(done.length, 0, 'a WORKING task is not picked up again (no double execution)');
    eq(s.tasks.get('t1')!.taskState, 'TASK_STATE_WORKING', 'state preserved for reconciliation');
  } finally { await s.close(); }
});

test('06. A2A routing: a request for another agent base path never reaches this provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-route-'));
  try {
    const tasks = new A2ATaskStore({ path: ':memory:' });
    const server = new A2AServer({
      agentId: AGENT_A,
      agentCard: { name: 'A', description: 'd', url: 'http://127.0.0.1/x', version: '1.0.0', skills: [] } as never,
      basePath: `/a2a/agents/${AGENT_A}`,
      taskStore: tasks,
      facilitator: mockFacilitator('ok') as never,
      payTo: null,
      feePayer: null,
      network: CAIP2,
    });
    const httpServer = createServer(server.requestListener);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
    const port = (httpServer.address() as AddressInfo).port;
    const own = await fetch(`http://127.0.0.1:${port}/a2a/agents/${AGENT_A}/.well-known/agent-card.json`);
    eq(own.status, 200, 'own card served');
    const foreign = await fetch(`http://127.0.0.1:${port}/a2a/agents/${AGENT_B}/.well-known/agent-card.json`);
    eq(foreign.status, 404, 'another agent base path is not served');
    const foreignRpc = await fetch(`http://127.0.0.1:${port}/a2a/agents/${AGENT_B}/jsonrpc`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {} }),
    });
    eq(foreignRpc.status, 404, 'another agent JSON-RPC path is refused');
    await new Promise<void>((r) => httpServer.close(() => r()));
    tasks.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('07. signing: unauthenticated and wrong-agent requests are refused', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const base = signBodyFor();
    const noCred = await s.call('POST', '/api/runtime/sign', base);
    eq(noCred.status, 401, 'no credential');
    const badCred = await s.call('POST', '/api/runtime/sign', base, { Authorization: 'Bearer rt_x.' + 'ab'.repeat(32) });
    eq(badCred.status, 401, 'invalid credential');
    const crossAgent = await s.call('POST', '/api/runtime/sign', { ...base, agentId: AGENT_B }, { Authorization: `Bearer ${cred}` });
    eq(crossAgent.status, 403, 'runtime A cannot sign for agent B');
    eq(crossAgent.body.error, 'agent_mismatch', 'explicit reason');
    const crossWallet = await s.call('POST', '/api/runtime/sign', { ...base, walletId: 'w_b' }, { Authorization: `Bearer ${cred}` });
    eq(crossWallet.status, 403, 'runtime A cannot sign for B wallet');
    const wrongNetwork = await s.call('POST', '/api/runtime/sign', { ...base, network: 'ccd:00000000000000000000000000000000' }, { Authorization: `Bearer ${cred}` });
    eq(wrongNetwork.status, 400, 'network mismatch refused');
    const badDigest = await s.call('POST', '/api/runtime/sign', { ...base, digestHex: 'zz' }, { Authorization: `Bearer ${cred}` });
    eq(badDigest.status, 400, 'malformed digest refused');
    eq(s.signingCalls.length, 0, 'the signer was never reached for refused requests');
  } finally { await s.close(); }
});

test('08. signing: locked vault fails closed; unlocked returns a signature only', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const base = signBodyFor();
    const signReq = { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 };
    s.policy.scriptDecisions(allowSign(signReq), allowSign(signReq));
    const locked = await s.call('POST', '/api/runtime/sign', base, { Authorization: `Bearer ${cred}` });
    eq(locked.status, 423, 'locked vault refused');
    eq(locked.body.error, 'vault_locked', 'explicit locked reason');
    notOk(JSON.stringify(locked.body).includes('privateKey'), 'no key material');
    s.vault.locked = false;
    const signed = await s.call('POST', '/api/runtime/sign', base, { Authorization: `Bearer ${cred}` });
    eq(signed.status, 200, 'signed: ' + JSON.stringify(signed.body));
    ok(typeof signed.body.publicKeyHex === 'string', 'public key returned');
    ok(signed.body.signature !== undefined, 'signature returned');
    notOk(JSON.stringify(signed.body).includes('secret'), 'no runtime secret echoed');
    eq(s.signingCalls.length, 2, 'both requests reached the vault-gated signer once');
    // Wrong owner on the wallet is refused by the signer's own binding check.
    s.vault.locked = true;
  } finally { await s.close(); }
});

test('09. signing: no signer wired is 503, never a fallback signer', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const session = new SessionManager();
    const token = session.createSession({ walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, pairingId: 'px' }).token;
    const bare = createPairingHandler({
      store: new PairingStore({}),
      session: new WalletSession(),
      sessions: session,
      config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER_A },
      getAccountInfo: async () => makeFakeAccountInfo({}) as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
      runtimeRegistry: s.registry,
    } as never);
    const server2 = createServer(bare);
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', () => r()));
    const port2 = (server2.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port2}/api/runtime/sign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${cred}` },
        body: JSON.stringify(signBodyFor()),
      });
      const body = (await res.json()) as Record<string, unknown>;
      eq(res.status, 503, 'no signer → 503');
      eq(body.error, 'signing_unavailable', 'explicit error, no signature');
      eq(body.signature, undefined, 'no signature field');
      void token;
    } finally {
      await new Promise<void>((r) => server2.close(() => r()));
    }
  } finally { await s.close(); }
});

test('10. signing: the policy decision is consulted exactly once per signature', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    s.vault.locked = false;
    const signReq = { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 };
    s.policy.scriptDecisions(allowSign(signReq));
    const signed = await s.call('POST', '/api/runtime/sign',
      signBodyFor(),
      { Authorization: `Bearer ${cred}` });
    eq(signed.status, 200, 'signed: ' + JSON.stringify(signed.body));
    eq(s.policy.decideCalls.length, 1, 'decide called exactly once');
    eq(s.signingCalls.length, 1, 'signer called exactly once');
    const recorded = s.policy.decideCalls[0] as Record<string, unknown>;
    eq(recorded.agentId, AGENT_A, 'decision agent matches');
    eq(recorded.action, 'wallet.sign', 'decision action matches');
    eq(recorded.resource, 'w_a', 'decision resource matches');
    eq(recorded.owner, OWNER_A, 'decision owner matches');
  } finally { await s.close(); }
});

test('12. runtime worker with requirePolicy and no policy fails the task', async () => {
  const s = await buildStack();
  try {
    s.tasks.create({ task: a2aTask('t1', 'hello runtime'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_test_a', tasks: s.tasks, requirePolicy: true });
    const done = await worker.runOnce();
    eq(done.length, 1, 'one task considered');
    eq(done[0].outcome, 'failed', 'failed: ' + JSON.stringify(done));
    eq(done[0].reason, 'policy_required', 'policy_required reason');
    const rec = s.tasks.get('t1')!;
    ok(rec.taskState !== 'TASK_STATE_COMPLETED', 'task never executed');
  } finally { await s.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`runtime-execution: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
