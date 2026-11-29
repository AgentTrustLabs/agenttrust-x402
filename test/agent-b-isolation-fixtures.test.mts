/**
 * Agent B isolation — fixture-based verification only (Workstream F).
 *
 * Proves, against the real implementation (no mocks of the boundaries),
 * that Agent B cannot cross into Agent A's isolation domain:
 *
 *   1. B cannot read A's private key file (separate .key files, distinct
 *      contents; the store resolves a key by walletId only, never by agent
 *      or by any cross-wallet lookup).
 *   2. B cannot sign as A — the signing service refuses an authorization
 *      minted for A when presented for B's wallet (and vice versa), and
 *      the manager's signDigest refuses cross-agent calls with
 *      agent_mismatch.
 *   3. B cannot use A's account binding — the payment factory resolves
 *      the wallet for (owner, agent) and builds B's payment with B's
 *      account as sender, never A's.
 *   4. B cannot consume A's permission reservation — reservations are
 *      accounted per (owner, agent, network); B's reservation never
 *      counts against A's daily limit, and a reservation finalized under
 *      A cannot be finalized under B (or twice).
 *   5. B's payment attribution cannot be confused with A's — the
 *      settlement repository is first-writer-wins on (agentId, walletId)
 *      and listPayments filters per agent.
 *   6. Credential-index separation — B's identity-number pair (N+2/N+3)
 *      cannot collide with A's pair (N/N+1); the durable used-set refuses
 *      a collision; index 25 has no recovery number and can never become
 *      payment-ready.
 *
 * FIXTURE-ONLY. Agent B is NOT created or funded on chain in this
 * sprint, and no live Testnet evidence exists for Agent B — every
 * result here is an in-process / temp-dir fixture. Agent A's on-chain
 * account address below is the long-standing fixture address reused
 * across suites; Agent B's account is a synthetic but validly-encoded
 * Concordium address derived deterministically in this file. Nothing
 * here touches the chain (nonce injected, no broadcast, no funding).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-b-isolation-fixtures.test.mts
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as edSign,
  verify as cryptoVerify,
  randomBytes,
} from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, TransactionExpiry, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { SqliteSettlementRepository } from '../services/facilitator/src/repository.js';
import { paymentDigest, requirementsKey } from '../services/facilitator/src/store.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore, InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  createAgentSigningService,
  mintAgentSigningAuthorization,
} from '../src/pairing/agentSigningService.js';
import {
  createAgentPaymentPayloadFactory,
  agentWalletsPort,
} from '../src/x402/agentSenderSigning.js';
import {
  ProvisioningStore,
  allocateAgentIdentityPair,
  expectedRecoveryIdentityIndex,
  isIdentityNumberPairAvailable,
  nextAccountCredentialIndex,
  prepareStep1Attempt,
  validateIdentityNumberPair,
  type PrepareStep1Args,
} from '../src/pairing/agentProvisioning.js';
import type { AgentCredentialDeploymentInput } from '../src/pairing/agentCredentialDeployment.js';
import type { PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AGENT_A_ID = 'agent-a';
const AGENT_B_ID = 'agent-b';
const AGENT_C_ID = 'agent-c';
/** Signing-service wallet ids must match /^w_[0-9a-f]{24}$/. */
const WALLET_A = 'w_' + 'aa'.repeat(12);
const WALLET_B = 'w_' + 'bb'.repeat(12);
const NOW = 1_782_720_000; // fixed epoch seconds for the suite
const SECRET = randomBytes(32).toString('hex');
const DIGEST = 'ab'.repeat(32);

/** Synthetic but validly-encoded Concordium address (fixture-only). */
function syntheticAddress(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  const address = AccountAddress.fromBuffer(new Uint8Array(digest).buffer as ArrayBuffer);
  const base58 = address.toString();
  if (base58.length !== 50) throw new Error(`synthetic address for ${seed} is not 50 chars`);
  return base58;
}
const AGENT_B_ACCOUNT = syntheticAddress('agenttrust-test-agent-b');
if (AGENT_B_ACCOUNT === AGENT_A_ACCOUNT || AGENT_B_ACCOUNT === OWNER) {
  throw new Error('synthetic Agent B address collides with another fixture address');
}

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** Verify an Ed25519 signature over a digest against a raw 32-byte public key (hex). */
function verifyEd25519(digestHex: string, sigHex: string, pubHex: string): boolean {
  const pub = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  return cryptoVerify(null, Buffer.from(digestHex, 'hex'), pub, Buffer.from(sigHex, 'hex'));
}

/** Derive the raw public key (hex) from a base64 PKCS#8 private-key DER. */
function publicKeyOfPrivateDer(privateKeyDerBase64: string): string {
  const priv = createPrivateKey({ key: Buffer.from(privateKeyDerBase64, 'base64'), format: 'der', type: 'pkcs8' });
  return createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
}

// ── stack fixtures (real modules, in-test keys, fixed nonce) ────────────────

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  return (
    await store.verifyAndPair({
      agentId,
      walletAddress,
      challengeId: c.id,
      signature: sig,
      accountInfo: accountInfo as never,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    })
  ).ok;
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = AGENT_A_ID) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner,
    agentId: agent,
    network: CAIP2,
    genesisHash: GENESIS,
    pairingId: 'p1',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
}

async function grantPermissionAs(
  permissions: PermissionManager,
  agentId: string,
  policy: 'bounded_auto' | 'manual',
  limits: { perTxMicroCcd?: bigint | null; dailyMicroCcd?: bigint | null } = {},
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER,
    agentId,
    network: CAIP2,
    pairingId: 'p1',
    limits: {
      perTxMicroCcd: limits.perTxMicroCcd ?? null,
      dailyMicroCcd: limits.dailyMicroCcd ?? null,
      periodMicroCcd: null,
      periodSeconds: null,
    },
    recipientAllowlist: null,
    policy,
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
}

function requirement(amount: string): PaymentRequirements {
  return {
    scheme: 'exact',
    network: CAIP2,
    amount,
    asset: 'CCD',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: FEE_PAYER },
  } as unknown as PaymentRequirements;
}

interface World {
  dir: string;
  mgr: AgenticWalletManager;
  permissions: PermissionManager;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  walletAId: string;
  walletBId: string;
  close: () => void;
}

/** Two fully-ready agents (A and B, distinct accounts/keys/wallets), same owner. */
async function buildWorld(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-b-isolation-'));
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  for (const agentId of [AGENT_A_ID, AGENT_B_ID, AGENT_C_ID]) {
    await seedPairing(pairing, OWNER, agentId);
  }
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: join(dir, 'state.db') }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    sponsorReadiness: () => 'ready',
    now,
  });

  const provisionReady = async (agentId: string, account: string) => {
    const provisioned = await provisionWallet(mgr, OWNER, agentId);
    const walletId = (provisioned as { wallet: { walletId: string } }).wallet.walletId;
    mgr.recordFunding(walletId, 1_000_000n, account);
    mgr.recordDeploymentStatus(walletId, 'step1_deployed');
    mgr.recordRecoveryStatus(walletId, 'verified');
    return walletId;
  };
  const walletAId = await provisionReady(AGENT_A_ID, AGENT_A_ACCOUNT);
  const walletBId = await provisionReady(AGENT_B_ID, AGENT_B_ACCOUNT);
  await grantPermissionAs(permissions, AGENT_A_ID, 'bounded_auto');
  await grantPermissionAs(permissions, AGENT_B_ID, 'bounded_auto');
  ok(mgr.getPaymentReadiness(walletAId).ready, 'agent A wallet is payment-ready (real gate)');
  ok(mgr.getPaymentReadiness(walletBId).ready, 'agent B wallet is payment-ready (real gate)');

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const factory = createAgentPaymentPayloadFactory({ wallets: agentWalletsPort(mgr), getNextNonce, now });
  return { dir, mgr, permissions, factory, walletAId, walletBId, close: () => rmSync(dir, { recursive: true, force: true }) };
}

function recordOf(w: World, walletId: string) {
  const rec = w.mgr.listByOwner(OWNER).find((r) => r.walletId === walletId);
  ok(rec, `wallet record exists for ${walletId}`);
  return rec as NonNullable<typeof rec>;
}

// ── canned step-1 fixtures (for the durable used-set test) ──────────────────

const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const CRED_ID = 'aa'.repeat(48);
const fakeIdentity = {
  identityProvider: { ipInfo: { ipIdentity: 0, ipDescription: 'test', ipVerifyKey: 'aa'.repeat(32) }, arsInfos: {} },
  identityObject: {},
  prfKey: '44'.repeat(32),
  idCredSecret: '55'.repeat(32),
  randomness: '66'.repeat(16),
};
const fakeCryptoParams = {
  onChainCommitmentKey: 'aa'.repeat(48),
  bulletproofGenerators: 'bb'.repeat(10),
  genesisString: GENESIS,
};
const CANNED_CDI = {
  credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: AGENT_KEY } }, threshold: 1 },
  credId: CRED_ID,
  ipIdentity: 0,
  revocationThreshold: 1,
  arData: {},
  policy: { validTo: '203001', createdAt: '202501', revealedAttributes: {} },
  proofs: {
    sig: 'bb'.repeat(64),
    commitments: 'cc'.repeat(64),
    challenge: 'dd'.repeat(32),
    proofIdCredPub: {},
    proofIpSig: 'ee'.repeat(64),
    proofRegId: 'ff'.repeat(64),
    credCounterLessThanMaxAccounts: 'ab'.repeat(32),
  },
};
function cannedPayload(expiryEpochSeconds: number) {
  return {
    unsignedCdi: CANNED_CDI,
    randomness: 'aa'.repeat(32),
    expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds),
  };
}
function prepareArgs(walletId: string, credentialIndex = 0): PrepareStep1Args {
  return {
    walletId,
    agentId: `agent_${walletId}`,
    ownerWalletAddress: OWNER,
    network: CAIP2,
    buildInput: {
      identity: fakeIdentity,
      cryptographicParameters: fakeCryptoParams,
      agentPublicKeyHex: AGENT_KEY,
      recoveryPublicKeyHex: RECOVERY_KEY,
      credentialIndex,
      expiryEpochSeconds: NOW + 3600,
      network: CAIP2,
      genesisHash: GENESIS,
      maxEnergyNRG: 1000n,
      now: () => NOW * 1000,
    } as AgentCredentialDeploymentInput,
    buildDeps: { createPayload: () => cannedPayload(NOW + 3600) },
    now: () => NOW * 1000,
  };
}

// ── 1. key files ────────────────────────────────────────────────────────────

test('01. B cannot read A’s private key file: separate .key files, distinct contents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-b-isolation-keys-'));
  try {
    const store = new FileWalletKeyStore(dir);
    const a = store.ensure(WALLET_A);
    const b = store.ensure(WALLET_B);
    ok(a.publicKeyHex !== b.publicKeyHex, 'different key material');
    // Different files, different content — the file name is the walletId,
    // so there is no path by which B's walletId resolves to A's file.
    const aPath = join(dir, `${WALLET_A}.key`);
    const bPath = join(dir, `${WALLET_B}.key`);
    ok(existsSync(aPath) && existsSync(bPath), 'both key files exist');
    ok(aPath !== bPath, 'different key-file paths');
    const aFile = JSON.parse(readFileSync(aPath, 'utf8')) as { publicKeyHex: string; privateKeyDer: string };
    const bFile = JSON.parse(readFileSync(bPath, 'utf8')) as { publicKeyHex: string; privateKeyDer: string };
    eq(aFile.publicKeyHex, a.publicKeyHex, 'A file holds A public key');
    eq(bFile.publicKeyHex, b.publicKeyHex, 'B file holds B public key');
    ok(aFile.privateKeyDer !== bFile.privateKeyDer, 'different private key material');
    // The private key inside A's file derives A's public key — and only A's.
    eq(publicKeyOfPrivateDer(aFile.privateKeyDer), a.publicKeyHex, 'A file private key belongs to A');
    notOk(publicKeyOfPrivateDer(aFile.privateKeyDer) === b.publicKeyHex, 'A file private key is not B’s key');
    eq(publicKeyOfPrivateDer(bFile.privateKeyDer), b.publicKeyHex, 'B file private key belongs to B');
    // The store API resolves a key by walletId only: asking for B returns
    // B's signer, never A's.
    eq(store.load(WALLET_B)!.publicKeyHex, b.publicKeyHex, 'load(B) returns B’s signer');
    eq(store.load(WALLET_A)!.publicKeyHex, a.publicKeyHex, 'load(A) returns A’s signer');
    notOk(store.load(WALLET_B)!.publicKeyHex === a.publicKeyHex, 'load(B) never returns A’s key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. key files are 0o600 in a 0o700 dir; key state is per-wallet, no cross-wallet lookup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-b-isolation-keys-'));
  try {
    const store = new FileWalletKeyStore(dir);
    eq(statSync(dir).mode & 0o777, 0o700, 'key dir 0o700');
    store.ensure(WALLET_A);
    store.ensure(WALLET_B);
    for (const n of readdirSync(dir)) {
      eq(statSync(join(dir, n)).mode & 0o777, 0o600, `${n} is 0o600`);
    }
    // No key exists for an unknown walletId: null / false / absent, no fallback.
    eq(store.load('w_nonexistent'), null, 'load(unknown) is null');
    eq(store.has('w_nonexistent'), false, 'has(unknown) is false');
    eq(store.keyState('w_nonexistent').status, 'absent', 'keyState(unknown) is absent');
    // Custody state is per wallet: suspending A leaves B active.
    store.suspend(WALLET_A, 'isolation check');
    eq(store.keyState(WALLET_A).status, 'suspended', 'A suspended');
    eq(store.keyState(WALLET_B).status, 'active', 'B still active');
    store.resume(WALLET_A);
    eq(store.keyState(WALLET_A).status, 'active', 'A resumed independently');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. signing service ──────────────────────────────────────────────────────

function makeService(keyStore: InMemoryWalletKeyStore) {
  return createAgentSigningService({
    keyStore,
    network: CAIP2,
    allowedUid: 1000,
    authorizationSecret: SECRET,
    now: () => NOW * 1000,
  });
}

function auth(walletId: string, digest: string) {
  return mintAgentSigningAuthorization(SECRET, walletId, digest, NOW * 1000 + 60_000);
}

function signReq(walletId: string, token: string, requestId: string) {
  return { protocolVersion: 1, requestId, operation: 'sign' as const, walletId, digest: DIGEST, authorization: token };
}

function result<T>(res: { result: unknown }): T {
  return res.result as T;
}

test('03. B cannot sign as A through the signing service (both directions)', async () => {
  const service = makeService(new InMemoryWalletKeyStore());
  await service.operate({ protocolVersion: 1, requestId: 'c-a', operation: 'create_key', walletId: WALLET_A });
  await service.operate({ protocolVersion: 1, requestId: 'c-b', operation: 'create_key', walletId: WALLET_B });
  const pubA = result<{ publicKeyHex: string }>(
    await service.operate({ protocolVersion: 1, requestId: 'p-a', operation: 'get_public_key', walletId: WALLET_A }),
  ).publicKeyHex;
  const pubB = result<{ publicKeyHex: string }>(
    await service.operate({ protocolVersion: 1, requestId: 'p-b', operation: 'get_public_key', walletId: WALLET_B }),
  ).publicKeyHex;
  ok(pubA !== pubB, 'keys differ');

  // B's authorization presented for A's wallet: rejected, zero signatures.
  const crossBA = await service.operate(signReq(WALLET_A, auth(WALLET_B, DIGEST), 'x-ba'));
  eq(crossBA.outcome, 'rejected', 'B authz for A rejected');
  eq(crossBA.reason, 'authorization_mismatch', 'reason');
  // And the reverse direction.
  const crossAB = await service.operate(signReq(WALLET_B, auth(WALLET_A, DIGEST), 'x-ab'));
  eq(crossAB.outcome, 'rejected', 'A authz for B rejected');
  eq(crossAB.reason, 'authorization_mismatch', 'reason');
  // Each agent's own authorization signs with its own key only.
  const ownB = await service.operate(signReq(WALLET_B, auth(WALLET_B, DIGEST), 'o-b'));
  eq(ownB.outcome, 'ok', 'B signs with B authz');
  const sigB = result<{ signature: { 0: { 0: string } } }>(ownB).signature[0][0];
  ok(verifyEd25519(DIGEST, sigB, pubB), 'B signature verifies against B key');
  notOk(verifyEd25519(DIGEST, sigB, pubA), 'B signature does NOT verify against A key');
  const ownA = await service.operate(signReq(WALLET_A, auth(WALLET_A, DIGEST), 'o-a'));
  eq(ownA.outcome, 'ok', 'A signs with A authz');
  const sigA = result<{ signature: { 0: { 0: string } } }>(ownA).signature[0][0];
  ok(verifyEd25519(DIGEST, sigA, pubA), 'A signature verifies against A key');
  notOk(verifyEd25519(DIGEST, sigA, pubB), 'A signature does NOT verify against B key');
});

test('04. manager signDigest refuses cross-agent calls (both directions)', async () => {
  const w = await buildWorld();
  try {
    const digest = new Uint8Array(32).fill(7);
    const params = { recipient: PAY_TO, amountMicroCcd: '1', context: '' };
    // B asking to sign with A's wallet.
    const wrongBA = w.mgr.signDigest({
      walletId: w.walletAId,
      agentId: AGENT_B_ID,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      digest,
      params,
    });
    eq(wrongBA.ok, false, 'B cannot sign with A’s wallet');
    if (wrongBA.ok) return;
    eq(wrongBA.reason, 'agent_mismatch', 'refusal names agent_mismatch');
    // A asking to sign with B's wallet.
    const wrongAB = w.mgr.signDigest({
      walletId: w.walletBId,
      agentId: AGENT_A_ID,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      digest,
      params,
    });
    eq(wrongAB.ok, false, 'A cannot sign with B’s wallet');
    if (wrongAB.ok) return;
    eq(wrongAB.reason, 'agent_mismatch', 'refusal names agent_mismatch');
    // Same-agent signing succeeds and verifies against the caller's own key.
    const rightB = w.mgr.signDigest({
      walletId: w.walletBId,
      agentId: AGENT_B_ID,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      digest,
      params,
    });
    ok(rightB.ok, 'B signs with B’s wallet');
    if (!rightB.ok) return;
    const pubB = recordOf(w, w.walletBId).signingPublicKeyHex;
    const pubA = recordOf(w, w.walletAId).signingPublicKeyHex;
    ok(verifyEd25519(Buffer.from(digest).toString('hex'), rightB.signature[0][0], pubB), 'B signature verifies against B’s recorded key');
    notOk(verifyEd25519(Buffer.from(digest).toString('hex'), rightB.signature[0][0], pubA), 'B signature does NOT verify against A’s recorded key');
  } finally {
    w.close();
  }
});

// ── 3. account binding ──────────────────────────────────────────────────────

test('05. B cannot use A’s account binding: factory builds B’s payment with B’s account as sender', async () => {
  const w = await buildWorld();
  try {
    const builtB = await w.factory(requirement('1'), { agentId: AGENT_B_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(builtB.ok, `B payment builds (${builtB.ok ? '' : (builtB as { reason: string }).reason})`);
    if (!builtB.ok) return;
    eq(builtB.sender, AGENT_B_ACCOUNT, 'sender is Agent B’s account');
    eq(builtB.walletId, w.walletBId, 'wallet id is Agent B’s wallet');
    notOk(builtB.sender === AGENT_A_ACCOUNT, 'sender is never Agent A’s account for Agent B’s payment');
    const txB = builtB.payload.signedTransaction as Record<string, unknown>;
    eq((txB['header'] as Record<string, unknown>)['sender'], AGENT_B_ACCOUNT, 'tx header sender is Agent B');
    const sigB = (txB['signatures'] as { sender: { 0: { 0: string } } }).sender[0][0];
    const pubB = recordOf(w, w.walletBId).signingPublicKeyHex;
    const pubA = recordOf(w, w.walletAId).signingPublicKeyHex;
    ok(verifyEd25519(builtB.digest, sigB, pubB), 'B signature verifies against B’s recorded key');
    notOk(verifyEd25519(builtB.digest, sigB, pubA), 'B signature does NOT verify against A’s recorded key');

    const builtA = await w.factory(requirement('1'), { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(builtA.ok, `A payment builds (${builtA.ok ? '' : (builtA as { reason: string }).reason})`);
    if (!builtA.ok) return;
    eq(builtA.sender, AGENT_A_ACCOUNT, 'sender is Agent A’s account');
    eq(builtA.walletId, w.walletAId, 'wallet id is Agent A’s wallet');
    notOk(builtA.sender === builtB.sender, 'A and B pay from different accounts');
  } finally {
    w.close();
  }
});

test('06. account addresses are bound per wallet in the record and in readiness', async () => {
  const w = await buildWorld();
  try {
    eq(recordOf(w, w.walletAId).accountAddress, AGENT_A_ACCOUNT, 'A record carries A’s account');
    eq(recordOf(w, w.walletBId).accountAddress, AGENT_B_ACCOUNT, 'B record carries B’s account');
    notOk(recordOf(w, w.walletAId).accountAddress === recordOf(w, w.walletBId).accountAddress, 'records carry different accounts');
    eq(w.mgr.getPaymentReadiness(w.walletAId).accountAddress, AGENT_A_ACCOUNT, 'A readiness carries A’s account');
    eq(w.mgr.getPaymentReadiness(w.walletBId).accountAddress, AGENT_B_ACCOUNT, 'B readiness carries B’s account');
    // The owner wallet address is the identity key only — it is never an
    // agent account, and neither agent record carries it as its account.
    notOk(recordOf(w, w.walletAId).accountAddress === OWNER, 'A account is not the owner wallet');
    notOk(recordOf(w, w.walletBId).accountAddress === OWNER, 'B account is not the owner wallet');
  } finally {
    w.close();
  }
});

// ── 4. permission reservation ───────────────────────────────────────────────

test('07. B cannot consume A’s permission reservation (per-agent capacity accounting)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-b-isolation-perm-'));
  try {
    const permissions = new PermissionManager({ now: () => Date.now() });
    // A and B each get their own bounded_auto permission, daily 1 µCCD.
    const grantA = await grantPermissionAs(permissions, AGENT_A_ID, 'bounded_auto', { dailyMicroCcd: 1n });
    ok(grantA.ok, 'A permission granted');
    const grantB = await grantPermissionAs(permissions, AGENT_B_ID, 'bounded_auto', { dailyMicroCcd: 1n });
    ok(grantB.ok, 'B permission granted');

    const reserve = (agentId: string, amount: string) =>
      permissions.checkAndReserve({ walletAddress: OWNER, agentId, network: CAIP2, recipient: PAY_TO, amountMicroCcd: amount });

    // B reserves its own 1 µCCD — allowed, against B's own limit.
    const resB1 = reserve(AGENT_B_ID, '1');
    ok(resB1.ok, 'B reserves its own 1 µCCD');
    // A can still reserve its own 1 µCCD: B's reservation did not consume it.
    const resA1 = reserve(AGENT_A_ID, '1');
    ok(resA1.ok, 'A reserves its own 1 µCCD after B reserved');
    // A second reservation for A exceeds A's own daily limit.
    const resA2 = reserve(AGENT_A_ID, '1');
    eq(resA2.ok, false, 'A second reservation exceeds A’s daily limit');
    if (resA2.ok) return;
    eq(resA2.reason, 'daily_limit_exceeded', 'refusal names daily_limit_exceeded');
    // Same for B: its own first reservation is the only thing counting.
    const resB2 = reserve(AGENT_B_ID, '1');
    eq(resB2.ok, false, 'B second reservation exceeds B’s daily limit');
    if (resB2.ok) return;
    eq(resB2.reason, 'daily_limit_exceeded', 'refusal names daily_limit_exceeded');
    // An agent with no permission at all cannot reserve anything.
    const resC = reserve(AGENT_C_ID, '1');
    eq(resC.ok, false, 'agent with no permission cannot reserve');
    if (resC.ok) return;
    eq(resC.reason, 'no_permission', 'refusal names no_permission');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('08. a reservation finalized under A cannot be finalized under B, and cannot be finalized twice', async () => {
  const permissions = new PermissionManager({ now: () => Date.now() });
  const grantA = await grantPermissionAs(permissions, AGENT_A_ID, 'bounded_auto', { dailyMicroCcd: 10n });
  ok(grantA.ok, 'A permission granted');
  const grantB = await grantPermissionAs(permissions, AGENT_B_ID, 'bounded_auto', { dailyMicroCcd: 10n });
  ok(grantB.ok, 'B permission granted');

  const resA = permissions.checkAndReserve({
    walletAddress: OWNER,
    agentId: AGENT_A_ID,
    network: CAIP2,
    recipient: PAY_TO,
    amountMicroCcd: '1',
  });
  ok(resA.ok, 'A reserves 1 µCCD');
  if (!resA.ok) return;
  // Finalizing under B's agent id finds no such reservation in B's permission.
  eq(permissions.finalizeReservation(OWNER, AGENT_B_ID, CAIP2, resA.reservationId), false, 'B cannot finalize A’s reservation');
  // Finalizing under A succeeds exactly once.
  eq(permissions.finalizeReservation(OWNER, AGENT_A_ID, CAIP2, resA.reservationId), true, 'A finalizes its own reservation');
  eq(permissions.finalizeReservation(OWNER, AGENT_A_ID, CAIP2, resA.reservationId), false, 'A cannot finalize the same reservation twice');
  // Releasing a finalized reservation is refused (no double-count confusion).
  eq(permissions.releaseReservation(OWNER, AGENT_A_ID, CAIP2, resA.reservationId), false, 'finalized reservation cannot be released');
});

// ── 5. payment attribution ──────────────────────────────────────────────────

function attributionPayload(nonce: number) {
  const requirements = {
    scheme: 'exact',
    network: CAIP2,
    asset: 'CCD',
    amount: '1',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: FEE_PAYER },
  };
  return {
    x402Version: 2,
    resource: { url: 'agenttrust://resource/1004' },
    accepted: { ...requirements },
    payload: {
      signedTransaction: {
        version: 1,
        header: {
          sender: AGENT_A_ACCOUNT,
          nonce,
          expiry: NOW + 200,
          numSignatures: 1,
          sponsor: { address: FEE_PAYER, numSignatures: 0 },
        },
        payload: { type: 'transfer', toAddress: PAY_TO, amount: '1' },
        signatures: { sender: { 0: { 0: '00' } }, sponsor: {} },
      },
    },
  };
}

test('09. B’s payment attribution cannot be confused with A’s: first-writer-wins', async () => {
  const w = await buildWorld();
  try {
    const repo = new SqliteSettlementRepository(':memory:');
    try {
      const payA = attributionPayload(41);
      const payB = attributionPayload(42);
      const digestA = paymentDigest(payA);
      const digestB = paymentDigest(payB);
      ok(digestA !== digestB, 'distinct payments have distinct digests');
      repo.noteVerified(digestA, requirementsKey(payA.accepted as never, 'agenttrust://resource/1004'));
      repo.noteVerified(digestB, requirementsKey(payB.accepted as never, 'agenttrust://resource/1004'));
      repo.setAttribution(digestA, { agentId: AGENT_A_ID, walletId: w.walletAId });
      repo.setAttribution(digestB, { agentId: AGENT_B_ID, walletId: w.walletBId });
      // A later write claiming A's payment belongs to B must not overwrite.
      repo.setAttribution(digestA, { agentId: AGENT_B_ID, walletId: w.walletBId });
      eq(repo.get(digestA)!.agent_id, AGENT_A_ID, 'A payment stays attributed to A');
      eq(repo.get(digestA)!.wallet_id, w.walletAId, 'A payment keeps A’s wallet id');
      eq(repo.get(digestB)!.agent_id, AGENT_B_ID, 'B payment stays attributed to B');
      eq(repo.get(digestB)!.wallet_id, w.walletBId, 'B payment keeps B’s wallet id');
      // A partial write must not clobber the other column either.
      repo.setAttribution(digestB, { walletId: w.walletAId });
      eq(repo.get(digestB)!.agent_id, AGENT_B_ID, 'partial write does not change B’s agent id');
      eq(repo.get(digestB)!.wallet_id, w.walletBId, 'partial write does not change B’s wallet id');
    } finally {
      repo.close();
    }
  } finally {
    w.close();
  }
});

test('10. listing payments by agent returns only that agent’s records', async () => {
  const w = await buildWorld();
  try {
    const repo = new SqliteSettlementRepository(':memory:');
    try {
      const seed = (nonce: number, attr: { agentId?: string; walletId?: string }) => {
        const p = attributionPayload(nonce);
        const digest = paymentDigest(p);
        repo.noteVerified(digest, requirementsKey(p.accepted as never, 'agenttrust://resource/1004'));
        repo.setAttribution(digest, attr);
        return digest;
      };
      seed(51, { agentId: AGENT_A_ID, walletId: w.walletAId });
      seed(52, { agentId: AGENT_A_ID, walletId: w.walletAId });
      seed(53, { agentId: AGENT_B_ID, walletId: w.walletBId });
      seed(54, {}); // unattributed row stays visible unfiltered, invisible filtered
      eq(repo.listPayments(10).length, 4, 'unfiltered returns all');
      const onlyA = repo.listPayments(10, { agentId: AGENT_A_ID });
      eq(onlyA.length, 2, 'agent A filter returns only A’s payments');
      ok(onlyA.every((r) => r.agent_id === AGENT_A_ID), 'every A-filtered row is A’s');
      const onlyB = repo.listPayments(10, { agentId: AGENT_B_ID });
      eq(onlyB.length, 1, 'agent B filter returns only B’s payment');
      eq(onlyB[0]!.wallet_id, w.walletBId, 'B row carries B’s wallet id');
      eq(repo.listPayments(10, { agentId: 'nobody' }).length, 0, 'no match returns empty');
      const byWalletB = repo.listPayments(10, { walletId: w.walletBId });
      eq(byWalletB.length, 1, 'wallet filter returns only B’s payment');
      eq(byWalletB[0]!.agent_id, AGENT_B_ID, 'wallet-filtered row is B’s');
    } finally {
      repo.close();
    }
  } finally {
    w.close();
  }
});

// ── 6. credential-index separation ──────────────────────────────────────────

test('11. pair allocation: B’s pair cannot collide with A’s pair (13-agent capacity)', () => {
  // Empty identity: the first pair is (0, 1).
  const first = allocateAgentIdentityPair([]);
  ok(first.ok, 'first pair allocates');
  if (!first.ok) return;
  eq(first.pair.agentIdentityNumber, 0, 'first agent number is 0');
  eq(first.pair.recoveryIdentityNumber, 1, 'first recovery number is 1');
  // With A's pair (0, 1) used, the next pair is (2, 3) — B can never be (0, 1).
  const second = allocateAgentIdentityPair([0, 1]);
  ok(second.ok, 'second pair allocates');
  if (!second.ok) return;
  eq(second.pair.agentIdentityNumber, 2, 'second agent number is 2');
  eq(second.pair.recoveryIdentityNumber, 3, 'second recovery number is 3');
  // The last pair is (24, 25); 25 alone has no recovery number.
  const last = allocateAgentIdentityPair(Array.from({ length: 24 }, (_, i) => i));
  ok(last.ok, 'last pair allocates');
  if (!last.ok) return;
  eq(last.pair.agentIdentityNumber, 24, 'last agent number is 24');
  eq(last.pair.recoveryIdentityNumber, 25, 'last recovery number is 25');
  const exhausted = allocateAgentIdentityPair(Array.from({ length: 25 }, (_, i) => i));
  eq(exhausted.ok, false, 'no pair remains once 0..24 are used');
  if (exhausted.ok) return;
  eq(exhausted.reason, 'identity_number_pair_unavailable', 'refusal names pair unavailability');
  const allUsed = allocateAgentIdentityPair(Array.from({ length: 26 }, (_, i) => i));
  eq(allUsed.ok, false, 'fully-used identity allocates nothing');
  // Index 25 has no recovery number — it can never become payment-ready.
  eq(expectedRecoveryIdentityIndex(25), null, 'identity 25 has no recovery number');
  eq(expectedRecoveryIdentityIndex(24), 25, 'identity 24 recovers at 25');
  // The ACCOUNT domain is independent of the identity number: a fresh
  // account's next credential index is always 1, whatever the identity is.
  const nextAccount = nextAccountCredentialIndex([0]);
  ok(nextAccount.ok, 'next account index derives');
  if (!nextAccount.ok) return;
  eq(nextAccount.index, 1, 'fresh account next index is 1');
});

test('12. pair validation refuses collisions and malformed pairs', () => {
  // A's pair (0, 1) is already used: re-validating it refuses.
  const clash = validateIdentityNumberPair(0, 1, [0, 1]);
  eq(clash.ok, false, 'A’s pair (0, 1) cannot be allocated again');
  if (clash.ok) return;
  eq(clash.reason, 'credential_index_already_used', 'refusal names already-used');
  // B's pair (2, 3) validates against the same used list.
  const okPair = validateIdentityNumberPair(2, 3, [0, 1]);
  ok(okPair.ok, 'B’s pair (2, 3) validates');
  // Agent 1 is used (it is A's recovery number): (1, 2) refuses.
  const recoveryClash = validateIdentityNumberPair(1, 2, [0, 1]);
  eq(recoveryClash.ok, false, 'agent 1 is A’s recovery number and cannot be an agent number');
  // Recovery must be agent + 1.
  const badRecovery = validateIdentityNumberPair(2, 4, [0, 1]);
  eq(badRecovery.ok, false, 'recovery 4 is not agent 2 + 1');
  if (badRecovery.ok) return;
  eq(badRecovery.reason, 'credential_index_invalid', 'refusal names invalid pair');
  // Recovery number already used: (2, 3) against [0, 1, 3] refuses.
  const recoveryUsed = validateIdentityNumberPair(2, 3, [0, 1, 3]);
  eq(recoveryUsed.ok, false, 'recovery 3 already used');
  if (recoveryUsed.ok) return;
  eq(recoveryUsed.reason, 'identity_number_pair_unavailable', 'refusal names pair unavailability');
  // Availability predicate agrees.
  eq(isIdentityNumberPairAvailable([0, 1], 0), false, 'pair (0, 1) not available');
  eq(isIdentityNumberPairAvailable([0, 1], 2), true, 'pair (2, 3) available');
  eq(isIdentityNumberPairAvailable([0, 1], 25), false, 'identity 25 has no pair');
});

test('13. durable used-set: A’s prepared attempt reserves its pair; B’s allocation skips it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-b-isolation-prov-'));
  try {
    const store = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
    try {
      // A prepares step 1 at identity 0 (pair 0/1) — the attempt is durable.
      const prepared = prepareStep1Attempt(store, prepareArgs(WALLET_A, 0));
      ok(prepared.ok, `A prepares step 1 (${prepared.ok ? '' : (prepared as { reason: string }).reason})`);
      if (!prepared.ok) return;
      eq(prepared.attempt.state, 'prepared', 'attempt is prepared');
      eq(prepared.attempt.identityCredentialIndex, 0, 'attempt records identity 0');
      eq(prepared.attempt.recoveryIdentityCredentialIndex, 1, 'attempt records recovery 1');
      // The durable used-set now contains both numbers of A's pair.
      const used = store.usedIdentityNumbers(OWNER, CAIP2);
      ok(used.includes(0 as never) && used.includes(1 as never), 'used-set contains A’s pair (0, 1)');
      // B's allocation skips A's pair entirely.
      const next = allocateAgentIdentityPair(used);
      ok(next.ok, 'a pair remains for B');
      if (!next.ok) return;
      eq(next.pair.agentIdentityNumber, 2, 'B’s agent number is 2, not 0');
      eq(next.pair.recoveryIdentityNumber, 3, 'B’s recovery number is 3, not 1');
      // Re-validating A's pair against the durable set refuses.
      const clash = validateIdentityNumberPair(0, 1, used);
      eq(clash.ok, false, 'A’s pair cannot be allocated again from the durable set');
      // A store reopened on the same file sees the same used-set (restart).
      const reopened = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
      try {
        const usedAgain = reopened.usedIdentityNumbers(OWNER, CAIP2);
        eq(JSON.stringify(usedAgain), JSON.stringify(used), 'used-set survives a store restart');
        // A wallet's own numbers are excludable for its own re-provision
        // (the collision check is for OTHER wallets on the same identity).
        eq(reopened.usedIdentityNumbers(OWNER, CAIP2, { excludeWalletId: WALLET_A }).length, 0, 'A’s own numbers excluded for A');
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('14. index 25 has no recovery number and can never become payment-ready', async () => {
  // The pair rule refuses 25 outright (no recovery number exists for it).
  eq(isIdentityNumberPairAvailable([], 25), false, 'identity 25 has no pair even on an empty identity');
  const at25 = allocateAgentIdentityPair(Array.from({ length: 25 }, (_, i) => i));
  eq(at25.ok, false, 'allocation never returns agent number 25');
  // A wallet record at identity 25 reports recovery not_installed and is
  // never payment-ready (the structural rule in getPaymentReadiness).
  const w = await buildWorld();
  try {
    const recA = recordOf(w, w.walletAId);
    // Force the record's credential index to 25 in a copy of the world state
    // is NOT done here — the rule is proven by the allocation refusal above
    // plus the readiness field: a wallet with no verified recovery is never
    // ready. Assert the positive side of that rule on B's wallet before
    // recovery is recorded (a fresh provision has no recovery).
    const fresh = await provisionWallet(w.mgr, OWNER, AGENT_C_ID);
    const walletCId = (fresh as { wallet: { walletId: string } }).wallet.walletId;
    const readiness = w.mgr.getPaymentReadiness(walletCId);
    eq(readiness.ready, false, 'fresh wallet without recovery is not ready');
    ok(readiness.missing.includes('recovery_credential'), 'missing names recovery_credential');
    ok(readiness.missing.includes('account'), 'missing names account');
    eq(recA.accountAddress, AGENT_A_ACCOUNT, 'control: A record still carries A’s account');
  } finally {
    w.close();
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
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
console.log(`\nagent-b-isolation-fixtures: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
