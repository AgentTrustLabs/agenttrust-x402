/**
 * Attribution + reservation-before-signing tests.
 *
 * Proves the ordering the A2A payment path guarantees
 * (`src/a2a/payment.ts` → `src/pairing/walletX402Client.ts` →
 * `src/pairing/paymentGate.ts` → `src/payments/x402.ts`):
 *
 *   1. The readiness pre-check runs BEFORE any payment work: a not-ready
 *      wallet is refused and the signing factory is NEVER invoked (the
 *      factory call count is the assertion — an error code alone is not
 *      enough).
 *   2. A reservation is created BEFORE signing: inside the signing
 *      factory, a pending reservation for the exact amount already
 *      exists; after a successful settle that reservation is finalized
 *      (never left pending, never double-reserved).
 *   3. The settled envelope carries walletId/agentId, and the
 *      facilitator record attributes the payment to that agent + wallet.
 *   4. Attribution + reservationId flow through to settle: the
 *      facilitator's settle receives the attribution, and the
 *      reservation the executor created is the one finalized by
 *      `authorizePayment` on settle success.
 *
 * Negative cases (each asserts SIGNING WAS NEVER INVOKED — the nonce
 * counter and the factory call counter are the spies):
 *
 *   5. Reservation failure (recipient outside the allowlist) → refused
 *      with `reservation_failed`; factory never invoked, no nonce
 *      fetched, no reservation created.
 *   6. Wrong owner (ownerWalletAddress does not own the agent wallet) →
 *      refused; factory never invoked, no nonce fetched, nothing signed.
 *
 * No chain, no broadcast, no real keys: all signers are in-test Ed25519
 * keypairs in the in-memory key store, the nonce is injected (fixed 7),
 * and real time is used so the signed transaction's expiry passes
 * preflight.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-attribution-reservation.test.mts
 */

import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
} from '../src/x402/agentSenderSigning.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const WRONG_OWNER = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S'; // valid address, owns no wallet here
const AGENT_A_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AGENT_A_ID = 'agent-a';
const AGENT_C_ID = 'agent-c';
const AGENT_E_ID = 'agent-e';
const TEST_BLOCK = 51107042;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── test facilitator double (tests only) ────────────────────────────────────

/**
 * In-memory facilitator: verify runs the REAL preflight, settle is
 * idempotent on the payment digest with a deterministic tx hash, and the
 * attribution each settle carried is recorded (first-writer-wins).
 */
class TestFacilitator implements ConsumerFacilitator {
  readonly records = new Map<string, { digest: string; txHash: string; block: number; agentId: string | null; walletId: string | null }>();
  readonly settleAttributions: Array<{ agentId: string | null; walletId: string | null }> = [];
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
    this.settleAttributions.push({ agentId: opts?.attribution?.agentId ?? null, walletId: opts?.attribution?.walletId ?? null });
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
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: FEE_PAYER } }] };
  }

  async getPaymentDetail(id: string): Promise<{ status: number; body: unknown }> {
    const rec = this.records.get(id);
    if (!rec) return { status: 404, body: { error: 'not found' } };
    return { status: 200, body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId } };
  }
}

// ── stack fixtures (real modules, in-test keys, fixed nonce) ────────────────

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

async function grantPermissionAs(
  permissions: PermissionManager,
  agentId: string,
  policy: 'bounded_auto' | 'manual',
  recipientAllowlist: string[] | null = null,
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist, policy,
    challenge, signature, accountInfo: accountInfo as never,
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
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  nonceCalls: { count: number };
  factoryCalls: { count: number };
  walletAId: string;
  walletCId: string;
  walletEId: string;
  /** Spied factory: counts invocations and observes the reservation state at signing time. */
  spiedFactory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  observedPendingAtSigning: Array<{ amount: string; status: string }> | null;
  close: () => void;
}

/**
 * Agent A: fully ready (funded + deployed + recovery verified +
 * bounded_auto permission). Agent C: ready except NO permission.
 * Agent E: fully ready except its allowlist excludes payTo (recipient
 * outside the allowlist). Sponsor evidence is 'ready' by construction.
 */
async function buildWorld(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-attr-resv-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  for (const agentId of [AGENT_A_ID, AGENT_C_ID, AGENT_E_ID]) {
    await seedPairing(pairing, OWNER, agentId);
  }
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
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
  const walletCId = await provisionReady(AGENT_C_ID, AGENT_A_ACCOUNT);
  const walletEId = await provisionReady(AGENT_E_ID, AGENT_A_ACCOUNT);
  await grantPermissionAs(permissions, AGENT_A_ID, 'bounded_auto');
  await grantPermissionAs(permissions, AGENT_E_ID, 'bounded_auto', [OWNER]); // allowlist excludes payTo
  // Agent C deliberately gets NO permission.
  ok(mgr.getPaymentReadiness(walletAId).ready, 'agent A wallet is payment-ready (real gate)');
  ok(!mgr.getPaymentReadiness(walletCId).ready, 'agent C wallet is NOT payment-ready (no permission)');
  ok(mgr.getPaymentReadiness(walletEId).ready, 'agent E wallet is payment-ready (allowlist is checked at reservation, not readiness)');

  const nonceCalls = { count: 0 };
  const getNextNonce = async (_sender: string): Promise<number> => {
    nonceCalls.count++;
    return 7;
  };
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const facilitator = new TestFacilitator();

  const world = {
    dir,
    mgr,
    permissions,
    factory,
    executor: null as unknown as A2APaymentExecutor,
    facilitator,
    nonceCalls,
    factoryCalls: { count: 0 },
    walletAId,
    walletCId,
    walletEId,
    spiedFactory: null as unknown as ReturnType<typeof createAgentPaymentPayloadFactory>,
    observedPendingAtSigning: null as Array<{ amount: string; status: string }> | null,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };

  // The spy wraps the REAL factory: it counts invocations and, at the
  // moment signing is about to happen, records the reservation state the
  // executor has already created. The spy carries getPaymentReadiness so
  // the executor's pre-check runs exactly as in production wiring.
  const spiedFactory = Object.assign(
    async (req: PaymentRequirements, agent: { agentId: string; ownerWalletAddress: string; network: string }) => {
      world.factoryCalls.count++;
      const perm = permissions.getPermission(agent.ownerWalletAddress, agent.agentId, agent.network);
      world.observedPendingAtSigning = [...(perm?.reservations.values() ?? [])].map((r) => ({
        amount: String(r.amount),
        status: r.status,
      }));
      return factory(req, agent);
    },
    { getPaymentReadiness: factory.getPaymentReadiness },
  ) as unknown as ReturnType<typeof createAgentPaymentPayloadFactory>;
  world.spiedFactory = spiedFactory;
  world.executor = createAgentTrustPaymentExecutor({
    permissions,
    facilitator,
    createPaymentPayload: spiedFactory,
  });
  return world;
}

function reservationsOf(w: World, agentId: string): Array<{ amount: string; status: string }> {
  const perm = w.permissions.getPermission(OWNER, agentId, CAIP2);
  return [...(perm?.reservations.values() ?? [])].map((r) => ({ amount: String(r.amount), status: r.status }));
}

// ── tests ───────────────────────────────────────────────────────────────────

test('readiness pre-check runs before payment: not-ready wallet refused, signing factory NEVER invoked', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-c/payment',
      requestId: 'req-attr-not-ready',
      agent: { agentId: AGENT_C_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'not-ready payment is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: policy', 'refusal names the missing policy');
    eq(w.factoryCalls.count, 0, 'SIGNING FACTORY NEVER INVOKED — the pre-check refused first');
    eq(w.nonceCalls.count, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
    eq(w.facilitator.verifyCalls, 0, 'facilitator verify never called');
    eq(reservationsOf(w, AGENT_C_ID).length, 0, 'no reservation was created for the refused payment');
  } finally {
    w.close();
  }
});

test('reservation is created before signing: pending reservation exists at signing time, finalized after settle', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-attr-reservation',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, `payment succeeds (${paid.ok ? '' : (paid as { reason: string }).reason})`);
    eq(w.factoryCalls.count, 1, 'signing factory invoked exactly once');
    eq(w.nonceCalls.count, 1, 'exactly one nonce fetch (one signing)');
    // Observed INSIDE the factory, at signing time: the reservation was
    // already there — the executor reserved before it built the payload.
    ok(w.observedPendingAtSigning !== null, 'the factory observed the reservation state at signing time');
    eq(w.observedPendingAtSigning?.length, 1, 'exactly one reservation existed at signing time');
    eq(w.observedPendingAtSigning?.[0]?.amount, '1', 'the reservation at signing time is for the requirement amount (1 µCCD)');
    eq(w.observedPendingAtSigning?.[0]?.status, 'pending', 'the reservation at signing time is pending');
    // After a successful settle the reservation is finalized, not left
    // pending and not double-counted.
    const after = reservationsOf(w, AGENT_A_ID);
    eq(after.length, 1, 'exactly one reservation exists after the payment');
    eq(after[0]?.status, 'finalized', 'the reservation is finalized after settle');
    eq(after[0]?.amount, '1', 'the finalized reservation is for 1 µCCD');
    eq(w.facilitator.settleCalls, 1, 'facilitator settle called exactly once');
  } finally {
    w.close();
  }
});

test('envelope carries walletId/agentId: executor result + facilitator record attribute agent A', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-attr-envelope',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, `payment succeeds (${paid.ok ? '' : (paid as { reason: string }).reason})`);
    if (!paid.ok) return;
    eq(paid.walletId, w.walletAId, 'envelope walletId is Agent A’s wallet');
    eq(paid.sender, AGENT_A_ACCOUNT, 'envelope sender is Agent A’s account');
    eq(w.facilitator.records.size, 1, 'one facilitator record');
    const rec = [...w.facilitator.records.values()][0] as { agentId: string | null; walletId: string | null };
    eq(rec.agentId, AGENT_A_ID, 'facilitator record attributes Agent A');
    eq(rec.walletId, w.walletAId, 'facilitator record attributes Agent A’s wallet');
  } finally {
    w.close();
  }
});

test('attribution + reservationId flow through to settle: settle carries the attribution, reservation finalized by authorizePayment', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-attr-settle-flow',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, `payment succeeds (${paid.ok ? '' : (paid as { reason: string }).reason})`);
    eq(w.facilitator.settleAttributions.length, 1, 'settle was called exactly once');
    eq(w.facilitator.settleAttributions[0]?.agentId, AGENT_A_ID, 'settle attribution carries Agent A');
    eq(w.facilitator.settleAttributions[0]?.walletId, w.walletAId, 'settle attribution carries Agent A’s wallet');
    // The reservation the executor created is the one authorizePayment
    // finalized on settle success — the lifecycle is end-to-end.
    const after = reservationsOf(w, AGENT_A_ID);
    eq(after.filter((r) => r.status === 'finalized').length, 1, 'one reservation finalized by the settle lifecycle');
    eq(after.filter((r) => r.status === 'pending').length, 0, 'no reservation left pending after settle');
    notOk(w.facilitator.settleAttributions.some((a) => a.agentId === null || a.walletId === null), 'no settle carried a null attribution');
  } finally {
    w.close();
  }
});

test('NEGATIVE — reservation failure (recipient outside allowlist): refused, signing factory NEVER invoked', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-e/payment',
      requestId: 'req-attr-allowlist',
      agent: { agentId: AGENT_E_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment to a non-allowlisted recipient is refused');
    if (paid.ok) return;
    eq(paid.reason, 'recipient_not_allowed', 'refusal names the allowlist denial (the gate refused before any signing)');
    eq(w.factoryCalls.count, 0, 'SIGNING FACTORY NEVER INVOKED — the reservation gate refused first');
    eq(w.nonceCalls.count, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
    eq(reservationsOf(w, AGENT_E_ID).length, 0, 'no reservation was created for the refused payment');
  } finally {
    w.close();
  }
});

test('NEGATIVE — wrong owner: refused, signing factory NEVER invoked', async () => {
  const w = await buildWorld();
  try {
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-attr-wrong-owner',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: WRONG_OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment with the wrong owner is refused');
    if (paid.ok) return;
    eq(paid.reason, 'no_permission', 'refusal is no_permission (no permission exists for the wrong owner)');
    eq(w.factoryCalls.count, 0, 'SIGNING FACTORY NEVER INVOKED — the reservation gate refused first');
    eq(w.nonceCalls.count, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${name}\n  ${(e as Error).message}`);
  }
}
console.log(`\na2a-attribution-reservation: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
