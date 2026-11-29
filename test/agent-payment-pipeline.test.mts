/**
 * Agent payment pipeline tests (`src/pairing/walletPaymentPipeline.ts`,
 * `src/pairing/walletX402Client.ts`) with the REAL agent builder
 * (`src/x402/agentSenderSigning.ts`).
 *
 * Proves the end-to-end flow against the real `provider.handlePayment` shape:
 *   402 challenge → parse → wallet status/funding gates → permission gate +
 *   atomic reservation (BEFORE signing) → agent builds + signs the V1 sponsored
 *   transaction → authorizePayment (preflight → facilitator verify → settle) →
 *   provider independent verification → 200 resource.
 *
 * The facilitator here is a RECORDING test double for the `ConsumerFacilitator`
 * interface: it records what it received, validates the signed-transaction
 * shape, and returns a deterministic hash derived from the signed transaction.
 * It is NOT a production mock settlement — no mock is wired into the pipeline
 * or the client. The chain verifier is a test double returning a finalized
 * transfer matching the agent sender / sponsor / recipient / amount.
 *
 * Also proves: policy-violating payments are refused with nothing signed and
 * without contacting the facilitator; a nonce failure fails closed; an expired
 * payment is refused by preflight; an ambiguous settle retains the reservation
 * and is never retried; a rejected verify releases the reservation; a redeemed
 * payment cannot be replayed.
 *
 * No network, no chain, no real keys. The nonce is injected (fixed). No
 * transaction is broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-payment-pipeline.test.mts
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
import { createProviderPaymentExecutor, parseProviderChallenge, AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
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
  opts: { policy?: 'manual' | 'bounded_auto'; perTx?: bigint | null; daily?: bigint | null } = {},
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: opts.perTx ?? null, dailyMicroCcd: opts.daily ?? null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: opts.policy ?? 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

/**
 * Recording facilitator double for the `ConsumerFacilitator` interface.
 * Validates the signed-transaction shape, records every call, and returns a
 * deterministic hash derived from the signed transaction (so the executor's
 * settle and the provider's settle agree, as a real idempotent facilitator
 * would). It performs no signing, no submission, and no chain contact.
 */
function makeRecordingFacilitator(opts: { verifyRejectFirst?: boolean; settleThrows?: boolean } = {}) {
  const calls: Array<{ kind: 'verify' | 'settle'; payload: unknown; attribution?: unknown }> = [];
  let verifyCalls = 0;
  const facilitator: ConsumerFacilitator = {
    async verify(payload, _requirements) {
      calls.push({ kind: 'verify', payload });
      verifyCalls++;
      const signed = (payload as { payload?: { signedTransaction?: Record<string, unknown> } }).payload?.signedTransaction;
      if (!signed || signed['version'] !== 1) {
        return { isValid: false, invalidReason: 'invalid_transaction_format' };
      }
      const sigs = signed['signatures'] as Record<string, unknown> | undefined;
      const senderSigs = sigs?.['sender'] as Record<string, unknown> | undefined;
      if (!senderSigs || Object.keys(senderSigs).length === 0) {
        return { isValid: false, invalidReason: 'missing_signature' };
      }
      if (opts.verifyRejectFirst && verifyCalls === 1) {
        return { isValid: false, invalidReason: 'sender_signature_invalid', invalidMessage: 'test rejection' };
      }
      const header = signed['header'] as Record<string, unknown> | undefined;
      return { isValid: true, payer: (header?.['sender'] as string | undefined) ?? '' };
    },
    async settle(payload, requirements, settleOpts) {
      calls.push({ kind: 'settle', payload, attribution: settleOpts?.attribution });
      if (opts.settleThrows) throw new Error('settlement transport failed');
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

const mkChain = () => ({
  async readTransfer(_h: string) {
    return { status: 'finalized' as const, sender: AGENT_ACCOUNT, sponsor: FEE_PAYER, recipient: PAY_TO, amount: AMOUNT, network: CAIP2, blockHash: 'bb'.repeat(32) };
  },
});

interface StackOpts {
  funded?: boolean;
  policy?: 'manual' | 'bounded_auto';
  perTx?: bigint | null;
  daily?: bigint | null;
  nonceThrows?: boolean;
  verifyRejectFirst?: boolean;
  settleThrows?: boolean;
  executorNowSec?: number;
  /** Override the readiness stub the builder gate sees (default: ready). */
  readiness?: PaymentReadiness;
}

async function buildStack(opts: StackOpts = {}) {
  const pairing = new PairingStore({ now: () => NOW_MS });
  await seedPairing(pairing, OWNER, 'agent-1');
  const permissions = new PermissionManager({ now: () => NOW_MS });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }), keyStore: new InMemoryWalletKeyStore(),
    permissions, pairingStore: pairing, now: () => NOW_MS,
  });
  const p = await provisionWallet(mgr);
  const wallet = (p as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
  const walletId = wallet.walletId;
  if (opts.funded !== false) mgr.recordFunding(walletId, 1_000_000n, AGENT_ACCOUNT);
  await grantPermission(permissions, { policy: opts.policy ?? 'bounded_auto', perTx: opts.perTx ?? null, daily: opts.daily ?? null });

  const getNextNonce = async (_sender: string): Promise<number> => {
    if (opts.nonceThrows) throw new Error('node unreachable');
    return 7;
  };
  // Readiness stub (Workstream B contract): the real manager does not yet
  // expose getPaymentReadiness, so the port is stubbed with the exact shape.
  // The default is ready; individual tests override it to exercise the gate.
  const ready: PaymentReadiness = opts.readiness ?? {
    ready: true, missing: [], accountAddress: AGENT_ACCOUNT,
    agentCredential: 'deployed', recoveryCredential: 'verified',
    signingBoundary: 'ok', funded: true,
  };
  const port = agentWalletsPort(mgr);
  port.getPaymentReadiness = () => ready;
  const factory = createAgentPaymentPayloadFactory({
    wallets: port, getNextNonce, now: () => NOW_MS,
  });
  let factoryCalls = 0;
  // The counting wrapper forwards the factory's readiness pre-check, so the
  // executors' pre-reservation gate is exercised exactly as in production.
  const countingFactory = Object.assign(
    async (req: never, agent: never) => {
      factoryCalls++;
      return factory(req as never, agent as never);
    },
    { getPaymentReadiness: factory.getPaymentReadiness },
  ) as never;

  const { facilitator, calls } = makeRecordingFacilitator({
    verifyRejectFirst: opts.verifyRejectFirst, settleThrows: opts.settleThrows,
  });
  const executorNow = opts.executorNowSec ?? NOW_SEC;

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
    permissions, facilitator, createPaymentPayload: countingFactory,
    nowSeconds: () => executorNow,
  });
  const walletExecutor = createWalletPaymentExecutor({
    permissions, facilitator, createPaymentPayload: countingFactory,
    feePayer: FEE_PAYER, maxTimeoutSeconds: 300, nowSeconds: () => executorNow,
  });
  const skills = new WalletSkills({ wallets: mgr, permissions, payments: walletExecutor });
  let reqSeq = 0;
  const client = new AgentWalletX402Client({
    skills, executor: providerExecutor, requestIdFactory: () => `req-${++reqSeq}`,
  });

  return {
    pairing, permissions, mgr, walletId, wallet, skills, client, provider, facilitator, calls,
    factoryCalls: () => factoryCalls, requirements,
  };
}

const ctx = () => ({ agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2 });
const bodyOf = (o: unknown) => (o as { body: Record<string, unknown> }).body;
const signedCount = (mgr: AgenticWalletManager, walletId: string) =>
  mgr.events(walletId).filter((e) => e.event === 'wallet_signed').length;

function lastSignedTx(s: { calls: Array<{ kind: string; payload: unknown }> }) {
  const verify = [...s.calls].reverse().find((c) => c.kind === 'verify');
  const payload = (verify?.payload ?? s.calls[0]?.payload) as { payload?: { signedTransaction?: Record<string, unknown> } };
  return payload?.payload?.signedTransaction as Record<string, unknown> | undefined;
}

// ── 1. valid flows ──────────────────────────────────────────────────────────

test('01. valid bounded-auto flow returns the protected resource', async () => {
  const s = await buildStack();
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 200, '200');
  eq((bodyOf(outcome).resource as { body: string }).body, 'PROTECTED-CONTENT', 'resource returned');
  const txHash = (outcome as { transaction: string }).transaction;
  ok(/^[0-9a-f]{64}$/.test(txHash), 'tx hash is 64 hex chars');
  // The facilitator received a real agent-signed transaction.
  const tx = lastSignedTx(s)!;
  const header = tx['header'] as Record<string, unknown>;
  eq(header['sender'], AGENT_ACCOUNT, 'facilitator saw the agent account as sender');
  eq(header['nonce'], 7, 'facilitator saw the node nonce');
  eq(header['executionEnergyAmount'], 300, 'facilitator saw C_t');
  const sponsor = header['sponsor'] as Record<string, unknown>;
  eq(sponsor['account'], FEE_PAYER, 'facilitator saw the sponsor');
  const sigs = tx['signatures'] as Record<string, unknown>;
  eq(Object.keys(sigs['sponsor'] as Record<string, unknown>).length, 0, 'sponsor slot empty at the facilitator');
  ok(Object.keys(sigs['sender'] as Record<string, unknown>).length > 0, 'sender signature present');
  // The signature verifies against the agent wallet's public key.
  const signable = Transaction.signableFromJSON(tx as never);
  const info = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: s.wallet.signingPublicKeyHex });
  const valid = await Transaction.verifySignature(
    signable, sigs['sender'],
    { accountThreshold: info.accountThreshold, accountCredentials: info.accountCredentials, accountAddress: info.accountAddress },
  );
  eq(valid, true, 'facilitator-received signature verifies');
  eq(signedCount(s.mgr, s.walletId), 1, 'signed exactly once');
  // The settle request carried agent attribution (Workstream D contract).
  const settleCall = s.calls.find((c) => c.kind === 'settle')!;
  const attribution = settleCall.attribution as Record<string, unknown> | undefined;
  eq(attribution?.['agentId'], 'agent-1', 'settle attribution agentId');
  eq(attribution?.['walletId'], s.walletId, 'settle attribution walletId');
});

test('02. wallet executor receipt carries agent + wallet attribution', async () => {
  const s = await buildStack();
  const pay = await s.skills.invoke(ctx(), 'wallet_request_payment', {
    recipient: PAY_TO, amountMicroCcd: AMOUNT, context: 'c1',
  });
  eq(pay.ok, true, 'executed');
  const receipt = (pay as { data: { receipt: Record<string, unknown> } }).data.receipt;
  const audit = receipt['audit'] as Record<string, unknown>;
  eq(audit['agentId'], 'agent-1', 'audit agentId');
  eq(audit['walletId'], s.walletId, 'audit walletId');
  eq(audit['sender'], AGENT_ACCOUNT, 'audit sender');
  eq(receipt['amount'], AMOUNT, 'receipt amount');
  eq(receipt['payTo'], PAY_TO, 'receipt payTo');
  ok(typeof receipt['transaction'] === 'string' && /^[0-9a-f]{64}$/.test(receipt['transaction'] as string), 'receipt tx hash');
});

// ── 2. policy before signing ────────────────────────────────────────────────

test('03. per-transaction limit refusal: nothing signed, facilitator never called', async () => {
  const s = await buildStack({ perTx: 100n });
  const before = s.calls.length;
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'per_tx_limit_exceeded', 'code');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(s.calls.length, before, 'facilitator never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('04. manual policy without a token: nothing signed, facilitator never called', async () => {
  const s = await buildStack({ policy: 'manual' });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'approval_required', 'code');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('05. daily limit refusal: nothing signed', async () => {
  const s = await buildStack({ daily: 100n });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'daily_limit_exceeded', 'code');
  eq(s.factoryCalls(), 0, 'agent builder never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

// ── 3. nonce + expiry ───────────────────────────────────────────────────────

test('06. nonce failure fails closed: no signature, facilitator never called', async () => {
  const s = await buildStack({ nonceThrows: true });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  ok(String(bodyOf(outcome).error ?? '').startsWith('nonce_unavailable'), `code is nonce_unavailable, got ${String(bodyOf(outcome).error)}`);
  eq(s.calls.length, 0, 'facilitator never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('07. stale payment (past expiry) is refused by preflight', async () => {
  // The builder signs with its own clock (expiry NOW_SEC+300); the executor
  // runs 400s later, so preflight sees an expired transaction.
  const s = await buildStack({ executorNowSec: NOW_SEC + 400 });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  ok(/expired/i.test(String(bodyOf(outcome).reason ?? bodyOf(outcome).error ?? '')), 'expired reason');
  eq(s.calls.length, 0, 'facilitator never called (preflight runs first)');
});

test('08. wrong asset in the challenge is rejected as malformed', async () => {
  const s = await buildStack();
  const badReq = { ...s.requirements, asset: 'USDC' };
  const badProvider = createX402Provider(
    { requirements: badReq as never, resourceUrl: RESOURCE_URL, resource: { body: 'X' }, now: () => NOW_MS },
    { facilitator: s.facilitator, chain: mkChain() },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const outcome = await s.client.requestAccess(badProvider, ctx());
  eq(outcome.status, 400, '400');
  eq(bodyOf(outcome).error, 'malformed_requirement', 'code');
  eq(s.factoryCalls(), 0, 'agent builder never called');
});

// ── 4. ambiguous + rejected settlement ──────────────────────────────────────

test('09. ambiguous settle (throws) is never retried and the reservation is retained', async () => {
  const s = await buildStack({ settleThrows: true, daily: 500n });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  ok(/settle threw/i.test(String(bodyOf(outcome).reason ?? '')), `ambiguous reason, got ${String(bodyOf(outcome).reason)}`);
  eq(s.factoryCalls(), 1, 'built exactly once — no retry');
  eq(signedCount(s.mgr, s.walletId), 1, 'signed exactly once');
  // The retained reservation still counts against the daily limit, so a second
  // attempt for the same amount is refused before the builder is called.
  const second = await s.client.requestAccess(s.provider, ctx());
  eq(second.status, 402, 'second 402');
  eq(bodyOf(second).error, 'daily_limit_exceeded', 'retained reservation blocks the retry');
  eq(s.factoryCalls(), 1, 'second attempt never reached the builder');
});

test('10. rejected verify releases the reservation (a later payment succeeds)', async () => {
  const s = await buildStack({ verifyRejectFirst: true, daily: 500n });
  const first = await s.client.requestAccess(s.provider, ctx());
  eq(first.status, 402, 'first refused');
  // The first verify rejection releases the reservation, so the same payment
  // succeeds once the facilitator accepts it.
  const second = await s.client.requestAccess(s.provider, ctx());
  eq(second.status, 200, 'second succeeds after release');
  eq((bodyOf(second).resource as { body: string }).body, 'PROTECTED-CONTENT', 'resource');
});

// ── 5. replay / no double payment ───────────────────────────────────────────

test('11. a redeemed X-PAYMENT cannot be replayed', async () => {
  const s = await buildStack();
  const first = await s.client.requestAccess(s.provider, ctx());
  eq(first.status, 200, 'first 200');
  const verifyCall = s.calls.find((c) => c.kind === 'verify')!;
  const envelope = verifyCall.payload as Record<string, unknown>;
  const replay = await s.provider.handlePayment(JSON.stringify(envelope));
  eq(replay.status, 409, 'replay refused');
  eq((replay as { reason: string }).reason, 'replay', 'reason');
});

test('12. an identical signed payload cannot unlock the resource twice', async () => {
  // Fixed test nonce → the second request builds the identical signed
  // transaction (same digest, same signature, same hash). The provider's
  // replay store refuses it by transaction hash.
  const s = await buildStack();
  const first = await s.client.requestAccess(s.provider, ctx());
  eq(first.status, 200, 'first 200');
  const second = await s.client.requestAccess(s.provider, ctx());
  eq(second.status, 409, 'second refused as replay');
  eq((second as { reason: string }).reason, 'replay', 'reason');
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
console.log(`\nagent-payment-pipeline: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
