/**
 * Agent provisioning: state machine, idempotency, and the pairing-server
 * join (`provisioning` + `deploymentStatus` on the wallet wire shape,
 * GET /api/wallet/provisioning).
 *
 * Rules pinned here (see src/pairing/agentProvisioning.ts):
 *   - the address is real ONLY when the state is `confirmed` or
 *     `payment_ready` — a `prepared` attempt's expected address is
 *     never presented as an account;
 *   - the stored build JSON (commitment randomness) is never served:
 *     no response body may contain it, a sign digest, or the word
 *     `randomness` as a served value;
 *   - transitions follow the state machine; a re-run reuses a matching
 *     unexpired `prepared` attempt instead of reserving new identity
 *     numbers.
 *
 * Fixture data only — no chain, no broadcast, no signing, no vault.
 * The step-1 build below is a fabricated shape (cast), never SDK
 * output: it exercises the store + serialisation, not the builder.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-provisioning.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import {
  ProvisioningStore,
  confirmStep1Attempt,
  deriveProvisioningState,
  prepareStep1Attempt,
  submitStep1Attempt,
} from '../src/pairing/agentProvisioning.js';
import { AccountAddress, TransactionExpiry } from '@concordium/web-sdk';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name, fn) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const AGENT_KEY = 'aa'.repeat(32);
const RECOVERY_KEY = 'bb'.repeat(32);
const NOW_SEC = 1_790_000_000;
// Owner-scoped reads (PR1): the harness server carries a session manager and
// the get() helper presents the OWNER bearer like the real SPA does.
const SESSIONS = new SessionManager();
const OWNER_TOKEN = SESSIONS.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'prov-test' }).token;

function walletRecord(over: Partial<WalletRecord> = {}): WalletRecord {
  return {
    walletId: 'w_' + 'a1'.repeat(12),
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: null,
    signingPublicKeyHex: AGENT_KEY,
    status: 'active',
    fundingStatus: 'unfunded',
    balanceMicroCcd: null,
    createdAt: NOW_SEC,
    updatedAt: NOW_SEC,
    deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed',
    credentialIndex: null,
    threshold: null,
    pendingSigningPublicKeyHex: null,
    recoveryPublicKeyHex: RECOVERY_KEY,
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryIdentityCredentialIndex: null,
    ...over,
  };
}

/** Fabricated step-1 build shape (never SDK output) for store tests. */
function fakeBuild() {
  return {
    credentialIndex: 3,
    expiryEpochSeconds: NOW_SEC + 3600,
    deployment: { expiry: {}, unsignedCdi: {} },
    signDigestHex: 'cd'.repeat(32),
    expectedAccountAddress: SENDER,
    credentialId: 'ab'.repeat(48),
    deploymentJsonBytes: 123,
    blockEnergyNRG: 54100n,
    transactionFeeMicroCcd: 0n,
    maxEnergyNRG: null,
    estimatedFeeMicroCcd: null,
    randomness: {},
  } as never;
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function startServer(deps: Parameters<typeof createPairingHandler>[0]): Promise<ServerHandle> {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function handlerDeps(over: Record<string, unknown> = {}) {
  return {
    store: null as never,
    session: new WalletSession(),
    sessions: SESSIONS,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    ...over,
  } as Parameters<typeof createPairingHandler>[0];
}

// ─── server join: /api/wallets ─────────────────────────────────────────────

test('01. list joins a prepared attempt: provisioning prepared, address null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-join-'));
  try {
    const walletStore = new WalletStore({ path: ':memory:' });
    const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const w = walletRecord();
    walletStore.save(w, 'created', 'test');
    provisioning.createPreparedAttempt({
      walletId: w.walletId,
      agentId: w.agentId,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      identityCredentialIndex: 3 as never,
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      build: fakeBuild(),
      nowSec: NOW_SEC,
    });
    const walletManager = {
      listByOwner: (owner: string) => walletStore.listByOwner(owner),
      get: (id: string) => walletStore.get(id),
      events: (id: string, n: number) => walletStore.events(id, n),
    } as never;
    const { port, close } = await startServer(handlerDeps({ walletManager, provisioning }));
    try {
      const { status, body } = await get(port, `/api/wallets?owner=${OWNER}`);
      eq(status, 200, 'list 200');
      eq(body.wallets.length, 1, 'one wallet');
      const listed = body.wallets[0];
      eq(listed.deploymentStatus, 'not_deployed', 'deploymentStatus carried');
      eq(listed.provisioning.state, 'prepared', 'derived prepared');
      eq(listed.provisioning.accountAddress, null, 'expected address is NOT an account');
      ok(listed.provisioning.detail.includes('3'), 'detail names the credential index');
      ok(!JSON.stringify(body).includes('buildJson'), 'no build JSON served');
      ok(!JSON.stringify(body).includes('randomness'), 'no randomness served');
    } finally {
      await close();
    }
    walletStore.close();
    provisioning.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. list with no attempt reports not_started, address null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-join-'));
  try {
    const walletStore = new WalletStore({ path: ':memory:' });
    const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    walletStore.save(walletRecord(), 'created', 'test');
    const walletManager = {
      listByOwner: (owner: string) => walletStore.listByOwner(owner),
      get: (id: string) => walletStore.get(id),
      events: (id: string, n: number) => walletStore.events(id, n),
    } as never;
    const { port, close } = await startServer(handlerDeps({ walletManager, provisioning }));
    try {
      const { body } = await get(port, `/api/wallets?owner=${OWNER}`);
      eq(body.wallets[0].provisioning.state, 'not_started', 'not_started');
      eq(body.wallets[0].provisioning.accountAddress, null, 'no address');
    } finally {
      await close();
    }
    walletStore.close();
    provisioning.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03. step1_deployed wallet record with no attempt reports confirmed with the address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-join-'));
  try {
    const walletStore = new WalletStore({ path: ':memory:' });
    const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    walletStore.save(
      walletRecord({ deploymentStatus: 'step1_deployed', accountAddress: SENDER, fundingStatus: 'funded' }),
      'created',
      'test',
    );
    const walletManager = {
      listByOwner: (owner: string) => walletStore.listByOwner(owner),
      get: (id: string) => walletStore.get(id),
      events: (id: string, n: number) => walletStore.events(id, n),
    } as never;
    const { port, close } = await startServer(handlerDeps({ walletManager, provisioning }));
    try {
      const { body } = await get(port, `/api/wallets?owner=${OWNER}`);
      eq(body.wallets[0].provisioning.state, 'confirmed', 'confirmed from wallet record');
      eq(body.wallets[0].provisioning.accountAddress, SENDER, 'confirmed address is real');
    } finally {
      await close();
    }
    walletStore.close();
    provisioning.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('04. GET /api/wallet/provisioning returns the derived state plus a randomness-free attempt summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-join-'));
  try {
    const walletStore = new WalletStore({ path: ':memory:' });
    const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const w = walletRecord();
    walletStore.save(w, 'created', 'test');
    const attempt = provisioning.createPreparedAttempt({
      walletId: w.walletId,
      agentId: w.agentId,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      identityCredentialIndex: 3 as never,
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      build: fakeBuild(),
      nowSec: NOW_SEC,
    });
    const walletManager = {
      listByOwner: (owner: string) => walletStore.listByOwner(owner),
      get: (id: string) => walletStore.get(id),
      events: (id: string, n: number) => walletStore.events(id, n),
    } as never;
    const { port, close } = await startServer(handlerDeps({ walletManager, provisioning }));
    try {
      const { status, body } = await get(port, `/api/wallet/provisioning?walletId=${w.walletId}`);
      eq(status, 200, 'provisioning 200');
      eq(body.deploymentStatus, 'not_deployed', 'deploymentStatus carried');
      eq(body.provisioning.state, 'prepared', 'derived prepared');
      eq(body.attempt.attemptId, attempt.attemptId, 'attempt id');
      eq(body.attempt.state, 'prepared', 'attempt state');
      eq(body.attempt.identityCredentialIndex, 3, 'attempt index');
      eq(body.attempt.recoveryIdentityCredentialIndex, 4, 'reserved recovery index');
      const text = JSON.stringify(body);
      notOk(text.includes('buildJson'), 'no buildJson');
      notOk(text.includes('randomness'), 'no randomness');
      notOk(text.includes('cd'.repeat(32)), 'no sign digest');
      const missing = await get(port, '/api/wallet/provisioning?walletId=w_missing');
      eq(missing.status, 404, 'unknown wallet 404');
      const noParam = await get(port, '/api/wallet/provisioning');
      eq(noParam.status, 400, 'missing walletId 400');
    } finally {
      await close();
    }
    walletStore.close();
    provisioning.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('05. without a wired store the list reports provisioning null and the route fails closed', async () => {
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord(), 'created', 'test');
  const walletManager = {
    listByOwner: (owner: string) => walletStore.listByOwner(owner),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
  } as never;
  const { port, close } = await startServer(handlerDeps({ walletManager }));
  try {
    const { body } = await get(port, `/api/wallets?owner=${OWNER}`);
    eq(body.wallets[0].provisioning, null, 'provisioning null when unwired');
    eq(body.wallets[0].deploymentStatus, 'not_deployed', 'deploymentStatus still carried');
    const r = await get(port, `/api/wallet/provisioning?walletId=${walletRecord().walletId}`);
    eq(r.status, 503, 'provisioning route 503 when unwired');
    eq(r.body.error, 'provisioning_unavailable', 'names the missing store');
  } finally {
    await close();
  }
  walletStore.close();
});

test('06. deriveProvisioningState: address only real when confirmed or payment_ready', () => {
  const prepared = deriveProvisioningState(
    { accountAddress: null, deploymentStatus: 'not_deployed' },
    {
      attemptId: 'a1',
      walletId: 'w1',
      agentId: '1004',
      ownerWalletAddress: OWNER,
      network: CAIP2,
      state: 'prepared',
      identityCredentialIndex: 3 as never,
      recoveryIdentityCredentialIndex: 4 as never,
      expectedAccountAddress: SENDER,
      credentialId: 'ab'.repeat(48),
      signDigestHex: 'cd'.repeat(32),
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      txHash: null,
      buildJson: null,
      failureReason: null,
      createdAt: NOW_SEC,
      updatedAt: NOW_SEC,
    },
  );
  eq(prepared.state, 'prepared', 'prepared');
  eq(prepared.accountAddress, null, 'prepared address is null');
  const confirmed = deriveProvisioningState(
    { accountAddress: SENDER, deploymentStatus: 'step1_deployed' },
    null,
    { ready: true },
  );
  eq(confirmed.state, 'payment_ready', 'ready when readiness reports ready');
  eq(confirmed.accountAddress, SENDER, 'ready address is real');
});

test('07. list never serves the stored balance: no balanceMicroCcd key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-join-'));
  try {
    const walletStore = new WalletStore({ path: ':memory:' });
    const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    // A stale stored balance must not leak out as a balance, even
    // though the record still carries one.
    walletStore.save(walletRecord({ balanceMicroCcd: '18131047160' }), 'created', 'test');
    const walletManager = {
      listByOwner: (owner: string) => walletStore.listByOwner(owner),
      get: (id: string) => walletStore.get(id),
      events: (id: string, n: number) => walletStore.events(id, n),
    } as never;
    const { port, close } = await startServer(handlerDeps({ walletManager, provisioning }));
    try {
      const { body } = await get(port, `/api/wallets?owner=${OWNER}`);
      notOk('balanceMicroCcd' in body.wallets[0], 'stored balance is not serialised');
      notOk(JSON.stringify(body).includes('18131047160'), 'stale value appears nowhere');
      const one = await get(port, `/api/wallet?walletId=${body.wallets[0].walletId}`);
      notOk('balanceMicroCcd' in one.body.wallet, 'detail omits it too');
    } finally {
      await close();
    }
    walletStore.close();
    provisioning.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── prepare / submit / confirm with a stubbed build + fake chain ──────────

/** Shape-valid (not proof-valid) identity + crypto params for the stubbed build. */
const fakeIdentity = {
  identityProvider: { ipInfo: { ipIdentity: 0 }, arsInfos: {} },
  identityObject: {},
  prfKey: '11'.repeat(32),
  idCredSecret: '22'.repeat(32),
  randomness: '33'.repeat(32),
};
const fakeCryptoParams = {
  onChainCommitmentKey: 'aa',
  bulletproofGenerators: 'bb',
  genesisString: 'Concordium Testnet Version 5',
};

/** Build deps that never touch WASM: a fabricated payload, zero digest, fixed address. */
const stubBuildDeps = {
  createPayload: () => ({
    expiry: TransactionExpiry.fromEpochSeconds(NOW_SEC + 3600),
    unsignedCdi: { credId: 'ab'.repeat(48) },
    randomness: {},
  }),
  signDigest: () => new Uint8Array(32),
  deriveAddress: () => AccountAddress.fromBase58(SENDER),
} as never;

function prepareArgs(over: Record<string, unknown> = {}) {
  return {
    walletId: walletRecord().walletId,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    buildInput: {
      identity: fakeIdentity,
      cryptographicParameters: fakeCryptoParams,
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      credentialIndex: 3,
      expiryEpochSeconds: NOW_SEC + 3600,
      network: CAIP2,
      genesisHash: GENESIS,
      now: () => NOW_SEC * 1000,
    },
    buildDeps: stubBuildDeps,
    now: () => NOW_SEC * 1000,
    ...over,
  } as Parameters<typeof prepareStep1Attempt>[1];
}

/** Fake chain client: finalised account creation at the expected address. */
function fakeChain(outcome: Record<string, unknown>) {
  return {
    getBlockItemStatus: async () => outcome,
    getAccountInfo: async () => ({ accountAddress: SENDER }),
  } as never;
}

test('08. prepare → submit → confirm (fake chain): address becomes real only at confirmed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-confirm-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const prepared = prepareStep1Attempt(store, prepareArgs());
    ok(prepared.ok, 'prepare ok');
    if (!prepared.ok) return;
    eq(prepared.reused, false, 'first prepare is fresh');
    eq(prepared.build.expectedAccountAddress, SENDER, 'build expects the sender address');
    eq(prepared.build.transactionFeeMicroCcd, 0n, 'step-1 fee is exactly zero');
    const derivedPrepared = deriveProvisioningState({ accountAddress: null, deploymentStatus: 'not_deployed' }, store.getActiveAttempt(prepared.attempt.walletId));
    eq(derivedPrepared.accountAddress, null, 'prepared address is NOT real');
    const submitted = submitStep1Attempt(store, prepared.attempt.attemptId, 'ff'.repeat(32));
    ok(submitted.ok, 'submit ok');
    if (!submitted.ok) return;
    eq(store.getAttempt(prepared.attempt.attemptId)!.state, 'submitted', 'state submitted');
    const outcome = await confirmStep1Attempt(fakeChain({
      status: 'finalized',
      outcome: { blockHash: 'ee'.repeat(32), summary: { type: 'accountCreation', address: SENDER } },
    }), store.getAttempt(prepared.attempt.attemptId)!);
    eq(outcome.outcome, 'confirmed', 'chain confirms');
    store.transition(prepared.attempt.attemptId, 'confirmed', { detail: outcome.detail });
    const derivedConfirmed = deriveProvisioningState({ accountAddress: SENDER, deploymentStatus: 'step1_deployed' }, store.getActiveAttempt(prepared.attempt.walletId));
    eq(derivedConfirmed.state, 'confirmed', 'confirmed state');
    eq(derivedConfirmed.accountAddress, SENDER, 'confirmed address IS real');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('09. prepare is idempotent: same inputs reuse, different index supersedes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-idem-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const first = prepareStep1Attempt(store, prepareArgs());
    ok(first.ok, 'first prepare ok');
    if (!first.ok) return;
    const second = prepareStep1Attempt(store, prepareArgs());
    ok(second.ok, 'second prepare ok');
    if (!second.ok) return;
    eq(second.reused, true, 'second prepare reuses');
    eq(second.attempt.attemptId, first.attempt.attemptId, 'same attempt id');
    const third = prepareStep1Attempt(store, prepareArgs({
      buildInput: { ...prepareArgs().buildInput, credentialIndex: 5 },
    }));
    ok(third.ok, 'different index prepares');
    if (!third.ok) return;
    eq(third.reused, false, 'different index is fresh');
    eq(store.getAttempt(first.attempt.attemptId)!.state, 'failed', 'old attempt superseded');
    eq(store.getAttempt(first.attempt.attemptId)!.failureReason, 'prepared_superseded', 'supersede reason recorded');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. transitions refuse invalid jumps: prepared cannot skip submitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-trans-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const prepared = prepareStep1Attempt(store, prepareArgs());
    ok(prepared.ok, 'prepare ok');
    if (!prepared.ok) return;
    let threw = false;
    try {
      store.transition(prepared.attempt.attemptId, 'confirmed', { detail: 'skip' });
    } catch {
      threw = true;
    }
    ok(threw, 'prepared -> confirmed throws');
    eq(store.getAttempt(prepared.attempt.attemptId)!.state, 'prepared', 'state unchanged after refused jump');
    store.transition(prepared.attempt.attemptId, 'submitted', { txHash: 'ff'.repeat(32) });
    threw = false;
    try {
      store.transition(prepared.attempt.attemptId, 'prepared', { detail: 'back' });
    } catch {
      threw = true;
    }
    ok(threw, 'submitted -> prepared throws');
    store.transition(prepared.attempt.attemptId, 'confirmed', { detail: 'ok' });
    eq(store.getAttempt(prepared.attempt.attemptId)!.state, 'confirmed', 'submitted -> confirmed ok');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11. used numbers: prepared reserves the pair; superseded frees it, submit-failed keeps it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-used-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const first = prepareStep1Attempt(store, prepareArgs());
    ok(first.ok, 'prepare ok');
    if (!first.ok) return;
    eq(JSON.stringify(store.usedIdentityNumbers(OWNER, CAIP2)), JSON.stringify([3, 4]), 'prepared reserves 3+4');
    // A second prepare with a different index supersedes the first.
    const second = prepareStep1Attempt(store, prepareArgs({
      buildInput: { ...prepareArgs().buildInput, credentialIndex: 5 },
    }));
    ok(second.ok, 'second prepare ok');
    eq(JSON.stringify(store.usedIdentityNumbers(OWNER, CAIP2)), JSON.stringify([5, 6]), 'superseded attempt frees 3+4');
    store.transition(second.attempt.attemptId, 'submitted', { txHash: 'ff'.repeat(32) });
    store.transition(second.attempt.attemptId, 'failed', { reason: 'submission_failed', detail: 'node may have received it' });
    eq(JSON.stringify(store.usedIdentityNumbers(OWNER, CAIP2)), JSON.stringify([5, 6]), 'submit-failed keeps 5+6 reserved');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. confirm outcomes: rejected → failed, received → pending, wrong address → failed, unknown summary → unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prov-outcomes-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    const prepared = prepareStep1Attempt(store, prepareArgs());
    ok(prepared.ok, 'prepare ok');
    if (!prepared.ok) return;
    submitStep1Attempt(store, prepared.attempt.attemptId, 'ff'.repeat(32));
    const attempt = () => store.getAttempt(prepared.attempt.attemptId)!;
    const rejected = await confirmStep1Attempt(fakeChain({
      status: 'finalized',
      outcome: { blockHash: 'ee'.repeat(32), summary: { type: 'accountTransaction', transactionType: 'failed', rejectReason: { reason: 'x' } } },
    }), attempt());
    eq(rejected.outcome, 'failed', 'rejected tx fails');
    const received = await confirmStep1Attempt(fakeChain({ status: 'received' }), attempt());
    eq(received.outcome, 'pending', 'received is pending');
    const wrongAddress = await confirmStep1Attempt(fakeChain({
      status: 'finalized',
      outcome: { blockHash: 'ee'.repeat(32), summary: { type: 'accountCreation', address: OWNER } },
    }), attempt());
    eq(wrongAddress.outcome, 'failed', 'wrong address fails');
    const unknownSummary = await confirmStep1Attempt(fakeChain({
      status: 'finalized',
      outcome: { blockHash: 'ee'.repeat(32), summary: { type: 'somethingNew' } },
    }), attempt());
    eq(unknownSummary.outcome, 'unknown', 'unrecognized summary is unknown, never a false failure');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
console.log(`\nagent-provisioning: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
