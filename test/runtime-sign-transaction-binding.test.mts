/**
 * Runtime signing is bound to one validated transfer transaction: the
 * recipient, amount, sender, type, nonce and digest the policy and
 * permission checks evaluate are the ones inside the transaction that
 * gets signed. A caller-supplied digest on its own is never signed.
 */
import { eq, ok, notOk } from './helpers.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { RuntimeRegistry } from '../src/pairing/runtimeRegistry.js';
import { SqliteRuntimeBackend } from '../src/pairing/runtimeSqlite.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const OTHER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT = '1004';
const ENROLMENT = 'runtime-enrolment-proof';

function walletRecord(): WalletRecord {
  return {
    walletId: 'w_a', agentId: AGENT, ownerWalletAddress: OWNER, network: CAIP2, genesisHash: GENESIS,
    accountAddress: SENDER, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'funded',
    balanceMicroCcd: '1000000', createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'step1_deployed',
    recoveryCredentialStatus: 'installed', credentialIndex: 1, threshold: 1,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

function transferTx(over: { sender?: string; recipient?: string; amount?: string; nonce?: number; expiry?: number; type?: string; sponsor?: string } = {}) {
  return {
    version: 1,
    header: {
      sender: over.sender ?? SENDER,
      nonce: over.nonce ?? 7,
      expiry: over.expiry ?? Math.floor(Date.now() / 1000) + 300,
      executionEnergyAmount: 300,
      numSignatures: 1,
      sponsor: { account: over.sponsor ?? SPONSOR, numSignatures: 1 },
    },
    payload: { type: over.type ?? 'transfer', toAddress: over.recipient ?? RECIPIENT, amount: over.amount ?? '500' },
    signatures: { sender: {}, sponsor: {} },
  };
}

function digestOf(tx: unknown): string {
  const signable = Transaction.signableFromJSON(tx as never);
  const unsigned = Transaction.preFinalized(signable as never);
  return Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
}

function signBody(tx = transferTx(), over: Record<string, unknown> = {}) {
  return {
    agentId: AGENT, walletId: 'w_a', network: CAIP2,
    transaction: tx, digestHex: (() => { try { return digestOf(tx); } catch { return 'ab'.repeat(32); } })(),
    recipient: (tx.payload as { toAddress: string }).toAddress,
    amountMicroCcd: (tx.payload as { amount: string }).amount,
    ...over,
  };
}

let decisionSeq = 0;
class PolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  private script: Array<'ALLOW' | 'DENY' | 'THROW' | 'REQUIRE_APPROVAL'> = [];
  isAvailable() { return true; }
  scriptDecisions(...d: Array<'ALLOW' | 'DENY' | 'THROW' | 'REQUIRE_APPROVAL'>) { this.script.push(...d); }
  decide(req: Record<string, unknown>) {
    this.decideCalls.push(req);
    const domainCheck = req['domainCheck'] as (() => { ok: boolean; reason?: string }) | undefined;
    const domain = domainCheck ? domainCheck() : { ok: true };
    const next = this.script.shift() ?? 'DENY';
    if (next === 'THROW') throw new Error('policy double threw');
    decisionSeq += 1;
    const denied = !domain.ok || next === 'DENY';
    return {
      decisionId: `dec_test_${decisionSeq}`,
      result: denied ? 'DENY' : next,
      policyId: null, policyVersion: null,
      agentId: req['agentId'], runtimeId: req['runtimeId'] ?? null,
      action: req['action'], resource: req['resource'], network: req['network'],
      amountMicroCcd: req['amountMicroCcd'] ?? null, recipient: req['recipient'] ?? null,
      reasonCode: denied ? (domain.ok ? 'policy_not_found' : `domain:${domain.reason}`) : 'allowed',
      approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
  }
}

async function buildStack() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-sign-binding-'));
  const backend = new SqliteRuntimeBackend(join(dir, 'state.db'));
  const registry = new RuntimeRegistry(backend, { leaseSeconds: 30 });
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord(), 'created', 'test');
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
    findByAgent: (a: string, n: string) => walletStore.findByAgent(a, n),
  } as never;
  const vault = { locked: false };
  const signingCalls: Array<Record<string, unknown>> = [];
  const signing = {
    signDigest(args: Record<string, unknown>) {
      signingCalls.push(args);
      if (vault.locked) return { ok: false as const, reason: 'vault_locked' };
      return { ok: true as const, signature: { 0: { 0: 'ab'.repeat(64) } }, publicKeyHex: 'cd'.repeat(32) };
    },
  };
  const policy = new PolicyDouble();
  const permissionState = { assess: 'ok' as 'ok' | 'deny' | 'throw', assessCalls: [] as Array<Record<string, unknown>>, consumeCalls: [] as Array<Record<string, unknown>> };
  const permissions = {
    assessSpend(args: Record<string, unknown>) {
      permissionState.assessCalls.push(args);
      if (permissionState.assess === 'throw') throw new Error('permission store down');
      return permissionState.assess === 'ok' ? { ok: true, reason: 'within_limits' } : { ok: false, reason: 'recipient_not_allowed' };
    },
    consumeApproval(token: string, params: Record<string, unknown>) {
      permissionState.consumeCalls.push({ token, ...params });
      return token === 'approval-ok' ? { ok: true, reason: 'consumed' } : { ok: false, reason: 'unknown_approval_token' };
    },
  };
  const handler = createPairingHandler({
    store: new PairingStore({}),
    session: new WalletSession(),
    sessions: new SessionManager(),
    config: { network: CAIP2, defaultAgentId: AGENT, genesisHash: GENESIS, ownerPrimaryAccount: OWNER },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: permissions as never,
    walletManager,
    provisioning,
    runtimeRegistry: registry,
    runtimeEnrolmentToken: ENROLMENT,
    signing: signing as never,
    policy: policy as never,
    resolveAgentOwner: async () => ({ ok: true as const, ownerAccount: OWNER, agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const call = async (body: unknown, cred: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/runtime/sign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${cred}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const reg = await fetch(`http://127.0.0.1:${port}/api/runtime/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-AgentTrust-Enrolment': ENROLMENT },
    body: JSON.stringify({ agentId: AGENT, runtimeVersion: '0.1.0', protocolVersion: '1', network: CAIP2, capabilities: ['heartbeat'], startedAt: 1700000000 }),
  });
  const cred = ((await reg.json()) as Record<string, unknown>)['credential'] as string;
  return {
    cred, policy, vault, signingCalls, permissionState,
    sign: (body: unknown) => call(body, cred),
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close(); provisioning.close(); walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('valid scoped transfer signs the recomputed digest exactly once', async () => {
  const s = await buildStack();
  try {
    const tx = transferTx();
    s.policy.scriptDecisions('ALLOW');
    const res = await s.sign(signBody(tx));
    eq(res.status, 200, 'signed: ' + JSON.stringify(res.body));
    eq(res.body.digestHex, digestOf(tx), 'response names the signed digest');
    eq(res.body.sender, SENDER, 'response sender is the wallet account');
    eq(s.signingCalls.length, 1, 'signer called once');
    const args = s.signingCalls[0]!;
    eq(Buffer.from(args['digest'] as Uint8Array).toString('hex'), digestOf(tx), 'signer received the recomputed digest');
    eq((args['params'] as Record<string, unknown>)['recipient'], RECIPIENT, 'signer recipient derived from transaction');
    eq((args['params'] as Record<string, unknown>)['amountMicroCcd'], '500', 'signer amount derived from transaction');
    eq(s.policy.decideCalls.length, 1, 'policy consulted once');
    eq(s.policy.decideCalls[0]!['recipient'], RECIPIENT, 'policy recipient derived from transaction');
    eq(s.policy.decideCalls[0]!['amountMicroCcd'], '500', 'policy amount derived from transaction');
    eq(s.permissionState.assessCalls.length, 1, 'permission assessment ran');
    eq(s.permissionState.assessCalls[0]!['recipient'], RECIPIENT, 'assessed recipient derived from transaction');
  } finally { await s.close(); }
});

test('arbitrary digest without a transaction is refused', async () => {
  const s = await buildStack();
  try {
    s.policy.scriptDecisions('ALLOW', 'ALLOW');
    const claimed = await s.sign({ agentId: AGENT, walletId: 'w_a', network: CAIP2, digestHex: 'ab'.repeat(32), recipient: RECIPIENT, amountMicroCcd: '1' });
    notOk(claimed.status === 200, 'digest with claimed small transfer refused: ' + JSON.stringify(claimed.body));
    const bare = await s.sign({ agentId: AGENT, walletId: 'w_a', network: CAIP2, digestHex: 'cd'.repeat(32) });
    notOk(bare.status === 200, 'bare digest refused: ' + JSON.stringify(bare.body));
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

test('digest, recipient, amount, sender and type substitution are refused', async () => {
  const s = await buildStack();
  try {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['digest differs from transaction', signBody(transferTx(), { digestHex: 'ab'.repeat(32) })],
      ['claimed recipient differs from transaction', signBody(transferTx({ recipient: OTHER }), { recipient: RECIPIENT })],
      ['claimed amount differs from transaction', signBody(transferTx({ amount: '999999' }), { amountMicroCcd: '1' })],
      ['sender is not the wallet account', signBody(transferTx({ sender: OTHER }))],
      ['sender is the owner account', signBody(transferTx({ sender: OWNER }))],
      ['unsupported transaction type', signBody(transferTx({ type: 'updateCredentials' }), { digestHex: 'ab'.repeat(32) })],
      ['token update type', signBody(transferTx({ type: 'tokenUpdate' }), { digestHex: 'ab'.repeat(32) })],
      ['expired transaction', signBody(transferTx({ expiry: Math.floor(Date.now() / 1000) - 10 }))],
      ['zero nonce', signBody(transferTx({ nonce: 0 }))],
      ['zero amount', signBody(transferTx({ amount: '0' }))],
      ['sponsor equals sender', signBody(transferTx({ sponsor: SENDER }))],
    ];
    for (const [name, body] of cases) {
      s.policy.scriptDecisions('ALLOW');
      const res = await s.sign(body);
      notOk(res.status === 200, `${name} refused: ${JSON.stringify(res.body)}`);
      eq(res.body.signature, undefined, `${name}: no signature`);
    }
    eq(s.signingCalls.length, 0, 'signer never reached for substituted requests');
  } finally { await s.close(); }
});

test('missing, null and malformed required fields are refused', async () => {
  const s = await buildStack();
  try {
    const base = signBody();
    const variants: Array<[string, Record<string, unknown>]> = [];
    for (const field of ['transaction', 'digestHex', 'recipient', 'amountMicroCcd', 'agentId', 'walletId', 'network']) {
      const missing = { ...base }; delete missing[field];
      variants.push([`missing ${field}`, missing]);
      variants.push([`null ${field}`, { ...base, [field]: null }]);
    }
    variants.push(['null transaction fields', { ...base, transaction: { version: 1, header: null, payload: null, signatures: null } }]);
    variants.push(['amount with leading zeros', signBody(transferTx({ amount: '0500' }), { amountMicroCcd: '0500' })]);
    for (const [name, body] of variants) {
      s.policy.scriptDecisions('ALLOW');
      const res = await s.sign(body);
      notOk(res.status === 200, `${name} refused: ${JSON.stringify(res.body)}`);
    }
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

test('replay of a signed transaction is refused, including concurrently', async () => {
  const s = await buildStack();
  try {
    const body = signBody(transferTx({ nonce: 11 }));
    s.policy.scriptDecisions('ALLOW', 'ALLOW');
    eq((await s.sign(body)).status, 200, 'first signing succeeds');
    const replay = await s.sign(body);
    eq(replay.status, 409, 'replay refused: ' + JSON.stringify(replay.body));
    eq(s.signingCalls.length, 1, 'signer called once for replayed transaction');

    const concurrent = signBody(transferTx({ nonce: 12 }));
    s.policy.scriptDecisions('ALLOW', 'ALLOW');
    const [a, b] = await Promise.all([s.sign(concurrent), s.sign(concurrent)]);
    eq([a.status, b.status].sort().join(','), '200,409', 'concurrent duplicates sign at most once');
    eq(s.signingCalls.length, 2, 'signer called once for concurrent duplicates');
  } finally { await s.close(); }
});

test('policy and permission failures refuse without signing', async () => {
  const s = await buildStack();
  try {
    s.policy.scriptDecisions('THROW');
    notOk((await s.sign(signBody(transferTx({ nonce: 21 })))).status === 200, 'policy error refused');
    s.policy.scriptDecisions('DENY');
    notOk((await s.sign(signBody(transferTx({ nonce: 22 })))).status === 200, 'policy denial refused');
    s.permissionState.assess = 'deny';
    s.policy.scriptDecisions('ALLOW');
    notOk((await s.sign(signBody(transferTx({ nonce: 23 })))).status === 200, 'permission denial refused');
    s.permissionState.assess = 'throw';
    s.policy.scriptDecisions('ALLOW');
    const res = await s.sign(signBody(transferTx({ nonce: 24 })));
    notOk(res.status === 200, 'permission store error refused: ' + JSON.stringify(res.body));
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

test('approval consumption is bound to the transaction digest', async () => {
  const s = await buildStack();
  try {
    const tx = transferTx({ nonce: 31 });
    s.policy.scriptDecisions('REQUIRE_APPROVAL');
    const res = await s.sign({ ...signBody(tx), approvalToken: 'approval-ok' });
    eq(res.status, 200, 'approved signing succeeds: ' + JSON.stringify(res.body));
    eq(s.permissionState.consumeCalls.length, 1, 'approval consumed once');
    eq(s.permissionState.consumeCalls[0]!['context'], digestOf(tx), 'approval context is the signed digest');
    eq(s.permissionState.consumeCalls[0]!['recipient'], RECIPIENT, 'approval recipient from transaction');
    eq(s.permissionState.consumeCalls[0]!['amountMicroCcd'], '500', 'approval amount from transaction');
  } finally { await s.close(); }
});

test('locked vault refuses and the same transaction may retry after unlock', async () => {
  const s = await buildStack();
  try {
    const body = signBody(transferTx({ nonce: 41 }));
    s.vault.locked = true;
    s.policy.scriptDecisions('ALLOW');
    const locked = await s.sign(body);
    eq(locked.status, 423, 'locked vault refused');
    eq(locked.body.error, 'vault_locked', 'locked reason');
    s.vault.locked = false;
    s.policy.scriptDecisions('ALLOW');
    eq((await s.sign(body)).status, 200, 'retry after unlock succeeds');
  } finally { await s.close(); }
});

test('signing boundary refuses policy and signer argument mismatch', async () => {
  const { signWithPolicy } = await import('../src/pairing/signingBoundary.js');
  const tx = transferTx({ nonce: 51 });
  const intent = {
    sender: SENDER, recipient: RECIPIENT, amountMicroCcd: '500', type: 'transfer',
    nonce: 51, expiry: (tx.header as { expiry: number }).expiry, sponsor: SPONSOR,
    digestHex: digestOf(tx), energy: 635n,
  };
  let signerCalls = 0;
  const policy = new PolicyDouble();
  policy.scriptDecisions('ALLOW', 'ALLOW');
  const permissions = {
    assessSpend: () => ({ ok: true, reason: 'within_limits' }),
    consumeApproval: () => ({ ok: true, reason: 'consumed' }),
  };
  const base = {
    policy, permissions,
    signing: { signDigest: () => { signerCalls += 1; return { ok: true }; } },
    request: {
      agentId: AGENT, owner: OWNER, action: 'wallet.sign' as const, resource: 'w_a', network: CAIP2,
      recipient: RECIPIENT, amountMicroCcd: '500',
      domainCheck: () => ({ ok: true as const }),
    },
    intent,
    approvalContext: intent.digestHex,
  };
  const mismatchedDigest = await signWithPolicy({
    ...base,
    signArgs: {
      walletId: 'w_a', agentId: AGENT, ownerWalletAddress: OWNER, network: CAIP2,
      digest: Buffer.from('ab'.repeat(32), 'hex'), transaction: tx,
      params: { recipient: RECIPIENT, amountMicroCcd: '500' },
    },
  } as never);
  eq(mismatchedDigest.ok, false, 'boundary refuses a digest that is not the transaction digest');
  const mismatchedParams = await signWithPolicy({
    ...base,
    signArgs: {
      walletId: 'w_a', agentId: AGENT, ownerWalletAddress: OWNER, network: CAIP2,
      digest: Buffer.from(intent.digestHex, 'hex'), transaction: tx,
      params: { recipient: OTHER, amountMicroCcd: '1' },
    },
  } as never);
  eq(mismatchedParams.ok, false, 'boundary refuses signer params that differ from the authorized transaction');
  eq(signerCalls, 0, 'signer never reached');
});

test('agent signing service refuses a digest without its transaction', async () => {
  const { createAgentSigningService, mintAgentSigningAuthorization } = await import('../src/pairing/agentSigningService.js');
  const { InMemoryWalletKeyStore } = await import('../src/pairing/walletSigner.js');
  const keyStore = new InMemoryWalletKeyStore();
  const walletId = 'w_' + 'a1'.repeat(12);
  keyStore.ensure(walletId);
  const secret = 'ab'.repeat(32);
  const service = createAgentSigningService({ keyStore, network: CAIP2, allowedUid: 1000, authorizationSecret: secret });
  const digestHex = 'cd'.repeat(32);
  const res = await service.operate({
    protocolVersion: 1, requestId: 'req-1', operation: 'sign', walletId,
    digest: digestHex, authorization: mintAgentSigningAuthorization(secret, walletId, digestHex),
  });
  notOk(res.outcome === 'ok', 'digest-only service request refused');
  eq(res.reason, 'transaction_required', 'refusal names the missing transaction');
});

test('no HTTP or runtime path reaches operator-only signing', async () => {
  for (const path of ['../src/pairing/server.ts', '../src/pairing/signingBoundary.ts', '../src/pairing/embeddedWalletContext.ts', '../src/x402/agentSenderSigning.ts']) {
    const src = readFileSync(new URL(path, import.meta.url), 'utf8');
    notOk(src.includes('signOperatorDigest'), `${path} does not call operator signing`);
  }
  const server = readFileSync(new URL('../src/pairing/server.ts', import.meta.url), 'utf8');
  notOk(server.includes('recipient === undefined || amountMicroCcd === undefined'), 'no missing-parameter allowance in runtime signing');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`runtime-sign-transaction-binding: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
