/**
 * Agent A x402 payment path — Workstream C.
 *
 * Traces the complete real payment path the `scripts/a2a-testnet-e2e.mts`
 * runner will take for Agent A's first autonomous 1-microCCD payment, and
 * proves the 1-microCCD provider challenge + sponsor fee path are bound to
 * the intended Testnet accounts — at the code/configuration level, because
 * Agent A's on-chain account does not exist yet (no account deployed, no
 * wallet funded; nothing here touches the chain).
 *
 * The pinned challenge (the exact one the runner will use):
 *   scheme   'exact'
 *   network  ccd:4221332d34e1694168c2a0c0b3fd0f27 (Concordium Testnet)
 *   asset    CCD
 *   amount   '1'  (1 microCCD)
 *   payTo    4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5 (Agent B)
 *   feePayer 3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK (sponsor)
 *   maxTimeoutSeconds 300
 *
 * What this suite adds over the sibling suites (it does NOT re-run them):
 *   - a2a-autonomous-x402 (F): sender/sponsor cryptography with the
 *     fixture fee payer is the sponsor 3xRV448Q...; this suite pins the REAL sponsor
 *     account 3xRV448Q... from the runner, and each single-field deviation
 *     of the pinned challenge with its exact refusal reason.
 *   - a2a-chain-verification: the chain gate per-case; this suite drives
 *     the full 11-step trace through the real components and proves the
 *     digest identity across client / facilitator / server, plus that a
 *     facilitator settle success alone is never settlement evidence
 *     (no auto-retry after ambiguity).
 *   - agent-wallet-x402: the provider path with stub payload factories;
 *     this suite drives the provider path with the REAL builder + pinned
 *     challenge through AgentWalletX402Client.
 *   - a2a-testnet-e2e-runner (doc): the runner's preparation pins —
 *     source constants, --help, the uid-0 refusal, and the sponsor
 *     compatibility check — asserted here as tests.
 *
 * No chain, no broadcast, no real keys: all signers are in-test Ed25519
 * keypairs in the in-memory key store, the nonce is injected (fixed 7),
 * and real time is used so the signed transaction's expiry passes
 * preflight. The test facilitator double's settle hash (sha256 of the
 * payment digest) exists nowhere on chain — this suite proves it is never
 * treated as settlement evidence.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-a-x402-path.test.mts
 */

import { createHash, createPublicKey, verify as cryptoVerify, generateKeyPairSync, sign as edSign, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  createAgentPaymentPayloadFactory,
  agentWalletsPort,
  validateAgentRequirement,
} from '../src/x402/agentSenderSigning.js';
import {
  preflightPaymentPayload,
  buildPaymentRequirements,
  buildPaymentRequired,
  type ConsumerFacilitator,
  type VerifyResponse,
  type SettleResponse,
} from '../src/payments/x402.js';
import { classifyCompatibility } from '../src/payments/facilitator.js';
import { mockFacilitator } from '../src/commerce/simulation.js';
import { createX402Provider, ReplayStore, type ChainTransferSummary, type ChainVerifier } from '../src/x402/provider.js';
import { AgentWalletX402Client, createProviderPaymentExecutor } from '../src/pairing/walletX402Client.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, senderOfEnvelope, type A2APaymentExecutor } from '../src/a2a/payment.js';
import {
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
  parseReceipts,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
/** The intended recipient: Agent B's on-chain account (the runner's KNOWN_AGENT_B_PAYTO). */
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
/** The intended sponsor: the facilitator's fee-payer account (the runner's EXPECTED_SPONSOR). */
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const AGENT_A_ID = 'agent-a';
const PROVIDER_AGENT_ID = '1004';
const RESOURCE_URL = 'https://agenttrust.example/protected';
const TEST_BLOCK = 51107042;
const CHAIN_BLOCK_HASH = 'cc'.repeat(32);
const RUNNER_PATH = join(new URL('..', import.meta.url).pathname, 'scripts/a2a-testnet-e2e.mts');

/** Synthetic but validly-encoded Concordium address (fixture-only). */
function syntheticAddress(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  const bytes = new Uint8Array(digest).buffer as ArrayBuffer;
  const address = AccountAddress.fromBuffer(bytes);
  const base58 = address.toString();
  if (base58.length !== 50) throw new Error(`synthetic address for ${seed} is not 50 chars`);
  return base58;
}
/** A valid address that is NOT Agent B — the wrong-recipient case. */
const OTHER_ADDRESS = syntheticAddress('agenttrust-test-other-recipient');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Verify an Ed25519 signature over a digest against a raw 32-byte public key (hex). */
function verifyEd25519(digestHex: string, sigHex: string, pubHex: string): boolean {
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const pub = createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(pubHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  return cryptoVerify(null, Buffer.from(digestHex, 'hex'), pub, Buffer.from(sigHex, 'hex'));
}

/** The pinned 1-microCCD challenge the runner will use, as a PaymentRequirements. */
function pinnedRequirement(overrides: Partial<PaymentRequirements> & { extra?: Record<string, unknown> } = {}): PaymentRequirements {
  return {
    scheme: 'exact',
    network: CAIP2,
    amount: '1',
    asset: 'CCD',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: SPONSOR },
    ...overrides,
  } as unknown as PaymentRequirements;
}

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  return (await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  })).ok;
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = AGENT_A_ID) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

/**
 * Grant a bounded_auto permission with the pinned policy: recipient
 * allowlist exactly [PAY_TO] (Agent B only) and a per-transaction cap of
 * 1 microCCD — the policy the runner's payment must satisfy.
 */
async function grantPinnedPermission(permissions: PermissionManager, agentId: string) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: 1n, dailyMicroCcd: 100n, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: [PAY_TO], policy: 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

function recordOf(mgr: AgenticWalletManager, walletId: string) {
  const rec = mgr.listByOwner(OWNER).find((r) => r.walletId === walletId);
  ok(rec, `wallet record exists for ${walletId}`);
  return rec as NonNullable<typeof rec>;
}

// ── Section A world: ready Agent A wallet, real factory, counting nonce ────

interface SectionAWorld {
  dir: string;
  mgr: AgenticWalletManager;
  permissions: PermissionManager;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  nonceCalls: { count: number };
  walletAId: string;
  agent: { agentId: string; ownerWalletAddress: string; network: string; context: string };
  close: () => void;
}

async function buildSectionA(): Promise<SectionAWorld> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-x402-path-a-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, OWNER, AGENT_A_ID);
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    sponsorReadiness: () => 'ready',
    now,
  });
  const provisioned = await provisionWallet(mgr, OWNER, AGENT_A_ID);
  const walletAId = (provisioned as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(walletAId, 1_000_000n, AGENT_A_ACCOUNT);
  mgr.recordDeploymentStatus(walletAId, 'step1_deployed');
  mgr.recordRecoveryStatus(walletAId, 'verified');
  await grantPinnedPermission(permissions, AGENT_A_ID);
  ok(mgr.getPaymentReadiness(walletAId).ready, 'agent A wallet is payment-ready (real gate)');

  const nonceCalls = { count: 0 };
  const getNextNonce = async (_sender: string): Promise<number> => {
    nonceCalls.count++;
    return 7;
  };
  const factory = createAgentPaymentPayloadFactory({ wallets: agentWalletsPort(mgr), getNextNonce, now });
  return {
    dir, mgr, permissions, factory, nonceCalls, walletAId,
    agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Extract the signed transfer from a successful build result. */
function signedTx(built: { ok: true; payload: unknown }) {
  const tx = (built.payload as Record<string, unknown>)['signedTransaction'] as Record<string, unknown>;
  return {
    tx,
    header: tx['header'] as Record<string, unknown>,
    sponsor: (tx['header'] as Record<string, unknown>)['sponsor'] as Record<string, unknown>,
    sigs: tx['signatures'] as { sender: { 0: { 0: string } }; sponsor: Record<string, unknown> },
    payload: tx['payload'] as Record<string, unknown>,
  };
}

// ── Section A — the pinned 1-microCCD challenge binding ─────────────────────

test('A01 pinned challenge builds: sender Agent A, sponsor slot SPONSOR, 1 µCCD to PAY_TO, 635 NRG, empty sponsor sig, signature verifies', async () => {
  const w = await buildSectionA();
  try {
    const req = pinnedRequirement();
    eq(validateAgentRequirement(req, CAIP2), null, 'pinned challenge passes validateAgentRequirement');
    const built = await w.factory(req, w.agent);
    ok(built.ok, `pinned challenge builds (${built.ok ? '' : (built as { reason: string }).reason})`);
    if (!built.ok) return;
    eq(built.sender, AGENT_A_ACCOUNT, 'sender is Agent A’s account');
    eq(built.walletId, w.walletAId, 'wallet id is Agent A’s wallet');
    eq(built.energy, 635n, 'total energy is 635 NRG (the sponsor-covered fee)');
    const { header, sponsor, sigs, payload } = signedTx(built);
    eq(header['sender'], AGENT_A_ACCOUNT, 'tx header sender is Agent A');
    eq(sponsor['account'], SPONSOR, 'tx header sponsor is the intended sponsor account 3xRV448Q…');
    eq(sponsor['numSignatures'], 1, 'sponsor slot expects exactly one (fee) signature');
    notOk(sponsor['account'] === built.sender, 'sponsor is never the sender');
    const senderSig = sigs.sender[0][0];
    ok(typeof senderSig === 'string' && senderSig.length === 128, 'sender signature present (64-byte Ed25519)');
    eq(Object.keys(sigs.sponsor).length, 0, 'sponsor signature slot is empty (facilitator adds it at settle)');
    eq(payload['type'], 'transfer', 'payload is a plain transfer');
    eq(payload['toAddress'], PAY_TO, 'transfer goes to Agent B (payTo), not the sponsor');
    eq(payload['amount'], '1', 'transfer amount is exactly 1 microCCD');
    const pubA = recordOf(w.mgr, w.walletAId).signingPublicKeyHex;
    ok(verifyEd25519(built.digest, senderSig, pubA), 'signature verifies against Agent A’s recorded public key');
    eq(
      // The envelope the client forwards is { x402Version, payload: <inner body> }.
      senderOfEnvelope({ x402Version: 2, payload: built.payload } as unknown as PaymentPayload),
      AGENT_A_ACCOUNT,
      'envelope sender is Agent A',
    );
  } finally {
    w.close();
  }
});

test('A02 wrong network → wrong_network, nothing signed', async () => {
  const w = await buildSectionA();
  try {
    const mainnet = pinnedRequirement({ network: 'ccd:9dd9ca2d19e9396a7aabeebc22b1e2f32' } as unknown as Partial<PaymentRequirements>);
    eq(validateAgentRequirement(mainnet, CAIP2), 'wrong_network', 'mainnet challenge refused at validation');
    const built = await w.factory(mainnet, w.agent);
    eq(built.ok, false, 'mainnet challenge does not build');
    if (!built.ok) eq((built as { reason: string }).reason, 'wrong_network', 'refusal reason is wrong_network');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
  } finally {
    w.close();
  }
});

test('A03 wrong scheme → wrong_scheme, nothing signed', async () => {
  const w = await buildSectionA();
  try {
    const req = pinnedRequirement({ scheme: 'upto' } as unknown as Partial<PaymentRequirements>);
    eq(validateAgentRequirement(req, CAIP2), 'wrong_scheme', 'upto scheme refused at validation');
    const built = await w.factory(req, w.agent);
    eq(built.ok, false, 'upto challenge does not build');
    if (!built.ok) eq((built as { reason: string }).reason, 'wrong_scheme', 'refusal reason is wrong_scheme');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
  } finally {
    w.close();
  }
});

test('A04 wrong asset → wrong_asset, nothing signed', async () => {
  const w = await buildSectionA();
  try {
    const req = pinnedRequirement({ asset: 'USDC' } as unknown as Partial<PaymentRequirements>);
    eq(validateAgentRequirement(req, CAIP2), 'wrong_asset', 'non-CCD asset refused at validation');
    const built = await w.factory(req, w.agent);
    eq(built.ok, false, 'USDC challenge does not build');
    if (!built.ok) eq((built as { reason: string }).reason, 'wrong_asset', 'refusal reason is wrong_asset');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
  } finally {
    w.close();
  }
});

test('A05 amount 0 / non-numeric → invalid_amount, nothing signed', async () => {
  const w = await buildSectionA();
  try {
    for (const amount of ['0', 'abc', '-1', '1.5']) {
      const req = pinnedRequirement({ amount } as unknown as Partial<PaymentRequirements>);
      eq(validateAgentRequirement(req, CAIP2), 'invalid_amount', `amount '${amount}' refused at validation`);
      const built = await w.factory(req, w.agent);
      eq(built.ok, false, `amount '${amount}' does not build`);
      if (!built.ok) eq((built as { reason: string }).reason, 'invalid_amount', `refusal reason is invalid_amount for '${amount}'`);
    }
    eq(w.nonceCalls.count, 0, 'zero nonce fetches across all invalid amounts');
  } finally {
    w.close();
  }
});

test('A06 missing feePayer / feePayer==payTo / feePayer==sender → named refusal, nothing signed', async () => {
  const w = await buildSectionA();
  try {
    const noFee = pinnedRequirement({ extra: {} });
    eq(validateAgentRequirement(noFee, CAIP2), 'missing_fee_payer', 'challenge without feePayer refused');
    const feeIsPayTo = pinnedRequirement({ extra: { feePayer: PAY_TO } });
    eq(validateAgentRequirement(feeIsPayTo, CAIP2), 'sponsor_is_recipient', 'sponsor==recipient refused (the sponsor must not receive the transfer)');
    // sponsor==sender is NOT a validation-time refusal: validation does not
    // know the sender (it is the wallet's account, resolved at build time).
    // The builder refuses it — see agentSenderSigning.ts:506.
    const feeIsSender = pinnedRequirement({ extra: { feePayer: AGENT_A_ACCOUNT } });
    eq(validateAgentRequirement(feeIsSender, CAIP2), null, 'validation passes sponsor==sender (sender unknown until build)');
    const built = await w.factory(feeIsSender, w.agent);
    eq(built.ok, false, 'sponsor==sender does not build');
    if (!built.ok) eq((built as { reason: string }).reason, 'sponsor_is_sender', 'refusal reason is sponsor_is_sender');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
  } finally {
    w.close();
  }
});

test('A07 wrong payTo (valid address, not Agent B) → executor refuses recipient_not_allowed, zero nonce/facilitator calls', async () => {
  const w = await buildSectionA();
  try {
    // The builder does not pin payTo — the permission gate does. Drive the
    // provider executor (permission gate + readiness + builder) so the
    // allowlist refusal is proven at the layer that enforces it.
    let facilitatorCalls = 0;
    const countingFacilitator = {
      async verify(): Promise<VerifyResponse> { facilitatorCalls++; return { isValid: true }; },
      async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
        facilitatorCalls++;
        return { success: true, transaction: sha256('never'), network: r.network };
      },
      async getSupported() { return { kinds: [] }; },
    } as unknown as ConsumerFacilitator;
    const executor = createProviderPaymentExecutor({
      permissions: w.permissions,
      facilitator: countingFacilitator,
      createPaymentPayload: w.factory,
    });
    const req = pinnedRequirement({ payTo: OTHER_ADDRESS });
    const result = await executor.execute({
      ctx: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      requirement: req,
      resourceUrl: RESOURCE_URL,
      requestId: randomUUID(),
    } as never);
    eq(result.ok, false, 'payment to a non-allowlisted recipient is refused');
    eq(result.code, 'recipient_not_allowed', 'refusal reason is recipient_not_allowed (allowlist is exactly [PAY_TO])');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
    eq(facilitatorCalls, 0, 'zero facilitator calls — refused before any verification');
  } finally {
    w.close();
  }
});

test('A08 amount 2 with per-tx cap 1 → wallet_not_payment_ready: policy, zero nonce/facilitator calls', async () => {
  const w = await buildSectionA();
  try {
    let facilitatorCalls = 0;
    const countingFacilitator = {
      async verify(): Promise<VerifyResponse> { facilitatorCalls++; return { isValid: true }; },
      async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
        facilitatorCalls++;
        return { success: true, transaction: sha256('never'), network: r.network };
      },
      async getSupported() { return { kinds: [] }; },
    } as unknown as ConsumerFacilitator;
    const executor = createProviderPaymentExecutor({
      permissions: w.permissions,
      facilitator: countingFacilitator,
      createPaymentPayload: w.factory,
    });
    const req = pinnedRequirement({ amount: '2' });
    const result = await executor.execute({
      ctx: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      requirement: req,
      resourceUrl: RESOURCE_URL,
      requestId: randomUUID(),
    } as never);
    eq(result.ok, false, '2 µCCD is refused under the 1-µCCD per-transaction cap');
    eq(result.code, 'wallet_not_payment_ready: policy', 'refusal is the amount-precise readiness policy condition (before the permission gate)');
    eq(w.nonceCalls.count, 0, 'zero nonce fetches — refused before any signing');
    eq(facilitatorCalls, 0, 'zero facilitator calls — refused before any verification');
  } finally {
    w.close();
  }
});

test('A09 expired challenge → preflight refuses on expiry, zero facilitator calls', async () => {
  const w = await buildSectionA();
  try {
    // Build with a clock one hour in the past: the builder's expiry
    // (now + min(timeout, 600)) is then already past in real time.
    const pastFactory = createAgentPaymentPayloadFactory({
      wallets: agentWalletsPort(w.mgr),
      getNextNonce: async () => 7,
      now: () => Date.now() - 3_600_000,
    });
    const built = await pastFactory(pinnedRequirement(), w.agent);
    ok(built.ok, 'past-clock build still signs (expiry is enforced at preflight, not at signing)');
    if (!built.ok) return;
    // The envelope is assembled exactly as the provider executor assembles
    // it (walletX402Client.ts): x402Version + accepted requirements +
    // inner payload body.
    const envelope = {
      x402Version: 2,
      accepted: pinnedRequirement(),
      payload: built.payload,
      resource: { url: RESOURCE_URL },
      requestId: randomUUID(),
    } as unknown as PaymentPayload;
    const pre = preflightPaymentPayload(envelope, pinnedRequirement());
    eq(pre.ok, false, 'expired payload fails preflight');
    if (!pre.ok) ok(/expir/i.test(pre.reason), `preflight reason names expiry (got: ${pre.reason})`);
  } finally {
    w.close();
  }
});

test('A10 readiness is amount-precise for the pinned challenge: 1 µCCD ready, 2 µCCD policy-refused', async () => {
  const w = await buildSectionA();
  try {
    const ready1 = await w.factory.getPaymentReadiness!(
      { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      { amountMicroCcd: '1' },
    );
    ok(ready1 !== null && ready1.ready, '1 µCCD is payment-ready under the pinned policy');
    const ready2 = await w.factory.getPaymentReadiness!(
      { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      { amountMicroCcd: '2' },
    );
    ok(ready2 !== null && !ready2.ready, '2 µCCD is NOT payment-ready (per-tx cap 1)');
    if (ready2) ok(ready2.missing.includes('policy'), `missing prerequisite is policy (got: ${ready2.missing.join(',')})`);
    eq(w.nonceCalls.count, 0, 'readiness checks sign nothing');
  } finally {
    w.close();
  }
});

// ── Section B — the 11-step integrated trace (real A2A server) ──────────────

/**
 * In-memory facilitator: verify runs the REAL preflight, settle is
 * idempotent on the payment digest with a deterministic tx hash,
 * attribution is recorded first-writer-wins. The settle hash (sha256 of
 * the digest) exists nowhere on chain — it is NEVER settlement evidence
 * on its own; only the independent chain read makes a payment settled.
 */
class TestFacilitator implements ConsumerFacilitator {
  readonly records = new Map<string, { digest: string; txHash: string; block: number; agentId: string | null; walletId: string | null }>();
  verifyCalls = 0;
  settleCalls = 0;

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verifyCalls++;
    const pre = preflightPaymentPayload(payload, requirements, Math.floor(Date.now() / 1000));
    if (!pre.ok) return { isValid: false, invalidReason: 'preflight', invalidMessage: pre.reason };
    return { isValid: true };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements, opts?: { attribution?: { agentId: string; walletId: string } }): Promise<SettleResponse> {
    this.settleCalls++;
    const digest = a2aPaymentDigest(payload);
    const existing = this.records.get(digest);
    if (existing) {
      return { success: true, transaction: existing.txHash, network: requirements.network, amount: requirements.amount };
    }
    const txHash = sha256(digest);
    this.records.set(digest, {
      digest,
      txHash,
      block: TEST_BLOCK,
      agentId: opts?.attribution?.agentId ?? null,
      walletId: opts?.attribution?.walletId ?? null,
    });
    return { success: true, transaction: txHash, network: requirements.network, amount: requirements.amount };
  }

  async getSupported() {
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: SPONSOR } }] };
  }

  async getPaymentDetail(id: string): Promise<{ status: number; body: unknown }> {
    const rec = this.records.get(id);
    if (!rec) return { status: 404, body: { error: 'not found' } };
    return { status: 200, body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId } };
  }
}

type ChainBehavior =
  | { kind: 'summary'; summary: ChainTransferSummary }
  | { kind: 'unavailable' }
  | { kind: 'throw'; error: string };

/** Chain verifier fixture whose behavior the test switches mid-flow. */
class MutableChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  behavior: ChainBehavior;
  constructor(behavior: ChainBehavior) {
    this.behavior = behavior;
  }
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    if (this.behavior.kind === 'throw') throw new Error(this.behavior.error);
    if (this.behavior.kind === 'unavailable') return { status: 'unavailable' } as unknown as ChainTransferSummary;
    return this.behavior.summary;
  }
}

/** The chain summary for a correct 1 µCCD payment from Agent A to Agent B, sponsored by SPONSOR. */
function chainSummary(overrides: Partial<ChainTransferSummary> = {}): ChainTransferSummary {
  return {
    status: 'finalized',
    failed: false,
    sender: AGENT_A_ACCOUNT,
    sponsor: SPONSOR,
    recipient: PAY_TO,
    amount: '1',
    network: CAIP2,
    blockHash: CHAIN_BLOCK_HASH,
    ...overrides,
  } as ChainTransferSummary;
}

interface WorldB {
  dir: string;
  url: string;
  baseUrl: string;
  client: ReturnType<typeof createA2AClient>;
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  chain: MutableChainVerifier;
  taskStore: A2ATaskStore;
  callerWalletId: string;
  close: () => Promise<void>;
}

async function buildWorldB(behavior: ChainBehavior): Promise<WorldB> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-a-x402-path-b-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, OWNER, AGENT_A_ID);
  await seedPairing(pairing, OWNER, PROVIDER_AGENT_ID);
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    sponsorReadiness: () => 'ready',
    now,
  });
  const provisioned = await provisionWallet(mgr, OWNER, AGENT_A_ID);
  const callerWalletId = (provisioned as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(callerWalletId, 1_000_000n, AGENT_A_ACCOUNT);
  mgr.recordDeploymentStatus(callerWalletId, 'step1_deployed');
  mgr.recordRecoveryStatus(callerWalletId, 'verified');
  const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);
  await grantPinnedPermission(permissions, AGENT_A_ID);
  ok(mgr.getPaymentReadiness(callerWalletId).ready, 'agent A wallet is payment-ready (real gate)');

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const factory = createAgentPaymentPayloadFactory({ wallets: agentWalletsPort(mgr), getNextNonce, now });
  const facilitator = new TestFacilitator();
  const executor = createAgentTrustPaymentExecutor({ permissions, facilitator, createPaymentPayload: factory });

  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrl = `${origin}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
  const card = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin, payTo: PAY_TO });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  const chain = new MutableChainVerifier(behavior);
  const server = new A2AServer({
    agentId: PROVIDER_AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
    taskStore,
    facilitator,
    payTo: PAY_TO,
    feePayer: SPONSOR,
    network: CAIP2,
    chainVerifier: chain,
  });
  httpServer.on('request', server.requestListener);
  return {
    dir,
    url: origin,
    baseUrl,
    client: createA2AClient({ baseUrl }),
    executor,
    facilitator,
    chain,
    taskStore,
    callerWalletId,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => {
          taskStore.close();
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

function artifactText(task: { artifacts?: Array<{ parts?: Array<{ text?: string }> }> }): string | null {
  const part = task.artifacts?.[0]?.parts?.[0];
  return part?.text ?? null;
}

const AGENT_IDENTITY = { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 };

test('B01 11-step trace, gate ok → COMPLETED with receipt chainBlockHash, settled record + facilitator attribution', async () => {
  const w = await buildWorldB({ kind: 'summary', summary: chainSummary() });
  try {
    // Steps 1–2: Agent A requests the protected skill; Agent B answers 402
    // (INPUT_REQUIRED + payment-required). Step 3: the executor validates
    // the requirement and the permission gate + reservation run before any
    // signing. Step 4: Agent A's key signs. Step 5: the facilitator adds
    // the sponsor signature at settle. Steps 6–7: facilitator verify +
    // settle. Step 8: the server's independent chain gate reads the
    // settled hash. Step 9: the skill executes only after the gate passes.
    // Step 10: durable attribution records Agent A as payer. Step 11 (the
    // website) reads these same durable records — data layer only here.
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: AGENT_IDENTITY,
      walletId: w.callerWalletId,
      payment: w.executor,
    });
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'step 9: task COMPLETED — skill executed only after verified settlement');
    eq(artifactText(result.task), 'cba', 'step 9: artifact is the real skill result (reverse_text of abc)');
    eq(result.paid, true, 'client reports paid');
    eq(result.receipts.length, 1, 'exactly one receipt');
    const receipt = result.receipts[0];
    eq(receipt.chainBlockHash, CHAIN_BLOCK_HASH, 'step 8: receipt carries the chain-observed block hash (gate evidence, not facilitator claim)');
    eq(receipt.amount, '1', 'receipt amount is 1 microCCD');
    eq(receipt.payTo, PAY_TO, 'receipt payTo is Agent B');
    eq(receipt.network, CAIP2, 'receipt network is Testnet');
    eq(receipt.facilitatorRecordRef, receipt.paymentDigest, 'receipt facilitator ref is the payment digest');
    // Step 10: the durable task record.
    const record = w.taskStore.get(result.task.id);
    ok(record, 'durable task record exists');
    if (!record) return;
    eq(record.paymentStatus, 'settled', 'step 10: task record paymentStatus is settled');
    eq(record.paymentDigest, receipt.paymentDigest, 'step 10: record digest matches the receipt digest');
    eq(record.txHash, receipt.transaction, 'step 10: record txHash matches the receipt transaction');
    eq(record.block, TEST_BLOCK, 'step 10: record block matches the facilitator block');
    eq(record.facilitatorRecordRef, receipt.paymentDigest, 'step 10: record facilitator ref is the digest');
    eq(record.callerAgentId, AGENT_A_ID, 'step 10: record caller is Agent A');
    eq(record.walletId, w.callerWalletId, 'step 10: record wallet is Agent A’s wallet');
    // Step 10: the facilitator's durable record (what GET /payment/:digest
    // and GET /payments?agent=&wallet= expose).
    eq(w.facilitator.records.size, 1, 'exactly one facilitator record (two settles by design, one record)');
    const [facRecord] = [...w.facilitator.records.values()];
    eq(facRecord.txHash, receipt.transaction, 'facilitator record txHash matches the receipt');
    eq(facRecord.agentId, AGENT_A_ID, 'facilitator record attribution: agentId is Agent A');
    eq(facRecord.walletId, w.callerWalletId, 'facilitator record attribution: walletId is Agent A’s wallet');
    // Step 8: the chain gate actually read the settled hash.
    ok(w.chain.calls.includes(receipt.transaction), 'step 8: chain verifier read the settled transaction hash');
    // The requirement the client paid matches the pinned challenge.
    eq(result.requirement?.amount, '1', 'requirement amount is 1 microCCD');
    eq(result.requirement?.payTo, PAY_TO, 'requirement payTo is Agent B');
    eq((result.requirement?.extra as Record<string, unknown> | undefined)?.['feePayer'], SPONSOR, 'requirement feePayer is the sponsor');
  } finally {
    await w.close();
  }
});

test('B02 digest identity: a2aPaymentDigest(envelope) === facilitator record key === receipt paymentDigest', async () => {
  const w = await buildWorldB({ kind: 'summary', summary: chainSummary() });
  try {
    const first = await w.client.sendMessage({
      text: 'abc', skillId: 'reverse_text', callerAgentId: AGENT_A_ID, callerWalletId: w.callerWalletId,
    });
    if (!('task' in first)) throw new Error('expected a task, got a bare message');
    const task = first.task;
    eq(task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'payment-required task');
    const required = parsePaymentRequired(task.status.message?.metadata);
    ok(required, 'payment-required metadata parses');
    if (!required) return;
    const paid = await w.executor.pay({
      requirement: required.requirements,
      resourceUrl: `${w.baseUrl}/tasks/${task.id}`,
      requestId: randomUUID(),
      agent: AGENT_IDENTITY,
    });
    ok(paid.ok, `executor settles (${paid.ok ? '' : (paid as { reason: string }).reason})`);
    if (!paid.ok) return;
    eq(paid.sender, AGENT_A_ACCOUNT, 'executor sender is Agent A');
    const digest = a2aPaymentDigest(paid.payload);
    const facRecord = w.facilitator.records.get(digest);
    ok(facRecord, 'facilitator record is keyed by the client-computed digest');
    if (!facRecord) return;
    eq(facRecord.txHash, sha256(digest), 'facilitator tx hash is the deterministic digest hash');
    eq(facRecord.agentId, AGENT_A_ID, 'facilitator record attribution is Agent A');
    const submitted = await w.client.sendMessage({
      text: 'Payment submitted.', skillId: 'reverse_text', taskId: task.id,
      callerAgentId: AGENT_A_ID, callerWalletId: w.callerWalletId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    if (!('task' in submitted)) throw new Error('expected a task after payment submission');
    eq(submitted.task.status.state, 'TASK_STATE_COMPLETED', 'same payload completes after the chain gate');
    const receipts = parseReceipts(submitted.task.status.message?.metadata) ?? [];
    eq(receipts.length, 1, 'one receipt');
    eq(receipts[0].paymentDigest, digest, 'receipt paymentDigest is the same digest');
    eq(receipts[0].transaction, facRecord.txHash, 'receipt transaction is the facilitator record hash');
    eq(receipts[0].facilitatorRecordRef, digest, 'receipt facilitator ref is the same digest');
  } finally {
    await w.close();
  }
});

test('B03 facilitator settle success alone is NOT settlement: chain unavailable → INPUT_REQUIRED + submitted, no artifact, no auto-retry', async () => {
  const w = await buildWorldB({ kind: 'unavailable' });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: AGENT_IDENTITY,
      walletId: w.callerWalletId,
      payment: w.executor,
    });
    eq(result.paid, false, 'client does NOT report paid');
    eq(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'task stays INPUT_REQUIRED — the gate is ambiguous, not settled');
    eq(artifactText(result.task), null, 'skill never executes: no artifact');
    eq(result.receipts.length, 0, 'no receipt — nothing settled');
    const record = w.taskStore.get(result.task.id);
    ok(record, 'durable task record exists');
    if (record) eq(record.paymentStatus, 'submitted', 'record paymentStatus is submitted (facilitator settled, chain unconfirmed)');
    // The facilitator DID settle — and that is exactly the point: its
    // success is not settlement evidence. The double's hash exists nowhere
    // on chain, so the task stays unpaid.
    eq(w.facilitator.records.size, 1, 'facilitator settled (one record) — but that proves nothing on its own');
    eq(w.facilitator.settleCalls, 2, 'two settles by design (executor + server re-settle), one record');
    eq(w.chain.calls.length, 1, 'chain verifier read the hash once');
    // No auto-retry: nothing resubmits on its own after ambiguity.
    const settleCallsBefore = w.facilitator.settleCalls;
    const chainCallsBefore = w.chain.calls.length;
    await sleep(150);
    eq(w.facilitator.settleCalls, settleCallsBefore, 'no auto-retry: no further settle after the wait');
    eq(w.chain.calls.length, chainCallsBefore, 'no auto-retry: no further chain read after the wait');
  } finally {
    await w.close();
  }
});

test('B04 facilitator settle + chain mismatch (wrong recipient) → FAILED, both sides preserved, skill never executes', async () => {
  const w = await buildWorldB({ kind: 'summary', summary: chainSummary({ recipient: OTHER_ADDRESS }) });
  try {
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: AGENT_IDENTITY,
      walletId: w.callerWalletId,
      payment: w.executor,
    });
    eq(result.paid, false, 'client does NOT report paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'task FAILED on chain mismatch');
    eq(artifactText(result.task), null, 'skill never executes: no artifact');
    eq(result.receipts.length, 0, 'no receipt — nothing settled');
    // Both sides preserved: the facilitator's claim AND the chain's
    // disagreement remain in the durable record for reconciliation.
    eq(w.facilitator.records.size, 1, 'facilitator record preserved (its claim is kept, not deleted)');
    const record = w.taskStore.get(result.task.id);
    ok(record, 'durable task record exists');
    if (record) {
      eq(record.paymentStatus, 'failed', 'record paymentStatus is failed');
      const [facRecord] = [...w.facilitator.records.values()];
      eq(record.txHash, facRecord.txHash, 'record keeps the facilitator txHash for reconciliation');
      ok((record as unknown as Record<string, unknown>)['taskState'] === 'TASK_STATE_FAILED', 'record taskState is FAILED');
    }
  } finally {
    await w.close();
  }
});

test('B05 ambiguous → client-driven resubmission of the same payload completes once, one facilitator record', async () => {
  const w = await buildWorldB({ kind: 'unavailable' });
  try {
    const first = await w.client.sendMessage({
      text: 'abc', skillId: 'reverse_text', callerAgentId: AGENT_A_ID, callerWalletId: w.callerWalletId,
    });
    if (!('task' in first)) throw new Error('expected a task, got a bare message');
    const task = first.task;
    const required = parsePaymentRequired(task.status.message?.metadata);
    ok(required, 'payment-required metadata parses');
    if (!required) return;
    const paid = await w.executor.pay({
      requirement: required.requirements,
      resourceUrl: `${w.baseUrl}/tasks/${task.id}`,
      requestId: randomUUID(),
      agent: AGENT_IDENTITY,
    });
    ok(paid.ok, 'executor settles');
    if (!paid.ok) return;
    const digest = a2aPaymentDigest(paid.payload);
    const submit = async () => {
      const r = await w.client.sendMessage({
        text: 'Payment submitted.', skillId: 'reverse_text', taskId: task.id,
        callerAgentId: AGENT_A_ID, callerWalletId: w.callerWalletId,
        metadata: buildPaymentSubmittedMetadata(paid.payload),
      });
      if (!('task' in r)) throw new Error('expected a task after payment submission');
      return r.task;
    };
    const afterFirst = await submit();
    eq(afterFirst.status.state, 'TASK_STATE_INPUT_REQUIRED', 'first submission: chain unavailable → INPUT_REQUIRED');
    eq(w.facilitator.records.size, 1, 'one facilitator record after the first submission');
    eq(w.chain.calls.length, 1, 'one chain read after the first submission');
    // The chain now reports the settlement. The CLIENT resubmits the same
    // payload — nothing resubmitted on its own.
    w.chain.behavior = { kind: 'summary', summary: chainSummary() };
    const afterSecond = await submit();
    eq(afterSecond.status.state, 'TASK_STATE_COMPLETED', 'resubmission of the same payload completes');
    const receipts = parseReceipts(afterSecond.status.message?.metadata) ?? [];
    eq(receipts.length, 1, 'one receipt');
    eq(receipts[0].paymentDigest, digest, 'receipt digest is the original digest');
    eq(receipts[0].chainBlockHash, CHAIN_BLOCK_HASH, 'receipt carries the chain-observed block hash');
    eq(w.facilitator.records.size, 1, 'still exactly one facilitator record — the server re-settle is idempotent on the digest');
    eq(w.chain.calls.length, 2, 'two chain reads (one per submission)');
  } finally {
    await w.close();
  }
});

// ── Section C — provider path with the pinned challenge + runner pins ───────

interface WorldC {
  client: AgentWalletX402Client;
  provider: ReturnType<typeof createX402Provider>;
  chainSummary: { current: ChainTransferSummary };
  close: () => void;
}

async function buildWorldC(chainSummaryValue: ChainTransferSummary): Promise<WorldC> {
  const w = await buildSectionA();
  const chainSummaryHolder = { current: chainSummaryValue };
  const chain = { async readTransfer(_h: string) { return chainSummaryHolder.current; } } as unknown as ChainVerifier;
  const facilitator = mockFacilitator('ok');
  const providerExecutor = createProviderPaymentExecutor({
    permissions: w.permissions,
    facilitator,
    createPaymentPayload: w.factory,
  });
  const skills = new WalletSkills({ wallets: w.mgr, permissions: w.permissions });
  const client = new AgentWalletX402Client({ skills, executor: providerExecutor, requestIdFactory: () => 'req-1' });
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO,
    amountMicroCcd: '1',
    resourceUrl: RESOURCE_URL,
    network: CAIP2,
    feePayer: SPONSOR,
    maxTimeoutSeconds: 300,
  });
  const provider = createX402Provider(
    {
      requirements,
      resourceUrl: RESOURCE_URL,
      resource: { body: 'PROTECTED-CONTENT', url: RESOURCE_URL },
      // Real time, not the fixed clock the stub-payload suite uses: the
      // real builder stamps expiry from real now, and preflight rule 7
      // (expiry at most 600s ahead) is evaluated against the provider
      // clock — a 2001 clock would refuse every real payload as
      // over-far-future.
      now: () => Date.now(),
    },
    { facilitator, chain },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired, replayStore: new ReplayStore(), expectSender: AGENT_A_ACCOUNT, expectSponsor: SPONSOR },
  );
  return { client, provider, chainSummary: chainSummaryHolder, close: w.close };
}

test('C01 provider path with the pinned challenge: 200 with the resource + payment evidence only after verified settlement', async () => {
  const w = await buildWorldC(chainSummary());
  try {
    // Step 1–2: the client fetches the real 402 challenge and parses it.
    const challenge = w.provider.challenge();
    eq(challenge.accepts[0].scheme, 'exact', 'challenge scheme is exact');
    eq(challenge.accepts[0].network, CAIP2, 'challenge network is Testnet');
    eq(challenge.accepts[0].asset, 'CCD', 'challenge asset is CCD');
    eq(challenge.accepts[0].amount, '1', 'challenge amount is 1 microCCD');
    eq(challenge.accepts[0].payTo, PAY_TO, 'challenge payTo is Agent B');
    eq((challenge.accepts[0].extra as Record<string, unknown>)['feePayer'], SPONSOR, 'challenge feePayer is the sponsor');
    // Steps 3–9: the client pays through the real builder + executor and
    // the provider fulfills only after its independent chain read.
    const outcome = await w.client.requestAccess(w.provider, { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    eq(outcome.status, 200, 'provider returns 200 only after verified settlement');
    ok(typeof outcome.body === 'object' && outcome.body !== null, '200 carries a body');
    const body = outcome.body as Record<string, unknown>;
    const resource = body['resource'] as Record<string, unknown> | undefined;
    ok(resource, '200 carries the resource');
    if (resource) eq(resource['body'], 'PROTECTED-CONTENT', '200 carries the protected resource');
    eq(outcome.reason, 'paid', '200 reason is paid');
    ok(typeof outcome.transaction === 'string' && outcome.transaction.length === 64, '200 outcome carries the settlement transaction hash');
    const payment = body['payment'] as Record<string, unknown> | undefined;
    ok(payment, '200 carries payment evidence');
    if (payment) {
      eq(payment['amount'], '1', 'payment evidence amount is 1 microCCD');
      eq(payment['payTo'], PAY_TO, 'payment evidence payTo is Agent B');
      eq(payment['network'], CAIP2, 'payment evidence network is Testnet');
      ok(typeof payment['transaction'] === 'string' && (payment['transaction'] as string).length === 64, 'payment evidence has a transaction hash');
      eq(payment['blockHash'], CHAIN_BLOCK_HASH, 'payment evidence block hash is the chain-observed hash');
    }
  } finally {
    w.close();
  }
});

test('C02 provider path ambiguous (chain unavailable) → 503, no resource, no 200', async () => {
  const w = await buildWorldC({ status: 'unavailable' } as unknown as ChainTransferSummary);
  try {
    const outcome = await w.client.requestAccess(w.provider, { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    eq(outcome.status, 503, 'chain unavailable → 503 (ambiguous, never 200)');
    const body = outcome.body as Record<string, unknown>;
    notOk(body['body'] === 'PROTECTED-CONTENT', '503 carries no protected resource');
  } finally {
    w.close();
  }
});

test('C03 runner pins the binding: source constants, --help exits 0, uid-0 refusal', async () => {
  const src = readFileSync(RUNNER_PATH, 'utf8');
  const pins: Array<[string, string]> = [
    ['EXPECTED_SPONSOR', `const EXPECTED_SPONSOR = '${SPONSOR}';`],
    ['KNOWN_AGENT_B_PAYTO', `const KNOWN_AGENT_B_PAYTO = '${PAY_TO}';`],
    ['AMOUNT_MICRO_CCD', `const AMOUNT_MICRO_CCD = '1';`],
    ['APPROVAL_PHRASE', `const APPROVAL_PHRASE = 'APPROVE 1 MICROCCD';`],
    ['DEFAULT_FACILITATOR_URL', `const DEFAULT_FACILITATOR_URL = 'http://127.0.0.1:8787';`],
    ['DEFAULT_NODE_HOST', `const DEFAULT_NODE_HOST = 'grpc.testnet.concordium.com';`],
    ['DEFAULT_NODE_PORT', 'const DEFAULT_NODE_PORT = 20000;'],
    ['SKILL_ID', `const SKILL_ID = 'reverse_text';`],
  ];
  for (const [name, line] of pins) {
    ok(src.includes(line), `runner pins ${name}: ${line}`);
  }
  // The probe (precondition 3) runs before the readiness check
  // (precondition 4), so the sponsor provider feeds the readiness gate.
  ok(src.indexOf('Precondition 3') < src.indexOf('Precondition 4'), 'facilitator probe (precondition 3) runs before readiness (precondition 4)');
  // --help exits 0 and names the approval phrase.
  const root = new URL('..', import.meta.url).pathname;
  const help = spawnSync('node', ['node_modules/tsx/dist/cli.mjs', 'scripts/a2a-testnet-e2e.mts', '--help'], { cwd: root, encoding: 'utf8' });
  eq(help.status, 0, 'runner --help exits 0');
  ok(`${help.stdout}${help.stderr}`.includes('APPROVE 1 MICROCCD'), 'runner --help names the approval phrase');
  // A bare invocation refuses before any payment work: as root it refuses
  // the uid; otherwise it refuses the missing signing secret. Either way
  // nothing is paid, probed, or broadcast.
  const bare = spawnSync(
    'node',
    ['node_modules/tsx/dist/cli.mjs', 'scripts/a2a-testnet-e2e.mts', '--agent-a-id', 'agent-a', '--owner', OWNER],
    { cwd: root, encoding: 'utf8' },
  );
  // The runner exits 2 on a precondition failure (missing signing
  // secret / uid refusal); the refusal itself is what is pinned.
  eq(bare.status, 2, 'bare runner invocation exits 2 (precondition refusal)');
  const bareOut = `${bare.stdout}${bare.stderr}`;
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    ok(/refusing to run as root/i.test(bareOut), 'bare runner refuses the uid-0 invocation');
  } else {
    ok(/AGENT_SIGNING_SECRET/i.test(bareOut), 'bare runner refuses the missing signing secret');
  }
});

test('C04 classifyCompatibility: facilitator announcing SPONSOR is usable; a different sponsor is not the pinned one', async () => {
  const announcing = (feePayer: string | undefined, network: string = CAIP2) => ({
    kinds: [
      {
        x402Version: 2,
        scheme: 'exact',
        network,
        ...(feePayer ? { extra: { feePayer } } : {}),
      },
    ],
  });
  const good = classifyCompatibility(announcing(SPONSOR) as never);
  eq(good.usable, true, 'facilitator announcing the pinned sponsor is usable');
  eq(good.feePayer, SPONSOR, 'compatibility feePayer is the pinned sponsor');
  const other = classifyCompatibility(announcing(OTHER_ADDRESS) as never);
  eq(other.usable, true, 'a different feePayer still classifies as usable — the runner must compare it, not trust it');
  notOk(other.feePayer === SPONSOR, 'a different feePayer is NOT the pinned sponsor (runner precondition 3 refuses it)');
  const none = classifyCompatibility(announcing(undefined) as never);
  eq(none.usable, false, 'no announced feePayer → not usable');
  eq(none.code, 'NO_FEE_PAYER', 'refusal code is NO_FEE_PAYER');
  const mainnet = classifyCompatibility(announcing(SPONSOR, 'ccd:9dd9ca2d19e9396a7aabeebc22b1e2f32') as never);
  eq(mainnet.usable, false, 'facilitator without a Testnet kind → not usable');
  eq(mainnet.code, 'NO_CCD_NETWORK', 'refusal code is NO_CCD_NETWORK');
});

// ── runner ──────────────────────────────────────────────────────────────────

let failures = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL - ${name}\n  ${(e as Error).stack ?? e}`);
  }
}
console.log(`\n${tests.length - failures}/${tests.length} passed`);
if (failures > 0) process.exit(1);
