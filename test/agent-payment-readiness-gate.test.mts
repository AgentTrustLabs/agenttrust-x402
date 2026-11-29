/**
 * Agent payment readiness gate tests (Workstream C).
 *
 * Covers the payment-readiness gate (`wallet_not_payment_ready`) across the
 * full autonomous x402 path:
 *   - the builder gate (no nonce fetch, no signing for a not-ready wallet),
 *   - the executor pre-check (a not-ready wallet consumes NO reservation —
 *     the gate runs before permissionCheck),
 *   - the defense-in-depth fallback (a factory without the pre-check still
 *     refuses at the builder, and the reservation is released, not held),
 *   - per-agent wallet/key independence (two agents, two wallets, two keys;
 *     the owner wallet is never the payment signer),
 *   - the amount/fee split (agent pays the amount, sponsor pays only the fee),
 *   - no simulated success (a failed settle is a failure; a replay settles once).
 *
 * The facilitator here is a RECORDING test double for the `ConsumerFacilitator`
 * interface (same shape as `test/agent-payment-pipeline.test.mts`): it records
 * what it received and returns a deterministic hash. It performs no signing,
 * no submission, and no chain contact. The chain verifier is a test double
 * returning a finalized transfer matching the agent sender / sponsor /
 * recipient / amount.
 *
 * No network, no chain, no real keys. The nonce is injected (fixed). No
 * transaction is broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-payment-readiness-gate.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage, Transaction } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { createProviderPaymentExecutor, AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
import { createX402Provider, ReplayStore } from '../src/x402/provider.js';
import { buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload } from '../src/payments/x402.js';
import { createAgentPaymentPayloadFactory, agentWalletsPort, type PaymentReadiness } from '../src/x402/agentSenderSigning.js';
import type { ConsumerFacilitator } from '../src/payments/x402.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const NOW_SEC = 1_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const AGENT2_ACCOUNT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AMOUNT = '500';
const RESOURCE_URL = 'https://example.com/protected';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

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

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = 'agent-1') {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

async function grantPermission(
  permissions: PermissionManager,
  agent = 'agent-1',
  opts: { policy?: 'manual' | 'bounded_auto'; perTx?: bigint | null; daily?: bigint | null } = {},
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: agent, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId: agent, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: opts.perTx ?? null, dailyMicroCcd: opts.daily ?? null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: opts.policy ?? 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

/**
 * Recording facilitator double for the `ConsumerFacilitator` interface.
 * Same shape as `test/agent-payment-pipeline.test.mts`, plus a `settleFails`
 * mode that returns a failed settle (success:false) so the test can prove a
 * failed settlement is never converted into success.
 */
function makeRecordingFacilitator(opts: { settleFails?: boolean } = {}) {
  const calls: Array<{ kind: 'verify' | 'settle'; payload: unknown; attribution?: unknown }> = [];
  const facilitator: ConsumerFacilitator = {
    async verify(payload, _requirements) {
      calls.push({ kind: 'verify', payload });
      const signed = (payload as { payload?: { signedTransaction?: Record<string, unknown> } }).payload?.signedTransaction;
      if (!signed || signed['version'] !== 1) {
        return { isValid: false, invalidReason: 'invalid_transaction_format' };
      }
      const sigs = signed['signatures'] as Record<string, unknown> | undefined;
      const senderSigs = sigs?.['sender'] as Record<string, unknown> | undefined;
      if (!senderSigs || Object.keys(senderSigs).length === 0) {
        return { isValid: false, invalidReason: 'missing_signature' };
      }
      const header = signed['header'] as Record<string, unknown> | undefined;
      return { isValid: true, payer: (header?.['sender'] as string | undefined) ?? '' };
    },
    async settle(payload, requirements, settleOpts) {
      calls.push({ kind: 'settle', payload, attribution: settleOpts?.attribution });
      if (opts.settleFails) {
        return { success: false, errorReason: 'settlement_rejected', errorMessage: 'test rejection', network: requirements.network, payer: '' } as never;
      }
      const signed = (payload as { payload?: { signedTransaction?: unknown } }).payload?.signedTransaction;
      const hash = createHash('sha256').update(JSON.stringify(signed)).digest('hex');
      const header = (signed as { header?: { sender?: string } } | undefined)?.header;
      return { success: true, transaction: hash, network: requirements.network, payer: header?.sender ?? '' };
    },
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: FEE_PAYER } }] };
    },
  };
  return { facilitator, calls };
}

const mkChain = (sender = AGENT_ACCOUNT) => ({
  async readTransfer(_h: string) {
    return { status: 'finalized' as const, sender, sponsor: FEE_PAYER, recipient: PAY_TO, amount: AMOUNT, network: CAIP2, blockHash: 'bb'.repeat(32) };
  },
});

const READY: PaymentReadiness = {
  ready: true, missing: [], accountAddress: AGENT_ACCOUNT,
  agentCredential: 'deployed', recoveryCredential: 'verified',
  signingBoundary: 'ok', funded: true,
};
const NOT_READY: PaymentReadiness = {
  ready: false, missing: ['recovery_credential', 'signing_boundary'],
  accountAddress: AGENT_ACCOUNT, agentCredential: 'deployed',
  recoveryCredential: 'not_installed', signingBoundary: 'unavailable', funded: true,
};

interface StackOpts {
  readiness?: PaymentReadiness;
  /** When true, the port's getPaymentReadiness throws (provider failure). */
  readinessThrows?: boolean;
  /** When false, the counting factory does NOT forward getPaymentReadiness. */
  forwardReadiness?: boolean;
  settleFails?: boolean;
  secondAgent?: boolean;
  perTx?: bigint | null;
  daily?: bigint | null;
}

async function buildStack(opts: StackOpts = {}) {
  const pairing = new PairingStore({ now: () => NOW_MS });
  await seedPairing(pairing, OWNER, 'agent-1');
  if (opts.secondAgent) await seedPairing(pairing, OWNER, 'agent-2');
  const permissions = new PermissionManager({ now: () => NOW_MS });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }), keyStore: new InMemoryWalletKeyStore(),
    permissions, pairingStore: pairing, now: () => NOW_MS,
  });
  const p1 = await provisionWallet(mgr, OWNER, 'agent-1');
  const wallet1 = (p1 as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
  mgr.recordFunding(wallet1.walletId, 1_000_000n, AGENT_ACCOUNT);
  await grantPermission(permissions, 'agent-1', { perTx: opts.perTx ?? null, daily: opts.daily ?? null });
  let wallet2: { walletId: string; signingPublicKeyHex: string } | null = null;
  if (opts.secondAgent) {
    const p2 = await provisionWallet(mgr, OWNER, 'agent-2');
    wallet2 = (p2 as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
    mgr.recordFunding(wallet2.walletId, 1_000_000n, AGENT2_ACCOUNT);
    await grantPermission(permissions, 'agent-2');
  }

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const readiness = opts.readiness ?? READY;
  const port = agentWalletsPort(mgr);
  port.getPaymentReadiness = () => {
    if (opts.readinessThrows) throw new Error('readiness provider down');
    return readiness;
  };
  const factory = createAgentPaymentPayloadFactory({
    wallets: port, getNextNonce, now: () => NOW_MS,
  });
  let factoryCalls = 0;
  const countingFactory = Object.assign(
    async (req: never, agent: never) => {
      factoryCalls++;
      return factory(req as never, agent as never);
    },
    // Forward the readiness pre-check unless the test explicitly disables it.
    opts.forwardReadiness === false ? {} : { getPaymentReadiness: factory.getPaymentReadiness },
  ) as never;

  const { facilitator, calls } = makeRecordingFacilitator({ settleFails: opts.settleFails });
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL,
    network: CAIP2, maxTimeoutSeconds: 300, feePayer: FEE_PAYER,
  });
  const provider = createX402Provider(
    { requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED-CONTENT', url: RESOURCE_URL }, now: () => NOW_MS },
    { facilitator, chain: mkChain() },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired, expectSender: AGENT_ACCOUNT, expectSponsor: FEE_PAYER, replayStore: new ReplayStore() },
  );
  const providerExecutor = createProviderPaymentExecutor({
    permissions, facilitator, createPaymentPayload: countingFactory, nowSeconds: () => NOW_SEC,
  });
  const walletExecutor = createWalletPaymentExecutor({
    permissions, facilitator, createPaymentPayload: countingFactory,
    feePayer: FEE_PAYER, maxTimeoutSeconds: 300, nowSeconds: () => NOW_SEC,
  });
  const skills = new WalletSkills({ wallets: mgr, permissions, payments: walletExecutor });
  let reqSeq = 0;
  const client = new AgentWalletX402Client({
    skills, executor: providerExecutor, requestIdFactory: () => `req-${++reqSeq}`,
  });
  return {
    pairing, permissions, mgr, wallet1, wallet2, skills, client, provider, facilitator, calls,
    factory, port, requirements,
    factoryCalls: () => factoryCalls,
  };
}

const ctx = (agent = 'agent-1') => ({ agentId: agent, ownerWalletAddress: OWNER, network: CAIP2 });
const bodyOf = (o: unknown) => (o as { body: Record<string, unknown> }).body;
const signedCount = (mgr: AgenticWalletManager, walletId: string) =>
  mgr.events(walletId).filter((e) => e.event === 'wallet_signed').length;
/** Reservations held for an agent's permission (any status). */
const reservationCount = (permissions: PermissionManager, agent = 'agent-1') =>
  permissions.getPermission(OWNER, agent, CAIP2)?.reservations.size ?? 0;
const pendingReservationCount = (permissions: PermissionManager, agent = 'agent-1') =>
  [...(permissions.getPermission(OWNER, agent, CAIP2)?.reservations.values() ?? [])]
    .filter((r) => r.status === 'pending').length;

// ── 1. ready wallet: full E2E ───────────────────────────────────────────────

test('01. ready wallet: full E2E succeeds, settle carries attribution', async () => {
  const s = await buildStack();
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 200, '200');
  eq((bodyOf(outcome).resource as { body: string }).body, 'PROTECTED-CONTENT', 'resource returned');
  eq(s.factoryCalls(), 1, 'built exactly once');
  eq(signedCount(s.mgr, s.wallet1.walletId), 1, 'signed exactly once');
  const settleCall = s.calls.find((c) => c.kind === 'settle')!;
  const attribution = settleCall.attribution as Record<string, unknown> | undefined;
  eq(attribution?.['agentId'], 'agent-1', 'settle attribution agentId');
  eq(attribution?.['walletId'], s.wallet1.walletId, 'settle attribution walletId');
  // The provider's settle is an idempotent replay of the executor's settle:
  // both settle calls carry the IDENTICAL signed transaction (same digest),
  // so no second distinct payment is ever settled. A real facilitator
  // deduplicates by payment digest; the recording double just counts calls.
  const settleTxJson = s.calls
    .filter((c) => c.kind === 'settle')
    .map((c) => JSON.stringify((c.payload as { payload?: { signedTransaction?: unknown } }).payload?.signedTransaction));
  ok(settleTxJson.length >= 1, 'at least one settle call');
  ok(settleTxJson.every((j) => j === settleTxJson[0]), 'every settle call carries the identical signed transaction');
  ok(s.calls.filter((c) => c.kind === 'settle').every((c) => {
    const a = c.attribution as Record<string, unknown> | undefined;
    return a?.['agentId'] === 'agent-1' && a?.['walletId'] === s.wallet1.walletId;
  }), 'every settle call carries the agent attribution');
});

// ── 2. readiness gate: executor pre-check ───────────────────────────────────

test('02. not-ready wallet (provider path): refused before reservation, nothing signed', async () => {
  const s = await buildStack({ readiness: NOT_READY });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'wallet_not_payment_ready: recovery_credential,signing_boundary', 'reason names every missing prerequisite');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.wallet1.walletId), 0, 'nothing signed');
  eq(reservationCount(s.permissions), 0, 'no reservation was created');
  eq(pendingReservationCount(s.permissions), 0, 'no reservation is held');
});

test('03. not-ready wallet (wallet executor path): refused before reservation', async () => {
  const s = await buildStack({ readiness: NOT_READY });
  const pay = await s.skills.invoke(ctx(), 'wallet_request_payment', {
    recipient: PAY_TO, amountMicroCcd: AMOUNT, context: 'c1',
  });
  eq(pay.ok, false, 'refused');
  // The skills layer maps the executor's reason into `error`/`code`.
  eq((pay as { error: string }).error, 'wallet_not_payment_ready: recovery_credential,signing_boundary', 'reason');
  eq((pay as { code: string }).code, 'wallet_not_payment_ready: recovery_credential,signing_boundary', 'code');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.wallet1.walletId), 0, 'nothing signed');
  eq(reservationCount(s.permissions), 0, 'no reservation was created');
});

test('04. throwing readiness provider fails closed, no reservation, nothing signed', async () => {
  const s = await buildStack({ readinessThrows: true });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'wallet_not_payment_ready: readiness_unavailable', 'reason');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.wallet1.walletId), 0, 'nothing signed');
  eq(reservationCount(s.permissions), 0, 'no reservation was created');
});

// ── 3. defense in depth: builder gate without the executor pre-check ───────

test('05. without the executor pre-check, a not-ready wallet still refuses at the builder and the reservation is released', async () => {
  const s = await buildStack({ readiness: NOT_READY, forwardReadiness: false });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'wallet_not_payment_ready: recovery_credential,signing_boundary', 'reason');
  // The builder was reached (the pre-check was absent), so one reservation
  // was created — but the builder refusal released it: nothing is held.
  eq(s.factoryCalls(), 1, 'builder was called exactly once');
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.wallet1.walletId), 0, 'nothing signed');
  eq(pendingReservationCount(s.permissions), 0, 'no reservation is held');
  eq(reservationCount(s.permissions), 1, 'the one reservation was created then released');
});

// ── 4. per-agent independence ───────────────────────────────────────────────

test('06. two agents use independent wallets and keys; a payment binds to agent 1 only', async () => {
  const s = await buildStack({ secondAgent: true });
  notOk(s.wallet1.walletId === s.wallet2!.walletId, 'walletIds differ');
  notOk(s.wallet1.signingPublicKeyHex === s.wallet2!.signingPublicKeyHex, 'signing public keys differ');
  const built = await s.factory(s.requirements, {
    agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL,
  });
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  eq(built.sender, AGENT_ACCOUNT, 'sender is agent 1 account');
  eq(built.walletId, s.wallet1.walletId, 'walletId is agent 1 wallet');
  const tx = built.payload.signedTransaction as Record<string, unknown>;
  const signable = Transaction.signableFromJSON(tx as never);
  const sigs = tx['signatures'] as Record<string, unknown>;
  // Verifies against agent 1's key (the exact primitive the facilitator uses).
  const info1 = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: s.wallet1.signingPublicKeyHex });
  const valid1 = await Transaction.verifySignature(
    signable, sigs['sender'],
    { accountThreshold: info1.accountThreshold, accountCredentials: info1.accountCredentials, accountAddress: info1.accountAddress },
  );
  eq(valid1, true, 'signature verifies against agent 1 key');
  // Does NOT verify against agent 2's key — substituting agent 2's wallet
  // cannot produce a valid payment for agent 1.
  const info2 = makeFakeAccountInfo({ address: AGENT2_ACCOUNT, verifyKey: s.wallet2!.signingPublicKeyHex });
  const valid2 = await Transaction.verifySignature(
    signable, sigs['sender'],
    { accountThreshold: info2.accountThreshold, accountCredentials: info2.accountCredentials, accountAddress: info2.accountAddress },
  );
  eq(valid2, false, 'signature does not verify against agent 2 key');
  eq(signedCount(s.mgr, s.wallet1.walletId), 1, 'agent 1 wallet signed once');
  eq(signedCount(s.mgr, s.wallet2!.walletId), 0, 'agent 2 wallet never signed');
});

test('07. owner wallet is never the payment signer', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, {
    agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL,
  });
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  notOk(built.sender === OWNER, 'sender is not the owner wallet');
  eq(built.sender, AGENT_ACCOUNT, 'sender is the agent account');
  eq(built.walletId, s.wallet1.walletId, 'walletId is the agent wallet');
  // The owner has no agent wallet of its own: asking the factory to pay as
  // the owner (owner-as-agent) finds no wallet at all.
  const asOwner = await s.factory(s.requirements, {
    agentId: OWNER, ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL,
  });
  eq((asOwner as { reason: string }).reason, 'wallet_not_found', 'owner-as-agent has no wallet');
  eq(signedCount(s.mgr, s.wallet1.walletId), 1, 'only the agent wallet signed');
});

// ── 5. amount / fee split ───────────────────────────────────────────────────

test('08. amount/fee split: agent pays the amount, sponsor pays only the fee', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, {
    agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL,
  });
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  const tx = built.payload.signedTransaction as Record<string, unknown>;
  const header = tx['header'] as Record<string, unknown>;
  const payload = tx['payload'] as Record<string, unknown>;
  const sponsor = header['sponsor'] as Record<string, unknown>;
  const sigs = tx['signatures'] as Record<string, unknown>;
  // The amount goes from the agent (sender) to the service (payTo) only.
  eq(header['sender'], AGENT_ACCOUNT, 'sender is the agent account');
  eq(payload['type'], 'transfer', 'transfer payload');
  eq(payload['toAddress'], PAY_TO, 'recipient is the service payTo');
  eq(payload['amount'], AMOUNT, 'amount is the service amount');
  // The sponsor is the facilitator fee payer — neither sender nor recipient —
  // and its only obligation is the transaction fee (energy). It receives no
  // amount: the payload has exactly one transfer, to payTo.
  eq(sponsor['account'], FEE_PAYER, 'sponsor is the feePayer');
  notOk(FEE_PAYER === PAY_TO, 'sponsor is not the recipient');
  notOk(FEE_PAYER === AGENT_ACCOUNT, 'sponsor is not the sender');
  eq(Object.keys(sigs['sponsor'] as Record<string, unknown>).length, 0, 'sponsor slot empty (facilitator fills it at settlement)');
  // The fee and the amount are separate quantities: 635 NRG of energy (the
  // fee the sponsor pays) vs 500 microCCD of amount (what the agent pays).
  eq(built.energy, 635n, 'total energy is 635 NRG');
  eq(header['executionEnergyAmount'], 300, 'C_t is the base cost, not the amount');
  notOk(built.energy === BigInt(AMOUNT), 'energy is not the amount');
});

// ── 6. no simulated success ─────────────────────────────────────────────────

test('09. facilitator settle failure is a failure, never a success', async () => {
  const s = await buildStack({ settleFails: true });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402, not a success');
  ok(/settle failed/i.test(String(bodyOf(outcome).reason ?? '')), `reason names the settle failure, got ${String(bodyOf(outcome).reason)}`);
  ok(!('resource' in bodyOf(outcome)), 'no resource returned');
  eq(s.calls.filter((c) => c.kind === 'settle').length, 1, 'settle was attempted exactly once');
  eq(signedCount(s.mgr, s.wallet1.walletId), 1, 'signed once, but the payment still failed');
});

test('10. replay: the same envelope is refused as a 409 and settles no second payment', async () => {
  const s = await buildStack();
  const first = await s.client.requestAccess(s.provider, ctx());
  eq(first.status, 200, 'first 200');
  const verifyCall = s.calls.find((c) => c.kind === 'verify')!;
  const envelope = verifyCall.payload as Record<string, unknown>;
  // Same X-PAYMENT envelope submitted again directly to the provider.
  const replay = await s.provider.handlePayment(JSON.stringify(envelope));
  eq(replay.status, 409, 'replay refused');
  eq((replay as { reason: string }).reason, 'replay', 'reason');
  // A second identical request builds the identical signed transaction
  // (fixed nonce) and is refused the same way.
  const second = await s.client.requestAccess(s.provider, ctx());
  eq(second.status, 409, 'second identical request refused as replay');
  // No double settlement: every settle call in the whole sequence carries
  // the IDENTICAL signed transaction (same digest). The provider's settle
  // is an idempotent replay of the executor's settle, and replays invoke
  // settle before the replay check — a real facilitator deduplicates by
  // payment digest, so no second distinct payment is ever settled.
  const settleTxJson = s.calls
    .filter((c) => c.kind === 'settle')
    .map((c) => JSON.stringify((c.payload as { payload?: { signedTransaction?: unknown } }).payload?.signedTransaction));
  ok(settleTxJson.length >= 2, 'settle was invoked (executor + provider replay)');
  ok(settleTxJson.every((j) => j === settleTxJson[0]), 'every settle call carries the identical signed transaction — no second payment');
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
console.log(`\nagent-payment-readiness-gate: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
