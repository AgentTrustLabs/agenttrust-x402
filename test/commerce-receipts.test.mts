/**
 * Commerce receipts: settled only from durable evidence.
 *
 * Proves the end-to-end honesty property at the API level: a settled task
 * (independent chain verification recorded) yields a settled receipt with
 * the verified sender (the Agent Wallet, never the browser wallet); a task
 * that merely has a facilitator response, or that is still submitted, is
 * reported pending — never paid.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPairingHandler } from '../src/pairing/server.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { receiptFromTaskRecord } from '../src/a2a/commerceReceipt.js';

let passed = 0;
let failed = 0;
const test = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${(e as Error).message}`);
  }
};

const OWNER_A = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OWNER_B = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const dir = mkdtempSync(join(tmpdir(), 'commerce-'));
const stateDbPath = join(dir, 'state.sqlite');

function taskObject(id: string, settled: boolean, state: string): Record<string, unknown> {
  return {
    id,
    contextId: `ctx-${id}`,
    kind: 'task',
    status: {
      state,
      message: settled
        ? {
            role: 'agent',
            parts: [{ kind: 'text', text: `completed — chain verified sender=${SENDER}` }],
            metadata: { 'x402.payment.receipts': [{ paymentDigest: 'digest1', transaction: 'deadbeefcafe', block: 42, amount: '5', asset: NET, payTo: OWNER_A, network: NET, settledAt: new Date().toISOString(), chainBlockHash: 'hash42' }] },
          }
        : { role: 'agent', parts: [{ kind: 'text', text: 'INPUT_REQUIRED' }] },
    },
    artifacts: [],
    history: [],
  };
}

const store = new A2ATaskStore({ path: join(dir, 'tasks.sqlite') });
const chainDetail = `completed — chain verified: finalized sender=${SENDER} recipient=${OWNER_A} amount=5 network=${NET} blockHash=hash42`;

store.create({
  task: taskObject('task-settled', true, 'TASK_STATE_COMPLETED') as never,
  callerAgentId: '9002', providerAgentId: '1004', walletId: 'w1', skillId: 'reverse_text',
  paymentStatus: 'required',
  requirementsJson: JSON.stringify({ scheme: 'exact', network: NET, amount: '5', asset: NET, payTo: OWNER_A, resource: 'http://provider/a2a', description: 'paid', mimeType: 'application/json', maxTimeoutSeconds: 300, outputSchema: { type: 'object' } }),
});
store.recordPayment('task-settled', { paymentStatus: 'settled', paymentDigest: 'digest1', txHash: 'deadbeefcafe', block: 42, detail: chainDetail });
store.update('task-settled', { taskState: 'TASK_STATE_COMPLETED', detail: chainDetail });

store.create({
  task: taskObject('task-pending', false, 'TASK_STATE_INPUT_REQUIRED') as never,
  callerAgentId: '9002', providerAgentId: '1004', walletId: 'w1', skillId: 'reverse_text',
  paymentStatus: 'required',
  requirementsJson: JSON.stringify({ scheme: 'exact', network: NET, amount: '5', asset: NET, payTo: OWNER_A, resource: 'http://provider/a2a', description: 'paid', mimeType: 'application/json', maxTimeoutSeconds: 300, outputSchema: { type: 'object' } }),
});
store.recordPayment('task-pending', { paymentStatus: 'submitted', paymentDigest: 'digest2', txHash: 'facilitator-says-ok', detail: 'facilitator accepted, chain not verified' });

await test('01. settled + chain evidence = settled receipt with the Agent Wallet sender', () => {
  const r = receiptFromTaskRecord(store.get('task-settled')!, { events: store.events('task-settled') });
  assert.equal(r.settled, true);
  assert.equal(r.chainVerified, true);
  assert.equal(r.sender, SENDER);
  assert.notEqual(r.sender, OWNER_A);
  assert.equal(r.txHash, 'deadbeefcafe');
  assert.equal(r.amountMicroCcd, '5');
  assert.equal(r.payTo, OWNER_A);
  assert.equal(r.network, NET);
  assert.equal(r.providerAgentId, '1004');
  assert.equal(r.callerAgentId, '9002');
});

await test('02. facilitator-submitted without chain evidence is NEVER settled', () => {
  const r = receiptFromTaskRecord(store.get('task-pending')!, { events: store.events('task-pending') });
  assert.equal(r.settled, false);
  assert.equal(r.chainVerified, false);
  assert.equal(r.paymentStatus, 'submitted');
});

await test('03. settled status without chain evidence is still not settled', () => {
  store.create({ task: taskObject('task-fake', false, 'TASK_STATE_COMPLETED') as never, callerAgentId: '9002', providerAgentId: '1004', walletId: 'w1', skillId: 'reverse_text', paymentStatus: 'required' });
  store.recordPayment('task-fake', { paymentStatus: 'settled', paymentDigest: 'd', txHash: 'fake-tx', block: 1, detail: 'facilitator says settled' });
  const r = receiptFromTaskRecord(store.get('task-fake')!, { events: store.events('task-fake') });
  assert.equal(r.settled, false);
});

const now = () => Date.now();
const permissions = new PermissionManager({ now, backend: new SqlitePermissionBackend(stateDbPath) });
const sessions = new SessionManager({ now, ttlSeconds: 3600 });
const pairing = new PairingStore({ now });
const handler = createPairingHandler({
  store: pairing,
  session: new WalletSession(),
  sessions,
  config: { network: NET, defaultAgentId: '1004', genesisHash: '4221332d34e1694168c2a0c0b3fd0f27' } as never,
  permissions,
  a2aTasks: store,
});
const server: Server = createServer(handler);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;

function sessionFor(owner: string, agentId: string): string {
  return sessions.createSession({ walletAddress: owner, agentId, network: NET, pairingId: `pair-${owner}` }).token;
}

await test('04. receipts API is owner-scoped: own settled task visible, sender is the Agent Wallet', async () => {
  const token = sessionFor(OWNER_A, '1004');
  const res = await fetch(`${base}/api/commerce/receipts`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { receipts: Array<Record<string, unknown>> };
  const settled = body.receipts.find((r) => r['taskId'] === 'task-settled');
  assert.ok(settled);
  assert.equal(settled['settled'], true);
  assert.equal(settled['sender'], SENDER);
  const pending = body.receipts.find((r) => r['taskId'] === 'task-pending');
  assert.ok(pending);
  assert.equal(pending['settled'], false);
});

await test('05. another owner sees none of these receipts', async () => {
  const token = sessionFor(OWNER_B, '1500');
  const res = await fetch(`${base}/api/commerce/receipts`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { receipts: unknown[] };
  assert.equal(body.receipts.length, 0);
});

await test('06. receipts without a session are rejected', async () => {
  const res = await fetch(`${base}/api/commerce/receipts`);
  assert.equal(res.status, 401);
});

await test('07. preflight plan reports unsigned/signed=false/broadcast=false/settled=false and blocks without evidence', async () => {
  const token = sessionFor(OWNER_A, '1004');
  const res = await fetch(`${base}/api/commerce/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: OWNER_A, amountMicroCcd: '1' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body['unsigned'], true);
  assert.equal(body['signed'], false);
  assert.equal(body['broadcast'], false);
  assert.equal(body['settled'], false);
  const plan = body['plan'] as { verdict: string; sender: string | null; blockers: string[] };
  // No wallet record or chain reader in this fixture: the plan must block,
  // never pretend readiness without evidence.
  assert.equal(plan.verdict, 'BLOCKED');
  assert.ok(plan.blockers.some((b) => b.startsWith('sender_missing') || b.startsWith('balance_unavailable')));
});

await test('08a. preflight reports real wiring evidence, not caller flags', async () => {
  const token = sessionFor(OWNER_A, '1004');
  const res = await fetch(`${base}/api/commerce/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: OWNER_A, amountMicroCcd: '1' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  // This fixture wires no policy engine and no vault: the response says so
  // instead of echoing a CLI flag.
  assert.equal(body['policyEngineWired'], false);
  assert.equal(body['vaultLocked'], null);
});

await test('08. preflight validates recipient and amount', async () => {
  const token = sessionFor(OWNER_A, '1004');
  for (const bad of [{ recipient: 'nope', amountMicroCcd: '1' }, { recipient: OWNER_A, amountMicroCcd: 'x' }, { amountMicroCcd: '1' }]) {
    const res = await fetch(`${base}/api/commerce/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(bad),
    });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

await new Promise<void>((resolve) => server.close(() => resolve()));
rmSync(dir, { recursive: true, force: true });
console.log(`\ncommerce-receipts: ${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
