/**
 * Agent A signing & custody boundary tests (Workstream B — Testnet Agent
 * Wallet Activation sprint).
 *
 * Proves, end to end, that Agent A's signing boundary is exactly:
 *   IPC peer / HMAC authorization → custody state → permission + spending
 *   limits → transaction validation → sign with A's own key only.
 *
 * Covers:
 *   - one independent key per agent (distinct files, distinct contents,
 *     signatures verify only against the owning key),
 *   - the key is bound to the wallet/account record (readiness
 *     `signing_binding` verified / mismatch; signDigest's signature
 *     verifies against the record's bound public key),
 *   - HMAC single-use + 60s TTL + wallet/digest binding, uid-0
 *     construction refusal (the real-socket peer check is in
 *     `agent-signing-service-ipc.test.mts`, 5/5 as ubuntu),
 *   - permission + spending limits checked before signing, with the exact
 *     refusal reason and no `wallet_signed` audit event on refusal,
 *   - custody state (suspended / revoked / absent) and incident pause
 *     enforced; pause/revoke block signing,
 *   - transaction validation at the service: Transfer / TransferWithMemo
 *     only; DeployModule → unsupported_transaction_type;
 *     UpdateCredentialKeys (type 13) cannot even be submitted
 *     (invalid_transaction — the pinned SDK's signableFromJSON rejects
 *     the type); expiry / energy / digest-mismatch refusals,
 *   - the owner key cannot sign an agent payment; removing A's key never
 *     falls back to B's key,
 *   - session disconnect does not interrupt an authorized autonomous
 *     payment (signing is not session-gated, by design).
 *
 * Deliberately NOT duplicated here (covered by sibling suites):
 *   - A/B cross-agent matrix at manager + service level
 *     (`agent-b-isolation-fixtures.test.mts`),
 *   - the full authorization-protocol matrix
 *     (`agent-signing-service.test.mts`),
 *   - the pipeline-level "no nonce fetched for a refused payment" proof
 *     (`a2a-autonomous-x402.test.mts`).
 *
 * Offline. No node, no transaction, no broadcast. Temp fixture keys only,
 * deleted afterwards. No secret material is ever printed.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { randomBytes, generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, signMessage, Transaction } from '@concordium/web-sdk';
import { AccountTransactionV1 } from '@concordium/web-sdk/transactions';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore, InMemoryWalletKeyStore, type WalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager, InMemoryPermissionBackend, type AgentPermission } from '../src/pairing/permissions.js';
import {
  createAgentSigningService,
  mintAgentSigningAuthorization,
  type AgentSigningRequest,
} from '../src/pairing/agentSigningService.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';

const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RECOVERY_KEY = '22'.repeat(32);
const NOW = 1_782_720_000; // fixed epoch seconds for the service tests
const SECRET = randomBytes(32).toString('hex');
const WALLET_A = 'w_' + 'a1'.repeat(12);
const WALLET_B = 'w_' + 'b2'.repeat(12);
const DIGEST = new Uint8Array(Buffer.from('ab'.repeat(32), 'hex'));
const INCIDENT_REASON = 'agent key compromised';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── service helpers ─────────────────────────────────────────────────────────

function makeService(over: { maxEnergy?: bigint; allowedUid?: number } = {}) {
  return createAgentSigningService({
    keyStore: new InMemoryWalletKeyStore(),
    network: CAIP2,
    allowedUid: over.allowedUid ?? 1000,
    authorizationSecret: SECRET,
    now: () => NOW * 1000,
    ...(over.maxEnergy !== undefined ? { maxEnergy: over.maxEnergy } : {}),
  });
}

function auth(walletId: string, digest: string, over: { expiresAt?: number } = {}) {
  return mintAgentSigningAuthorization(SECRET, walletId, digest, over.expiresAt ?? NOW * 1000 + 60_000);
}

function signReq(over: Partial<AgentSigningRequest> = {}): AgentSigningRequest {
  return {
    protocolVersion: 1,
    requestId: 'r_' + randomBytes(6).toString('hex'),
    operation: 'sign',
    walletId: WALLET_A,
    digest: 'ab'.repeat(32),
    ...over,
  } as AgentSigningRequest;
}

function verifySig(pubHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')]);
  return edVerify(null, Buffer.from(digest), createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex'));
}

/** Independent digest computation (raw SDK calls, not the module helper). */
function digestOf(tx: Record<string, unknown>): string {
  return Buffer.from(AccountTransactionV1.signDigest(
    Transaction.preFinalized(Transaction.signableFromJSON(tx as never)),
  )).toString('hex');
}

/** Signable fixture: Agent A's account → provider payTo, sponsor pays the fee. */
const fixtureTx = (over: Record<string, unknown> = {}) => ({
  version: 1,
  header: {
    sender: AGENT_ACCOUNT,
    nonce: 7,
    expiry: NOW + 200,
    executionEnergyAmount: 300,
    numSignatures: 1,
    sponsor: { account: FEE_PAYER, numSignatures: 1 },
  },
  payload: { type: 'transfer', toAddress: PAY_TO, amount: '1' },
  signatures: { sender: { 0: { 0: 'aa'.repeat(64) } }, sponsor: {} },
  ...over,
});

function result<T>(res: { result: unknown }): T {
  return res.result as T;
}

// ── manager helpers (same fixtures as agent-payment-readiness.test.mts) ─────

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }), rawPub };
}

function permissionRecord(over: Partial<AgentPermission> & { network?: string } = {}): AgentPermission {
  return {
    pairingId: 'p1',
    agentId: '1004',
    walletAddress: OWNER,
    network: CAIP2,
    enabled: true,
    paused: false,
    revoked: false,
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    createdAt: 1_000_000_000,
    updatedAt: 1_000_000_000,
    dailySpent: new Map(),
    periodStart: Math.floor(1_000_000_000 / 86400) * 86400,
    periodSpent: 0n,
    reservations: new Map(),
    approvals: new Map(),
    ...over,
  };
}

function permissionsWith(records: AgentPermission[]): PermissionManager {
  const backend = new InMemoryPermissionBackend();
  for (const r of records) backend.savePermission(r);
  return new PermissionManager({ backend, now: () => 1_000_000_000_000 });
}

function managerWith(
  keyStore: WalletKeyStore = new InMemoryWalletKeyStore(),
  opts: { permissions?: PermissionManager | null } = {},
) {
  const store = new WalletStore({ path: ':memory:' });
  const mgr = new AgenticWalletManager({
    store,
    keyStore,
    ...(opts.permissions !== null
      ? { permissions: opts.permissions ?? permissionsWith([permissionRecord()]) }
      : {}),
    sponsorReadiness: () => 'ready' as const,
    now: () => 1_000_000_000_000,
  });
  return { store, mgr, keyStore };
}

async function provision(mgr: AgenticWalletManager, agent = '1004') {
  const { wallet, ownerPubHex } = await provisionWithKey(mgr, agent);
  return { wallet, ownerPubHex };
}

/** Like provision(), but also returns the owner's challenge-signing public key. */
async function provisionWithKey(mgr: AgenticWalletManager, agent = '1004') {
  const { signer, accountInfo, rawPub } = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const r = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision failed: ${(r as { reason: string }).reason}`);
  return { wallet: r.wallet, ownerPubHex: rawPub };
}

/** Fully-provisioned wallet: funded + agent credential deployed + recovery verified. */
async function provisionedWallet(mgr: AgenticWalletManager, agent = '1004') {
  const { wallet: w } = await provision(mgr, agent);
  mgr.recordFunding(w.walletId, 1_000_000n, OWNER);
  mgr.recordDeploymentStatus(w.walletId, 'step2_deployed', { credentialIndex: 0, threshold: 1, recoveryPublicKeyHex: RECOVERY_KEY });
  mgr.recordRecoveryStatus(w.walletId, 'verified');
  return w;
}

/** Like provisionedWallet, but asserts the fixture is actually ready. */
async function readyWallet(mgr: AgenticWalletManager, agent = '1004') {
  const w = await provisionedWallet(mgr, agent);
  const r = mgr.getPaymentReadiness(w.walletId);
  if (!r.ready) throw new Error(`fixture wallet not ready: ${r.missing.join(',')}`);
  return w;
}

function signArgs(walletId: string, over: Record<string, unknown> = {}) {
  return {
    walletId,
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    digest: DIGEST,
    params: { recipient: PAY_TO, amountMicroCcd: '1', context: 'x402' },
    ...over,
  } as Parameters<AgenticWalletManager['signDigest']>[0];
}

function openIncident(mgr: AgenticWalletManager, walletId: string) {
  const begun = mgr.beginCompromiseIncident(walletId, { reason: INCIDENT_REASON, authorizedBy: OWNER });
  if (!begun.ok) throw new Error(`begin failed: ${(begun as { reason: string }).reason}`);
  return begun.incident;
}

// ── 1. one independent key per agent ────────────────────────────────────────

test('01. A and B have distinct key files with distinct contents and distinct public keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-keys-'));
  try {
    const store = new FileWalletKeyStore(dir);
    store.ensure(WALLET_A);
    store.ensure(WALLET_B);
    const aFile = readFileSync(join(dir, `${WALLET_A}.key`), 'utf8');
    const bFile = readFileSync(join(dir, `${WALLET_B}.key`), 'utf8');
    notOk(aFile === bFile, 'key file contents differ');
    eq((statSync(join(dir, `${WALLET_A}.key`)).mode & 0o777), 0o600, 'key file 0o600');
    eq((statSync(dir).mode & 0o777), 0o700, 'key dir 0o700');
    const pubA = store.keyState(WALLET_A).publicKeyHex;
    const pubB = store.keyState(WALLET_B).publicKeyHex;
    ok(pubA !== null && pubB !== null && pubA !== pubB, 'public keys differ');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. A’s service signature verifies only against A’s public key; B’s only against B’s', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-a', operation: 'create_key', walletId: WALLET_A });
  await service.operate({ protocolVersion: 1, requestId: 'c-b', operation: 'create_key', walletId: WALLET_B });
  const pubA = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-a', operation: 'get_public_key', walletId: WALLET_A })).publicKeyHex;
  const pubB = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-b', operation: 'get_public_key', walletId: WALLET_B })).publicKeyHex;
  const digest = 'ab'.repeat(32);
  const sigA = await service.operate(signReq({ requestId: 's-a', walletId: WALLET_A, digest, authorization: auth(WALLET_A, digest) }));
  eq(sigA.outcome, 'ok', 'A signs');
  ok(verifySig(pubA, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(sigA).signature[0][0]), 'A’s signature verifies against A’s key');
  notOk(verifySig(pubB, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(sigA).signature[0][0]), 'A’s signature does NOT verify against B’s key');
  const sigB = await service.operate(signReq({ requestId: 's-b', walletId: WALLET_B, digest, authorization: auth(WALLET_B, digest) }));
  eq(sigB.outcome, 'ok', 'B signs');
  ok(verifySig(pubB, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(sigB).signature[0][0]), 'B’s signature verifies against B’s key');
  notOk(verifySig(pubA, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(sigB).signature[0][0]), 'B’s signature does NOT verify against A’s key');
});

// ── 2. key bound to the wallet / account ────────────────────────────────────

test('03. signDigest’s signature verifies against the record’s bound public key', async () => {
  const { store, mgr } = managerWith();
  const w = await readyWallet(mgr);
  const txDigest = digestOf(fixtureTx());
  const signed = mgr.signDigest(signArgs(w.walletId, {
    digest: new Uint8Array(Buffer.from(txDigest, 'hex')),
    params: { recipient: PAY_TO, amountMicroCcd: '1', context: 'x402' },
  }));
  ok(signed.ok, 'authorized sign succeeds');
  if (!signed.ok) return;
  const record = mgr.get(w.walletId)!;
  eq(signed.publicKeyHex, record.signingPublicKeyHex, 'returned key is the record’s bound key');
  ok(verifySig(record.signingPublicKeyHex, Buffer.from(txDigest, 'hex'), signed.signature[0][0]), 'signature verifies against the bound key');
  const otherPub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  notOk(verifySig(otherPub, Buffer.from(txDigest, 'hex'), signed.signature[0][0]), 'signature does NOT verify against an unrelated key');
  ok(store.events(w.walletId, 10).some((e) => e.event === 'wallet_signed'), 'wallet_signed audit event recorded');
});

test('04. readiness signing_binding is verified for the bound key, mismatch when the stored key is replaced', async () => {
  const keyStore = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(keyStore);
  const w = await readyWallet(mgr);
  eq(mgr.getPaymentReadiness(w.walletId).signingBinding, 'verified', 'bound key verifies');
  keyStore.remove(w.walletId);
  keyStore.ensure(w.walletId); // a NEW keypair — the record still names the old public key
  const r = mgr.getPaymentReadiness(w.walletId);
  eq(r.ready, false, 'not ready after the key swap');
  eq(r.missing.join(','), 'signing_binding', 'only the binding is missing');
  eq(r.signingKey, 'stored', 'a key is stored');
  eq(r.signingBinding, 'mismatch', 'stored key is not the record key');
});

test('05. signDigest binding matrix: unknown wallet, wrong agent, wrong owner, wrong network', async () => {
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);
  const unknown = mgr.signDigest(signArgs('w_' + 'ff'.repeat(12)));
  eq(unknown.ok, false, 'unknown wallet refused');
  eq((unknown as { reason: string }).reason, 'wallet_not_found', 'wallet_not_found');
  const wrongAgent = mgr.signDigest(signArgs(w.walletId, { agentId: '1005' }));
  eq(wrongAgent.ok, false, 'wrong agent refused');
  eq((wrongAgent as { reason: string }).reason, 'agent_mismatch', 'agent_mismatch');
  const wrongOwner = mgr.signDigest(signArgs(w.walletId, { ownerWalletAddress: FEE_PAYER }));
  eq(wrongOwner.ok, false, 'wrong owner refused');
  eq((wrongOwner as { reason: string }).reason, 'owner_mismatch', 'owner_mismatch');
  const wrongNetwork = mgr.signDigest(signArgs(w.walletId, { network: MAINNET_CAIP2 }));
  eq(wrongNetwork.ok, false, 'wrong network refused');
  eq((wrongNetwork as { reason: string }).reason, 'wrong_network', 'wrong_network');
});

// ── 3. IPC auth + HMAC authorization ────────────────────────────────────────

test('06. service construction refuses uid 0 and a short secret', () => {
  let threw = false;
  try {
    createAgentSigningService({ keyStore: new InMemoryWalletKeyStore(), network: CAIP2, allowedUid: 0, authorizationSecret: SECRET });
  } catch (e) {
    threw = true;
    ok(/allowedUid/.test((e as Error).message), 'reason names the uid');
  }
  ok(threw, 'uid 0 refused at construction');
  threw = false;
  try {
    createAgentSigningService({ keyStore: new InMemoryWalletKeyStore(), network: CAIP2, allowedUid: 1000, authorizationSecret: 'short' });
  } catch (e) {
    threw = true;
    ok(/authorizationSecret/.test((e as Error).message), 'reason names the secret');
  }
  ok(threw, 'short secret refused at construction');
});

test('07. HMAC: wrong secret, tampered token, wrong wallet, wrong digest, expired, replay', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const digest = 'ab'.repeat(32);
  const token = auth(WALLET_A, digest);
  const wrongSecret = mintAgentSigningAuthorization(randomBytes(32).toString('hex'), WALLET_A, digest, NOW * 1000 + 60_000);
  const r1 = await service.operate(signReq({ requestId: 's-1', authorization: wrongSecret }));
  eq(r1.outcome, 'rejected', 'wrong secret rejected');
  eq(r1.reason, 'authorization_invalid', 'authorization_invalid');
  const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');
  const r2 = await service.operate(signReq({ requestId: 's-2', authorization: tampered }));
  eq(r2.outcome, 'rejected', 'tampered token rejected');
  eq(r2.reason, 'authorization_invalid', 'authorization_invalid');
  const r3 = await service.operate(signReq({ requestId: 's-3', authorization: auth(WALLET_B, digest) }));
  eq(r3.outcome, 'rejected', 'authorization for another wallet rejected');
  eq(r3.reason, 'authorization_mismatch', 'authorization_mismatch');
  const r4 = await service.operate(signReq({ requestId: 's-4', authorization: auth(WALLET_A, 'cd'.repeat(32)) }));
  eq(r4.outcome, 'rejected', 'authorization for another digest rejected');
  eq(r4.reason, 'authorization_mismatch', 'authorization_mismatch');
  const expired = auth(WALLET_A, digest, { expiresAt: NOW * 1000 - 1 });
  const r5 = await service.operate(signReq({ requestId: 's-5', authorization: expired }));
  eq(r5.outcome, 'rejected', 'expired authorization rejected');
  eq(r5.reason, 'authorization_expired', 'authorization_expired');
  const first = await service.operate(signReq({ requestId: 's-6', authorization: token }));
  eq(first.outcome, 'ok', 'first use signs');
  const second = await service.operate(signReq({ requestId: 's-7', authorization: token }));
  eq(second.outcome, 'rejected', 'second use rejected');
  eq(second.reason, 'authorization_replayed', 'authorization_replayed');
});

// ── 4. permission + spending limits before signing ──────────────────────────

test('08. no permission → no_permission, and no wallet_signed audit event', async () => {
  const { store, mgr } = managerWith(new InMemoryWalletKeyStore(), { permissions: permissionsWith([]) });
  const w = await provisionedWallet(mgr);
  const r = mgr.signDigest(signArgs(w.walletId));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'no_permission', 'no_permission');
  notOk(store.events(w.walletId, 10).some((e) => e.event === 'wallet_signed'), 'nothing signed');
});

test('09. manual policy without an approval token → approval_required', async () => {
  const { mgr } = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ policy: 'manual' })]),
  });
  const w = await provisionedWallet(mgr);
  const r = mgr.signDigest(signArgs(w.walletId));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'approval_required', 'approval_required');
});

test('10. spending caps refuse before signing: per-tx, daily, period', async () => {
  const perTx = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ limits: { perTxMicroCcd: 10n, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } })]),
  });
  const w1 = await provisionedWallet(perTx.mgr);
  const r1 = perTx.mgr.signDigest(signArgs(w1.walletId, { params: { recipient: PAY_TO, amountMicroCcd: '11', context: 'x402' } }));
  eq(r1.ok, false, 'over per-tx cap refused');
  eq((r1 as { reason: string }).reason, 'per_tx_limit_exceeded', 'per_tx_limit_exceeded');

  const daily = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ limits: { perTxMicroCcd: null, dailyMicroCcd: 10n, periodMicroCcd: null, periodSeconds: null } })]),
  });
  const w2 = await provisionedWallet(daily.mgr);
  const r2 = daily.mgr.signDigest(signArgs(w2.walletId, { params: { recipient: PAY_TO, amountMicroCcd: '11', context: 'x402' } }));
  eq(r2.ok, false, 'over daily cap refused');
  eq((r2 as { reason: string }).reason, 'daily_limit_exceeded', 'daily_limit_exceeded');

  const period = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: 10n, periodSeconds: 86400 } })]),
  });
  const w3 = await provisionedWallet(period.mgr);
  const r3 = period.mgr.signDigest(signArgs(w3.walletId, { params: { recipient: PAY_TO, amountMicroCcd: '11', context: 'x402' } }));
  eq(r3.ok, false, 'over period cap refused');
  eq((r3 as { reason: string }).reason, 'period_limit_exceeded', 'period_limit_exceeded');
});

test('11. recipient not on the allowlist → recipient_not_allowed', async () => {
  const { mgr } = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ recipientAllowlist: [FEE_PAYER] })]),
  });
  const w = await provisionedWallet(mgr);
  const r = mgr.signDigest(signArgs(w.walletId));
  eq(r.ok, false, 'refused');
  eq((r as { reason: string }).reason, 'recipient_not_allowed', 'recipient_not_allowed');
});

test('12. paused / revoked / disabled permission refuses before signing', async () => {
  const paused = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ paused: true })]),
  });
  const w1 = await provisionedWallet(paused.mgr);
  const r1 = paused.mgr.signDigest(signArgs(w1.walletId));
  eq(r1.ok, false, 'paused refused');
  eq((r1 as { reason: string }).reason, 'permission_paused', 'permission_paused');

  const revoked = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ revoked: true })]),
  });
  const w2 = await provisionedWallet(revoked.mgr);
  const r2 = revoked.mgr.signDigest(signArgs(w2.walletId));
  eq(r2.ok, false, 'revoked refused');
  eq((r2 as { reason: string }).reason, 'permission_revoked', 'permission_revoked');

  const disabled = managerWith(new InMemoryWalletKeyStore(), {
    permissions: permissionsWith([permissionRecord({ enabled: false })]),
  });
  const w3 = await provisionedWallet(disabled.mgr);
  const r3 = disabled.mgr.signDigest(signArgs(w3.walletId));
  eq(r3.ok, false, 'disabled refused');
  eq((r3 as { reason: string }).reason, 'permission_disabled', 'permission_disabled');
});

test('13. authorized path signs; the payment’s own reservation is excluded, not double-counted', async () => {
  const perms = permissionsWith([permissionRecord({
    limits: { perTxMicroCcd: null, dailyMicroCcd: 1n, periodMicroCcd: null, periodSeconds: null },
  })]);
  const { mgr } = managerWith(new InMemoryWalletKeyStore(), { permissions: perms });
  const w = await provisionedWallet(mgr);
  const reserved = perms.checkAndReserve({ walletAddress: OWNER, agentId: '1004', network: CAIP2, recipient: PAY_TO, amountMicroCcd: '1' });
  ok(reserved.ok, 'reservation made');
  if (!reserved.ok) return;
  const withExclusion = mgr.signDigest(signArgs(w.walletId, { reservationId: reserved.reservationId }));
  ok(withExclusion.ok, 'signs when the own reservation is excluded');
  const withoutExclusion = mgr.signDigest(signArgs(w.walletId));
  eq(withoutExclusion.ok, false, 'refused without the exclusion');
  eq((withoutExclusion as { reason: string }).reason, 'daily_limit_exceeded', 'daily_limit_exceeded');
});

// ── 5. custody state + incident pause ───────────────────────────────────────

test('14. manager pause blocks signing (and suspends the key at the boundary); resume restores it; revoke blocks forever', async () => {
  const keyStore = new InMemoryWalletKeyStore();
  const { mgr } = managerWith(keyStore);
  const w = await readyWallet(mgr);
  ok(mgr.pause(w.walletId).ok, 'pause succeeds');
  eq(keyStore.keyState(w.walletId).status, 'suspended', 'key suspended at the boundary by pause');
  const paused = mgr.signDigest(signArgs(w.walletId));
  eq(paused.ok, false, 'signing refused while paused');
  eq((paused as { reason: string }).reason, 'wallet_paused', 'wallet_paused');
  ok(mgr.resume(w.walletId).ok, 'resume succeeds');
  eq(keyStore.keyState(w.walletId).status, 'active', 'key active again after resume');
  ok(mgr.signDigest(signArgs(w.walletId)).ok, 'signing works again after resume');

  const { mgr: mgr2 } = managerWith();
  const w2 = await provisionedWallet(mgr2);
  ok(mgr2.revoke(w2.walletId).ok, 'revoke succeeds');
  const revoked = mgr2.signDigest(signArgs(w2.walletId));
  eq(revoked.ok, false, 'signing refused after revoke');
  eq((revoked as { reason: string }).reason, 'wallet_revoked', 'wallet_revoked');
});

test('15. key-store custody states refuse signing even with a valid permission', async () => {
  const ks1 = new InMemoryWalletKeyStore();
  const { mgr: m1 } = managerWith(ks1);
  const w1 = await readyWallet(m1);
  ks1.suspend(w1.walletId);
  const s1 = m1.signDigest(signArgs(w1.walletId));
  eq(s1.ok, false, 'suspended key refused');
  eq((s1 as { reason: string }).reason, 'key_suspended', 'key_suspended');
  ks1.resume(w1.walletId);
  ok(m1.signDigest(signArgs(w1.walletId)).ok, 'signing works again after key resume');

  const ks2 = new InMemoryWalletKeyStore();
  const { mgr: m2 } = managerWith(ks2);
  const w2 = await readyWallet(m2);
  ks2.revokeKey(w2.walletId);
  const s2 = m2.signDigest(signArgs(w2.walletId));
  eq(s2.ok, false, 'revoked key refused');
  eq((s2 as { reason: string }).reason, 'key_revoked', 'key_revoked');

  const ks3 = new InMemoryWalletKeyStore();
  const { mgr: m3 } = managerWith(ks3);
  const w3 = await readyWallet(m3);
  ks3.remove(w3.walletId);
  const s3 = m3.signDigest(signArgs(w3.walletId));
  eq(s3.ok, false, 'absent key refused');
  eq((s3 as { reason: string }).reason, 'signing_identity_missing', 'signing_identity_missing');
});

test('16. service-level ordering: invalid authorization for a suspended key returns authorization_invalid, not key_suspended', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  await service.operate({ protocolVersion: 1, requestId: 'susp-1', operation: 'suspend_key', walletId: WALLET_A });
  const badAuth = await service.operate(signReq({ requestId: 's-bad', authorization: auth(WALLET_B, 'ab'.repeat(32)) }));
  eq(badAuth.outcome, 'rejected', 'invalid authorization rejected');
  eq(badAuth.reason, 'authorization_mismatch', 'authorization is checked before custody — state cannot be probed');
  const goodAuth = await service.operate(signReq({ requestId: 's-good', authorization: auth(WALLET_A, 'ab'.repeat(32)) }));
  eq(goodAuth.outcome, 'rejected', 'valid authorization still refused for a suspended key');
  eq(goodAuth.reason, 'key_suspended', 'key_suspended');
});

test('17. incident pause blocks signing; resume is refused while the incident is open', async () => {
  const { mgr } = managerWith();
  const { wallet: w } = await provision(mgr);
  const incident = openIncident(mgr, w.walletId);
  eq(incident.status, 'open', 'incident open');
  eq(mgr.get(w.walletId)!.status, 'paused', 'wallet paused by the incident');
  const signed = mgr.signDigest(signArgs(w.walletId));
  eq(signed.ok, false, 'signing refused while the incident is open');
  eq((signed as { reason: string }).reason, 'wallet_paused', 'wallet_paused');
  const resumed = mgr.resume(w.walletId);
  eq(resumed.ok, false, 'resume refused mid-incident');
  eq((resumed as { reason: string }).reason, 'incident_open', 'incident_open');
  eq(mgr.get(w.walletId)!.status, 'paused', 'wallet stays paused');
});

// ── 6. transaction validation at the service ────────────────────────────────

test('18. tx-type allowlist: Transfer and TransferWithMemo sign; DeployModule is refused', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const pub = result<{ publicKeyHex: string }>(await service.operate({ protocolVersion: 1, requestId: 'p-1', operation: 'get_public_key', walletId: WALLET_A })).publicKeyHex;

  const tx = fixtureTx();
  const digest = digestOf(tx);
  const transfer = await service.operate(signReq({ requestId: 's-xfer', digest, authorization: auth(WALLET_A, digest), transaction: tx }));
  eq(transfer.outcome, 'ok', 'Transfer signs');
  ok(verifySig(pub, Buffer.from(digest, 'hex'), result<{ signature: { 0: { 0: string } } }>(transfer).signature[0][0]), 'Transfer signature verifies');

  const memoTx = {
    version: 1,
    header: { sender: AGENT_ACCOUNT, nonce: 7, expiry: NOW + 200, executionEnergyAmount: 300, numSignatures: 1 },
    payload: { type: 'transferWithMemo', toAddress: PAY_TO, memo: Buffer.from('x402').toString('hex'), amount: '1' },
    signatures: { sender: {} },
  };
  const memoDigest = digestOf(memoTx);
  const memo = await service.operate(signReq({ requestId: 's-memo', digest: memoDigest, authorization: auth(WALLET_A, memoDigest), transaction: memoTx }));
  eq(memo.outcome, 'ok', 'TransferWithMemo signs');

  const deployTx = {
    version: 1,
    header: { sender: AGENT_ACCOUNT, nonce: 7, expiry: NOW + 200, executionEnergyAmount: 300, numSignatures: 1 },
    payload: { type: 'deployModule', version: 0, source: 'ff'.repeat(64) },
    signatures: { sender: {} },
  };
  const deployDigest = digestOf(deployTx);
  const deploy = await service.operate(signReq({ requestId: 's-dm', digest: deployDigest, authorization: auth(WALLET_A, deployDigest), transaction: deployTx }));
  eq(deploy.outcome, 'rejected', 'DeployModule refused');
  eq(deploy.reason, 'unsupported_transaction_type', 'unsupported_transaction_type');
});

test('19. UpdateCredentialKeys (type 13) cannot be submitted through the service at all', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  // The digest cannot be recomputed for this type: the pinned SDK's
  // signableFromJSON rejects it, so the service refuses before the
  // allowlist is even reached. A credential-key rotation tx can never be
  // smuggled through the transaction-carrying sign path.
  const tx = {
    version: 1,
    header: { sender: AGENT_ACCOUNT, nonce: 7, expiry: NOW + 200, executionEnergyAmount: 1100, numSignatures: 1 },
    payload: { type: 'updateCredentialKeys', credId: '22'.repeat(48), keys: { keys: [{ verifyKey: '33'.repeat(32), schemeId: 'Ed25519' }], threshold: 1 } },
    signatures: { sender: {} },
  };
  const r = await service.operate(signReq({ requestId: 's-uck', digest: 'ab'.repeat(32), authorization: auth(WALLET_A, 'ab'.repeat(32)), transaction: tx }));
  eq(r.outcome, 'rejected', 'refused');
  eq(r.reason, 'invalid_transaction', 'invalid_transaction');
});

test('20. expiry, energy, and digest-mismatch refusals at the service', async () => {
  const service = makeService();
  await service.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const expiredTx = fixtureTx({ header: { ...fixtureTx().header, expiry: NOW - 10 } });
  const expiredDigest = digestOf(expiredTx);
  const expired = await service.operate(signReq({ requestId: 's-exp', digest: expiredDigest, authorization: auth(WALLET_A, expiredDigest), transaction: expiredTx }));
  eq(expired.outcome, 'rejected', 'expired transaction refused');
  eq(expired.reason, 'transaction_expired', 'transaction_expired');

  const lowEnergy = makeService({ maxEnergy: 100n });
  await lowEnergy.operate({ protocolVersion: 1, requestId: 'c-1', operation: 'create_key', walletId: WALLET_A });
  const tx = fixtureTx();
  const digest = digestOf(tx);
  const overCap = await lowEnergy.operate(signReq({ requestId: 's-energy', digest, authorization: auth(WALLET_A, digest), transaction: tx }));
  eq(overCap.outcome, 'rejected', 'energy over cap refused');
  eq(overCap.reason, 'energy_exceeds_cap', 'energy_exceeds_cap');

  const mismatch = await service.operate(signReq({ requestId: 's-mm', digest: 'ab'.repeat(32), authorization: auth(WALLET_A, 'ab'.repeat(32)), transaction: tx }));
  eq(mismatch.outcome, 'rejected', 'digest mismatch refused');
  eq(mismatch.reason, 'digest_mismatch', 'digest_mismatch');
});

// ── 7. owner key cannot sign; no fallback to B ─────────────────────────────

test('21. A’s signature does not verify against the owner’s challenge-signing key; no key exists for an unprovisioned wallet id', async () => {
  const { mgr } = managerWith();
  const { wallet: w, ownerPubHex } = await provisionWithKey(mgr, '1004');
  const txDigest = digestOf(fixtureTx());
  const signed = mgr.signDigest(signArgs(w.walletId, {
    digest: new Uint8Array(Buffer.from(txDigest, 'hex')),
    params: { recipient: PAY_TO, amountMicroCcd: '1', context: 'x402' },
  }));
  ok(signed.ok, 'A signs');
  if (!signed.ok) return;
  notOk(verifySig(ownerPubHex, Buffer.from(txDigest, 'hex'), signed.signature[0][0]), 'A’s signature does NOT verify against the owner challenge-signing key');
  ok(verifySig(mgr.get(w.walletId)!.signingPublicKeyHex, Buffer.from(txDigest, 'hex'), signed.signature[0][0]), 'A’s signature verifies against A’s bound key');

  const service = makeService();
  const ghostId = 'w_' + '00'.repeat(12);
  const r = await service.operate(signReq({ requestId: 's-ghost', walletId: ghostId, authorization: auth(ghostId, 'ab'.repeat(32)) }));
  eq(r.outcome, 'rejected', 'no key for an unprovisioned wallet id');
  eq(r.reason, 'key_not_found', 'key_not_found');
});

test('22. removing A’s key never falls back to B’s key', async () => {
  const keyStore = new InMemoryWalletKeyStore();
  const service = createAgentSigningService({
    keyStore, network: CAIP2, allowedUid: 1000, authorizationSecret: SECRET, now: () => NOW * 1000,
  });
  await service.operate({ protocolVersion: 1, requestId: 'c-a', operation: 'create_key', walletId: WALLET_A });
  await service.operate({ protocolVersion: 1, requestId: 'c-b', operation: 'create_key', walletId: WALLET_B });
  keyStore.remove(WALLET_A);
  const digest = 'ab'.repeat(32);
  const forA = await service.operate(signReq({ requestId: 's-a', walletId: WALLET_A, digest, authorization: auth(WALLET_A, digest) }));
  eq(forA.outcome, 'rejected', 'A refused after its key is removed');
  eq(forA.reason, 'key_not_found', 'key_not_found — never a B signature');
  eq(forA.result, null, 'no signature produced');
  const forB = await service.operate(signReq({ requestId: 's-b', walletId: WALLET_B, digest, authorization: auth(WALLET_B, digest) }));
  eq(forB.outcome, 'ok', 'B still signs with its own key');
});

// ── 8. session disconnect does not interrupt autonomous signing ─────────────

test('23. a revoked session and an expired session do not interrupt an authorized autonomous payment', async () => {
  let nowMs = 1_000_000_000_000;
  const sessions = new SessionManager({ now: () => nowMs });
  const { mgr } = managerWith();
  const w = await readyWallet(mgr);

  const live = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p1' });
  eq(sessions.resolveSession(live.token).ok, true, 'session resolves while live');
  eq(sessions.revokeSession(live.session.id), true, 'revoke succeeds');
  eq((sessions.resolveSession(live.token) as { reason: string }).reason, 'session_revoked', 'revoked session no longer resolves');

  const short = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p1', ttlSeconds: 60 });
  nowMs += 61_000;
  eq((sessions.resolveSession(short.token) as { reason: string }).reason, 'session_expired', 'expired session no longer resolves');

  // Both sessions are dead. The authorized payment still signs: the signing
  // path (permission grant + HMAC authorization + custody state) never
  // consults session state, by design.
  const signed = mgr.signDigest(signArgs(w.walletId));
  ok(signed.ok, 'authorized autonomous payment signs with every session dead');
  eq((sessions.resolveSession(live.token) as { reason: string }).reason, 'session_revoked', 'revoked session still dead after signing');
  eq((sessions.resolveSession(short.token) as { reason: string }).reason, 'session_expired', 'expired session still dead after signing');
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok ${passed + failed}. ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${passed + failed}. ${name}: ${(e as Error).message}`);
  }
}
console.log(`${passed} passed, ${failed} failed, ${tests.length} total`);
if (failed > 0) process.exit(1);
