/**
 * External-agent x402 payment wiring (src/a2a/externalPayment.ts).
 *
 * Proves the client side of the agent-to-agent paid flow to an agent
 * registered by ANOTHER operator, and the honest stop at the
 * settlement boundary:
 *
 *   - discovery is dynamic: token 1804 and token 1805 resolve their
 *     own endpoint + owner from the registry record + the registered
 *     card — nothing about ShopBot is hardcoded in the runner;
 *   - an external demand is received and validated (HTTP 402 v1
 *     challenge AND the a2a-x402 task INPUT_REQUIRED variant), with
 *     payTo checked against the REGISTRY owner — the fixture 402's
 *     payTo (the local #1004 owner) is refused for #1804, whose
 *     owner is a different account;
 *   - a mock facilitator stops the flow BEFORE any signing:
 *     `settlement_unavailable: facilitator_mock`, the executor is
 *     never called, zero nonce fetches, zero facilitator verify/settle
 *     calls, no receipt, no sender — the same stop for an
 *     unestablished facilitator mode;
 *   - real mode (test facilitator + in-test keys) settles end to end:
 *     the payment request is built with the calling Agent Wallet as
 *     sender (never the owner wallet), the envelope signature verifies
 *     against the wallet's recorded public key through the real
 *     `SdkSenderVerifier`, and the receipts returned are the external
 *     agent's own records carrying the test facilitator's real tx hash;
 *   - the route POST /api/a2a/external/pay exposes the same flow
 *     (mock stop end to end, bad body 400, missing dep 503).
 *
 * The live #1804 ShopBot card is the fixture
 * (test/fixtures/shopbot-1804-card.json). Token 1805 is a synthetic
 * second agent whose card is the live 1804 card with its own endpoint
 * and name — it proves dynamic resolution, not a second live agent;
 * live dynamic discovery of 1803 + 1804 is covered by the live
 * /api/discovery/agents listing and test/external-discovery-api.test.mts.
 * No chain, no broadcast, no real keys: all signers are in-test
 * Ed25519 keypairs in the in-memory key store, the nonce is injected
 * (fixed 7), and real time is used so the signed transaction's expiry
 * passes preflight.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-external-paid-task.test.mts
 */

import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo, SdkSenderVerifier } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  createAgentPaymentPayloadFactory,
  agentWalletsPort,
} from '../src/x402/agentSenderSigning.js';
import { senderOfEnvelope, a2aPaymentDigest, createAgentTrustPaymentExecutor, type A2APaymentExecutor } from '../src/a2a/payment.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import {
  createExternalPaidTaskRunner,
  normalizeExternalChallenge,
  validateExternalRequirement,
  probeFacilitatorHealth,
  type ExternalPaidTaskDeps,
  type FacilitatorModeInfo,
} from '../src/a2a/externalPayment.js';
import {
  buildPaymentRequiredMetadata,
  parsePaymentSubmitted,
  parsePaymentRejected,
  type X402PaymentReceipt,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import type { PostJsonResult } from '../src/verify/crossAgent.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { authorizeSigningSync } from '../src/pairing/signingBoundary.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const OWNER_1804 = '3zLzwFcYBkRE4LhWabzBtrBwo9nN8BY7eJqhHoUii5LgGVFLVG';
const CARD_URL_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/.well-known/agent-card.json';
const A2A_ENDPOINT_1804 = 'https://vouch.mdloglabs.org/agents/shopbot-defended/a2a';
const CARD_URL_1805 = 'https://example.invalid/agents/shopbot-second/.well-known/agent-card.json';
const A2A_ENDPOINT_1805 = 'https://example.invalid/agents/shopbot-second/a2a';
const URI_1004 = 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json';
const TEST_BLOCK = 51107042;

/** Synthetic but validly-encoded Concordium addresses (fixture-only). */
function syntheticAddress(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  const bytes = new Uint8Array(digest).buffer as ArrayBuffer;
  const address = AccountAddress.fromBuffer(bytes);
  const base58 = address.toString();
  if (base58.length !== 50) throw new Error(`synthetic address for ${seed} is not 50 chars`);
  return base58;
}
const AGENT_A_ACCOUNT = syntheticAddress('agenttrust-test-agent-a');
const OWNER_1805 = syntheticAddress('agenttrust-test-shopbot-1805-owner');

const cardText = readFileSync(join(root, 'test', 'fixtures', 'shopbot-1804-card.json'), 'utf8');
const card1805Text = (() => {
  const copy = JSON.parse(cardText) as Record<string, any>;
  copy.name = 'ShopBot (second) — synthetic dynamic-resolution target';
  copy.services = [{ name: 'A2A', endpoint: A2A_ENDPOINT_1805, version: '0.3.0' }];
  return JSON.stringify(copy);
})();

/** The live-fixture 402 shape: v1 challenge, payTo is the LOCAL #1004 owner (not #1804's owner). */
const FIXTURE_CHALLENGE_402 = {
  x402Version: '1',
  accepts: [{
    scheme: 'exact',
    network: CAIP2,
    maxAmountRequired: '1',
    asset: 'CCD',
    payTo: OWNER,
    description: 'Pay 1 microCCD to call shop',
  }],
};

function jsonResult(status: number, body: unknown): PostJsonResult {
  return { ok: true, status, body, rawText: JSON.stringify(body), error: null, failure: 'none' as const };
}

const mockMode: FacilitatorModeInfo = {
  mode: 'mock',
  canSign: false,
  settleAuthConfigured: false,
  reason: 'facilitator http://127.0.0.1:8788 reports mode=mock, canSign=false, settleAuthConfigured=false',
};
const realMode: FacilitatorModeInfo = {
  mode: 'real',
  canSign: true,
  settleAuthConfigured: true,
  reason: 'facilitator reports mode=real, canSign=true, settleAuthConfigured=true',
};
const unknownMode: FacilitatorModeInfo = {
  mode: 'unknown',
  canSign: false,
  settleAuthConfigured: false,
  reason: 'facilitator /healthz unreachable',
};

// ── test facilitator double (tests only) ────────────────────────────────────

/** Same double as test/a2a-autonomous-x402.test.mts: verify runs the real preflight, settle is idempotent on the payment digest. */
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
    const txHash = createHash('sha256').update(digest).digest('hex');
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

// ── world: one payment-ready caller agent (agent-a) ─────────────────────────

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

interface World {
  dir: string;
  mgr: AgenticWalletManager;
  permissions: PermissionManager;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  nonceCalls: { count: number };
  walletAId: string;
  close: () => void;
}

async function buildWorld(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-external-paid-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  const seedPairing = async (agentId: string) => {
    const c = pairing.issueChallenge(agentId, CAIP2);
    const { signer, accountInfo } = makeTestKey(OWNER);
    const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, signer as never);
    const paired = await pairing.verifyAndPair({
      agentId, walletAddress: OWNER, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
      network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
    ok(paired.ok, `seed pairing for ${agentId}`);
  };
  await seedPairing('agent-a');
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    sponsorReadiness: () => 'ready',
    now,
  });
  const { signer, accountInfo } = makeTestKey(OWNER);
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: 'agent-a', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const provisioned = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: 'agent-a', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  const walletAId = (provisioned as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(walletAId, 1_000_000n, AGENT_A_ACCOUNT);
  mgr.recordDeploymentStatus(walletAId, 'step1_deployed');
  mgr.recordRecoveryStatus(walletAId, 'verified');
  const grantChallenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-a', network: CAIP2, action: 'grant' });
  const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
  const granted = await permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-a', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: 'bounded_auto',
    challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
  });
  ok(granted.ok, 'bounded_auto permission granted for agent-a');
  ok(mgr.getPaymentReadiness(walletAId).ready, 'agent A wallet is payment-ready (real gate)');

  const nonceCalls = { count: 0 };
  const getNextNonce = async (_sender: string): Promise<number> => {
    nonceCalls.count++;
    return 7;
  };
  const factory = createAgentPaymentPayloadFactory({ wallets: agentWalletsPort(mgr), getNextNonce, now });
  const facilitator = new TestFacilitator();
  const executor = createAgentTrustPaymentExecutor({ permissions, facilitator, createPaymentPayload: factory });
  return {
    dir, mgr, permissions, factory, executor, facilitator, nonceCalls, walletAId,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// ── registry / card fixtures for the runner ─────────────────────────────────

const records: Record<string, Record<string, unknown>> = {
  '1804': { ownerAccount: OWNER_1804, agentWallet: OWNER_1804, status: 'Active', metadataHashHex: 'cde6c243887598d08d79eebd1c37de28d657f8aa2c3fcf55c7be40afe1a4d251', agentUri: CARD_URL_1804 },
  '1805': { ownerAccount: OWNER_1805, agentWallet: OWNER_1805, status: 'Active', metadataHashHex: null, agentUri: CARD_URL_1805 },
  '1004': { ownerAccount: OWNER, agentWallet: OWNER, status: 'Active', metadataHashHex: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564', agentUri: URI_1004 },
  // The test world's caller agent: its wallet is provisioned for 'agent-a',
  // so the real-mode test runs the runner as 'agent-a' (production runs it
  // as the configured default agent '1004', whose wallet is provisioned
  // for '1004' — the same keying, one agent id, one wallet).
  'agent-a': { ownerAccount: OWNER, agentWallet: OWNER, status: 'Active', metadataHashHex: null, agentUri: URI_1004 },
};

function runnerDeps(over: Partial<ExternalPaidTaskDeps> & { calls?: Array<{ endpoint: string; payloadText: string }> } = {}): { deps: ExternalPaidTaskDeps; calls: Array<{ endpoint: string; payloadText: string }> } {
  const calls: Array<{ endpoint: string; payloadText: string }> = over.calls ?? [];
  const deps: ExternalPaidTaskDeps = {
    network: CAIP2,
    callerAgentId: '1004',
    resolveAgentOwner: async (agentId: string) => {
      const rec = records[agentId];
      if (!rec) return { ok: false, reason: 'record not found' };
      return { ok: true, ...rec } as never;
    },
    fetchRegisteredCard: async (agentUri: string) => {
      if (agentUri === CARD_URL_1804) return { ok: true, rawText: cardText };
      if (agentUri === CARD_URL_1805) return { ok: true, rawText: card1805Text };
      return { ok: false, reason: 'card fetch failed' };
    },
    postExternalMessage: async (endpoint: string, payloadText: string) => {
      calls.push({ endpoint, payloadText });
      return jsonResult(200, { jsonrpc: '2.0', id: 'x', result: { kind: 'message', role: 'agent', messageId: 'm-1', parts: [{ kind: 'text', text: 'Hello!' }] } });
    },
    payment: {
      pay: async () => { throw new Error('executor must not be called in this test'); },
    },
    probeFacilitatorMode: async () => mockMode,
    resolveFeePayer: async () => ({ ok: true, feePayer: FEE_PAYER }),
    ceilingMicroCcd: 1n,
    ...over,
  } as ExternalPaidTaskDeps;
  // `calls` is a local, not a dep field.
  return { deps, calls };
}

/** A scripted external agent that demands 1 microCCD via HTTP 402, then completes with receipts on a submitted payload. */
function challenge402Agent(opts: {
  facilitator: TestFacilitator;
  payTo: string;
  amount?: string;
  calls: Array<{ endpoint: string; payloadText: string }>;
}): (endpoint: string, payloadText: string) => Promise<PostJsonResult> {
  const amount = opts.amount ?? '1';
  return async (endpoint: string, payloadText: string) => {
    opts.calls.push({ endpoint, payloadText });
    const parsed = JSON.parse(payloadText) as Record<string, any>;
    const metadata = parsed?.params?.message?.metadata as Record<string, unknown> | undefined;
    if (metadata?.['x402.payment.status'] === 'payment-submitted') {
      const submitted = parsePaymentSubmitted(metadata);
      ok(submitted !== null, 'resubmission carries a payment-submitted payload');
      const payload = submitted!.payload as PaymentPayload;
      // The external agent verifies the payload before completing.
      const verify = await opts.facilitator.verify(payload, {
        scheme: 'exact', network: CAIP2, amount, asset: 'CCD', payTo: opts.payTo,
        maxTimeoutSeconds: 300, extra: { feePayer: FEE_PAYER },
      } as unknown as PaymentRequirements);
      ok(verify.isValid, 'external agent verifies the submitted payload');
      eq(senderOfEnvelope(payload), AGENT_A_ACCOUNT, 'external agent sees the Agent Wallet as sender');
      const digest = a2aPaymentDigest(payload);
      const rec = opts.facilitator.records.get(digest);
      ok(rec, 'facilitator record exists for the submitted payment');
      const receipt: X402PaymentReceipt = {
        paymentDigest: digest,
        transaction: rec!.txHash,
        block: TEST_BLOCK,
        amount,
        asset: 'CCD',
        payTo: opts.payTo,
        network: CAIP2,
        settledAt: new Date().toISOString(),
        facilitatorRecordRef: digest,
      };
      const task = {
        kind: 'task', id: 'task-shop-1',
        status: {
          state: 'TASK_STATE_COMPLETED',
          message: {
            role: 'agent',
            parts: [{ kind: 'text', text: 'Quote: 1 microCCD. Milk is on the list.' }],
            metadata: { 'x402.payment.receipts': [receipt] },
          },
        },
        artifacts: [{ parts: [{ kind: 'text', text: 'Quote: 1 microCCD. Milk is on the list.' }] }],
      };
      return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task } });
    }
    if (metadata?.['x402.payment.status'] === 'payment-rejected') {
      const rejected = parsePaymentRejected(metadata);
      ok(rejected !== null, 'rejection carries a reason');
      const task = {
        kind: 'task', id: 'task-shop-1',
        status: { state: 'TASK_STATE_FAILED', message: { role: 'agent', parts: [{ kind: 'text', text: `Payment rejected: ${rejected!.reason}` }] } },
      };
      return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task } });
    }
    return jsonResult(402, {
      x402Version: '1',
      accepts: [{
        scheme: 'exact', network: CAIP2, maxAmountRequired: amount, asset: 'CCD',
        payTo: opts.payTo, description: 'Pay 1 microCCD to call shop',
      }],
    });
  };
}

// ── tests: challenge normalization + requirement validation ─────────────────

test('01. normalizeExternalChallenge accepts the live-fixture v1 402 (maxAmountRequired → amount)', () => {
  const r = normalizeExternalChallenge(FIXTURE_CHALLENGE_402);
  ok(r.ok, `v1 challenge normalizes (${r.ok ? '' : (r as { reason: string }).reason})`);
  if (!r.ok) return;
  eq(r.requirements.scheme, 'exact', 'scheme exact');
  eq(r.requirements.network, CAIP2, 'network testnet');
  eq(r.requirements.asset, 'CCD', 'asset CCD');
  eq(r.requirements.amount, '1', 'maxAmountRequired becomes the v2 amount');
  eq(r.requirements.payTo, OWNER, 'payTo carried');
});

test('02. normalizeExternalChallenge rejects a non-CCD asset, a bad payTo, a zero amount, and no accepts', () => {
  const badAsset = normalizeExternalChallenge({ x402Version: '1', accepts: [{ scheme: 'exact', network: CAIP2, maxAmountRequired: '1', asset: 'VCHF', payTo: OWNER }] });
  eq(badAsset.ok, false, 'VCHF asset rejected');
  const badPayTo = normalizeExternalChallenge({ x402Version: '1', accepts: [{ scheme: 'exact', network: CAIP2, maxAmountRequired: '1', asset: 'CCD', payTo: 'not-an-account' }] });
  eq(badPayTo.ok, false, 'bad payTo rejected');
  const zero = normalizeExternalChallenge({ x402Version: '1', accepts: [{ scheme: 'exact', network: CAIP2, maxAmountRequired: '0', asset: 'CCD', payTo: OWNER }] });
  eq(zero.ok, false, 'zero amount rejected');
  const noAccepts = normalizeExternalChallenge({ x402Version: '1', accepts: [] });
  eq(noAccepts.ok, false, 'empty accepts rejected');
  const v2 = normalizeExternalChallenge({ x402Version: 2, accepts: [{ scheme: 'exact', network: CAIP2, amount: '1', asset: 'CCD', payTo: OWNER, maxTimeoutSeconds: 300, extra: {} }] });
  ok(v2.ok, 'v2 challenge normalizes too');
});

test('03. validateExternalRequirement refuses a payTo that is not the registry owner', () => {
  const normalized = normalizeExternalChallenge(FIXTURE_CHALLENGE_402);
  ok(normalized.ok, 'fixture challenge normalizes');
  if (!normalized.ok) return;
  // The fixture 402 pays the LOCAL #1004 owner; #1804's registry owner is a different account.
  const check = validateExternalRequirement(normalized.requirements, { payTo: OWNER_1804, network: CAIP2, asset: 'CCD', ceilingMicroCcd: 1n });
  eq(check.ok, false, 'fixture payTo is refused for #1804');
  if (check.ok) return;
  ok(check.reason.includes(OWNER_1804), `refusal names the registry owner (got: ${check.reason})`);
  const good = validateExternalRequirement(
    { ...normalized.requirements, payTo: OWNER_1804 },
    { payTo: OWNER_1804, network: CAIP2, asset: 'CCD', ceilingMicroCcd: 1n },
  );
  ok(good.ok, 'the same demand to the registry owner validates');
});

test('04. validateExternalRequirement enforces the ceiling and an expected amount', () => {
  const req = {
    scheme: 'exact', network: CAIP2, amount: '2', asset: 'CCD', payTo: OWNER_1804,
    maxTimeoutSeconds: 300, extra: {},
  } as unknown as PaymentRequirements;
  const over = validateExternalRequirement(req, { payTo: OWNER_1804, network: CAIP2, asset: 'CCD', ceilingMicroCcd: 1n });
  eq(over.ok, false, '2 microCCD is refused under the 1 microCCD ceiling');
  ok((over as { reason: string }).reason.includes('ceiling'), 'refusal names the ceiling');
  const wrongAmount = validateExternalRequirement(
    { ...req, amount: '1' },
    { payTo: OWNER_1804, network: CAIP2, asset: 'CCD', ceilingMicroCcd: 1n, expectedAmountMicroCcd: '2' },
  );
  eq(wrongAmount.ok, false, '1 microCCD is refused when the caller expected 2');
});

// ── tests: facilitator mode probe ───────────────────────────────────────────

test('05. probeFacilitatorHealth reads mode/canSign/settleAuthConfigured; unknown on bad answers', async () => {
  const mock = await probeFacilitatorHealth('http://127.0.0.1:8788', (async () => ({
    json: async () => ({ ok: true, mode: 'mock', network: CAIP2, canSign: false, ownerReachable: true, settleAuthConfigured: false }),
  })) as unknown as typeof fetch);
  eq(mock.mode, 'mock', 'mock mode read');
  eq(mock.canSign, false, 'canSign false');
  eq(mock.settleAuthConfigured, false, 'settleAuthConfigured false');
  const real = await probeFacilitatorHealth('http://127.0.0.1:8787', (async () => ({
    json: async () => ({ ok: true, mode: 'real', network: CAIP2, canSign: true, settleAuthConfigured: true }),
  })) as unknown as typeof fetch);
  eq(real.mode, 'real', 'real mode read');
  eq(real.canSign, true, 'canSign true');
  const down = await probeFacilitatorHealth('http://127.0.0.1:8788', (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch);
  eq(down.mode, 'unknown', 'unreachable facilitator is unknown');
  const noMode = await probeFacilitatorHealth('http://127.0.0.1:8788', (async () => ({
    json: async () => ({ ok: true }),
  })) as unknown as typeof fetch);
  eq(noMode.mode, 'unknown', 'a healthz without a mode is unknown');
});

// ── tests: runner — free path + dynamic resolution ──────────────────────────

test('06. runner: a free greeting returns the upstream answer verbatim; nothing is probed or paid', async () => {
  const calls: Array<{ endpoint: string; payloadText: string }> = [];
  let probeCalls = 0;
  const { deps } = runnerDeps({
    calls,
    probeFacilitatorMode: async () => { probeCalls++; return mockMode; },
  });
  const runner = createExternalPaidTaskRunner(deps);
  const out = await runner.run({ tokenId: 1804, text: 'hello', skillId: 'shop' });
  ok(out.ok, 'free call succeeds');
  if (!out.ok) return;
  eq(out.paid, false, 'not paid');
  eq(out.paymentRequired, false, 'no payment required');
  eq(out.paymentStatus, 'free', 'free status');
  eq(out.endpoint, A2A_ENDPOINT_1804, 'endpoint from the registered card');
  eq(out.externalOwner, OWNER_1804, 'owner from the registry record');
  eq(probeCalls, 0, 'the facilitator is never probed for a free task');
  eq(calls.length, 1, 'one upstream call');
  eq(JSON.parse(calls[0]!.payloadText).method, 'message/send', 'one message/send');
});

test('07. runner: resolution is dynamic — 1804 and 1805 resolve their own endpoint + owner', async () => {
  const calls: Array<{ endpoint: string; payloadText: string }> = [];
  const { deps } = runnerDeps({ calls });
  const runner = createExternalPaidTaskRunner(deps);
  const first = await runner.run({ tokenId: 1804, text: 'hello' });
  ok(first.ok && first.paymentStatus === 'free', '1804 free');
  if (!first.ok) return;
  eq(first.endpoint, A2A_ENDPOINT_1804, '1804 endpoint from its card');
  eq(first.externalOwner, OWNER_1804, '1804 owner from its record');
  const second = await runner.run({ tokenId: 1805, text: 'hello' });
  ok(second.ok && second.paymentStatus === 'free', '1805 free');
  if (!second.ok) return;
  eq(second.endpoint, A2A_ENDPOINT_1805, '1805 endpoint from its own card — not 1804’s');
  eq(second.externalOwner, OWNER_1805, '1805 owner from its own record');
  eq(calls.length, 2, 'two upstream calls, one per agent');
  eq(calls[1]!.endpoint, A2A_ENDPOINT_1805, 'second call went to the second agent’s endpoint');
  const unknown = await runner.run({ tokenId: 9999, text: 'hello' });
  eq(unknown.ok, false, 'unknown token fails closed');
});

// ── tests: runner — the honest stop at the mock boundary ────────────────────

test('08. runner: HTTP 402 + mock facilitator stops BEFORE signing — settlement_unavailable, zero signing, zero settle', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    let executorCalls = 0;
    const { deps } = runnerDeps({
      calls,
      payment: {
        pay: async () => { executorCalls++; throw new Error('executor must not be called at the mock boundary'); },
      },
      probeFacilitatorMode: async () => mockMode,
      postExternalMessage: challenge402Agent({ facilitator: w.facilitator, payTo: OWNER_1804, calls }),
    });
    const runner = createExternalPaidTaskRunner(deps);
    const out = await runner.run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'mock stop is a flow outcome, not a transport failure');
    if (!out.ok) return;
    eq(out.paid, false, 'not paid');
    eq(out.paymentRequired, true, 'payment was required');
    eq(out.paymentStatus, 'settlement_unavailable', 'honest stop status');
    ok((out.reason ?? '').startsWith('settlement_unavailable: facilitator_mock'), `reason names the mock (got: ${out.reason})`);
    ok((out.reason ?? '').includes('canSign=false'), 'reason carries the facilitator report');
    eq(out.sender, null, 'no sender — nothing was built');
    eq(out.walletId, null, 'no wallet — nothing was built');
    eq(out.paymentDigest, null, 'no payment digest — nothing was signed');
    eq(out.receipts.length, 0, 'no receipt — nothing settled');
    eq(out.requirement?.payTo, OWNER_1804, 'the validated requirement is returned');
    eq(out.requirement?.amount, '1', 'the validated amount is returned');
    eq(out.facilitatorMode?.mode, 'mock', 'facilitator mode reported');
    eq(executorCalls, 0, 'the payment executor was never called');
    eq(w.nonceCalls.count, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.verifyCalls, 0, 'facilitator verify never called');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
    eq(calls.length, 1, 'only the first message/send went out — no resubmission, no rejection (HTTP 402 has no task)');
    eq(out.rejectionSent, false, 'no rejection message for the HTTP 402 variant (no task to reject on)');
  } finally {
    w.close();
  }
});

test('09. runner: an unestablished facilitator mode stops the same way', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    let executorCalls = 0;
    const { deps } = runnerDeps({
      calls,
      payment: {
        pay: async () => { executorCalls++; throw new Error('executor must not be called'); },
      },
      probeFacilitatorMode: async () => unknownMode,
      postExternalMessage: challenge402Agent({ facilitator: w.facilitator, payTo: OWNER_1804, calls }),
    });
    const out = await createExternalPaidTaskRunner(deps).run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'unknown-mode stop is a flow outcome');
    if (!out.ok) return;
    eq(out.paymentStatus, 'settlement_unavailable', 'honest stop status');
    ok((out.reason ?? '').includes('facilitator_mode_unknown'), `reason names the unknown mode (got: ${out.reason})`);
    eq(executorCalls, 0, 'executor never called');
    eq(w.nonceCalls.count, 0, 'nothing signed');
    eq(w.facilitator.settleCalls, 0, 'nothing settled');
  } finally {
    w.close();
  }
});

test('10. runner: task INPUT_REQUIRED + mock facilitator stops AND tells the external agent why', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    const requirement: PaymentRequirements = {
      scheme: 'exact', network: CAIP2, amount: '1', asset: 'CCD', payTo: OWNER_1804,
      maxTimeoutSeconds: 300, extra: {},
    } as unknown as PaymentRequirements;
    const taskAgent = async (endpoint: string, payloadText: string): Promise<PostJsonResult> => {
      calls.push({ endpoint, payloadText });
      const parsed = JSON.parse(payloadText) as Record<string, any>;
      const metadata = parsed?.params?.message?.metadata as Record<string, unknown> | undefined;
      if (metadata?.['x402.payment.status'] === 'payment-rejected') {
        return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task: { kind: 'task', id: 'task-shop-1', status: { state: 'TASK_STATE_FAILED', message: { role: 'agent', parts: [{ kind: 'text', text: 'rejected' }] } } } } });
      }
      const task = {
        kind: 'task', id: 'task-shop-1',
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: { role: 'agent', parts: [{ kind: 'text', text: 'Payment required.' }], metadata: buildPaymentRequiredMetadata(requirement) },
        },
      };
      return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task } });
    };
    const { deps } = runnerDeps({
      calls,
      payment: { pay: async () => { throw new Error('executor must not be called'); } },
      probeFacilitatorMode: async () => mockMode,
      postExternalMessage: taskAgent,
    });
    const out = await createExternalPaidTaskRunner(deps).run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'task-variant mock stop is a flow outcome');
    if (!out.ok) return;
    eq(out.paymentStatus, 'settlement_unavailable', 'honest stop status');
    ok((out.reason ?? '').startsWith('settlement_unavailable: facilitator_mock'), 'reason names the mock');
    eq(out.rejectionSent, true, 'the external agent was told with a payment-rejected message');
    eq(calls.length, 2, 'two upstream calls: the task, then the rejection');
    const rejection = parsePaymentRejected(JSON.parse(calls[1]!.payloadText).params.message.metadata);
    ok(rejection !== null, 'second call carries payment-rejected metadata');
    ok(rejection!.reason.startsWith('settlement_unavailable: facilitator_mock'), 'rejection reason is the mock stop');
    eq(w.nonceCalls.count, 0, 'nothing signed');
    eq(w.facilitator.settleCalls, 0, 'nothing settled');
  } finally {
    w.close();
  }
});

test('11. runner: a demand to the wrong payTo is refused before the facilitator is probed', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    let probeCalls = 0;
    let executorCalls = 0;
    const { deps } = runnerDeps({
      calls,
      payment: { pay: async () => { executorCalls++; throw new Error('executor must not be called'); } },
      probeFacilitatorMode: async () => { probeCalls++; return realMode; },
      // The fixture-shaped demand pays the local #1004 owner — not #1804's registry owner.
      postExternalMessage: challenge402Agent({ facilitator: w.facilitator, payTo: OWNER, calls }),
    });
    const out = await createExternalPaidTaskRunner(deps).run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'wrong-payTo refusal is a flow outcome');
    if (!out.ok) return;
    eq(out.paymentStatus, 'payment_rejected', 'refused status');
    ok((out.reason ?? '').includes('payTo mismatch'), `reason names the payTo mismatch (got: ${out.reason})`);
    eq(probeCalls, 0, 'the facilitator is never probed for a refused demand');
    eq(executorCalls, 0, 'the executor is never called for a refused demand');
    eq(w.nonceCalls.count, 0, 'nothing signed');
  } finally {
    w.close();
  }
});

// ── tests: runner — real mode settles end to end ────────────────────────────

test('12. runner: real mode settles end to end — sender is the Agent Wallet, signature verifies, receipts are real', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    // Spy on the executor to capture the signed envelope for signature verification.
    let captured: PaymentPayload | null = null;
    const spyingExecutor: A2APaymentExecutor = {
      pay: async (args) => {
        const result = await w.executor.pay(args);
        if (result.ok) captured = result.payload;
        return result;
      },
    };
    const { deps } = runnerDeps({
      calls,
      callerAgentId: 'agent-a',
      payment: spyingExecutor,
      probeFacilitatorMode: async () => realMode,
      postExternalMessage: challenge402Agent({ facilitator: w.facilitator, payTo: OWNER_1804, calls }),
    });
    const out = await createExternalPaidTaskRunner(deps).run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'real-mode flow succeeds');
    if (!out.ok) return;
    eq(out.paid, true, 'paid: the external agent completed the task with receipts');
    eq(out.paymentStatus, 'settled', 'settled status');
    eq(out.sender, AGENT_A_ACCOUNT, 'sender is the Agent Wallet account');
    notOk(out.sender === OWNER, 'sender is never the owner wallet');
    eq(out.walletId, w.walletAId, 'wallet is Agent A’s wallet');
    eq(out.requirement?.payTo, OWNER_1804, 'recipient is the external agent’s registry owner');
    eq(out.requirement?.amount, '1', 'amount is the demanded 1 microCCD');
    ok(captured !== null, 'the signed envelope was captured');
    eq(senderOfEnvelope(captured!), AGENT_A_ACCOUNT, 'envelope sender is the Agent Wallet');
    // The envelope signature verifies against the wallet's RECORDED public key.
    const record = w.mgr.listByOwner(OWNER).find((r) => r.walletId === w.walletAId);
    ok(record, 'wallet record exists');
    const verifier = new SdkSenderVerifier({
      network: CAIP2,
      accountInfoProvider: {
        getAccountInfo: async (address: string) =>
          address === AGENT_A_ACCOUNT
            ? makeFakeAccountInfo({ address: AGENT_A_ACCOUNT, verifyKey: record!.signingPublicKeyHex })
            : null,
      },
    });
    const signed = (captured!.payload as Record<string, unknown>)['signedTransaction'];
    const verified = await verifier.verify(signed);
    ok(verified.ok, `envelope signature verifies against Agent A’s recorded key (${verified.ok ? '' : (verified as { reason: string }).reason})`);
    // Receipts are the external agent's own records, carrying the test facilitator's real tx hash.
    eq(out.receipts.length, 1, 'one receipt returned');
    const receipt = out.receipts[0] as Record<string, unknown>;
    const digest = a2aPaymentDigest(captured!);
    eq(out.paymentDigest, digest, 'payment digest is the envelope digest');
    const facRecord = w.facilitator.records.get(digest);
    ok(facRecord, 'facilitator record exists for the digest');
    eq(receipt['transaction'], facRecord!.txHash, 'receipt tx hash is the facilitator’s real settle hash');
    eq(receipt['paymentDigest'], digest, 'receipt digest matches');
    eq(receipt['amount'], '1', 'receipt amount is the demanded amount');
    eq(receipt['asset'], 'CCD', 'receipt asset is CCD');
    eq(receipt['payTo'], OWNER_1804, 'receipt recipient is the external agent’s owner');
    eq(receipt['block'], TEST_BLOCK, 'receipt block is the facilitator’s block');
    eq(w.facilitator.verifyCalls, 2, 'facilitator verify ran twice: executor + external agent');
    eq(w.facilitator.settleCalls, 1, 'facilitator settle ran once (the executor)');
    eq(w.nonceCalls.count, 1, 'exactly one nonce fetch (one signing)');
    eq(calls.length, 2, 'two upstream calls: the task, then the payment submission');
    const submittedMeta = JSON.parse(calls[1]!.payloadText).params.message.metadata as Record<string, unknown>;
    const submitted = parsePaymentSubmitted(submittedMeta);
    ok(submitted !== null, 'resubmission carries payment-submitted metadata');
    eq(JSON.parse(calls[1]!.payloadText).params.message.taskId, undefined, 'HTTP 402 variant resubmits as a fresh message (no task id)');
  } finally {
    w.close();
  }
});

test('13. runner: an executor refusal is surfaced honestly and the payload is never resubmitted', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    const requirement: PaymentRequirements = {
      scheme: 'exact', network: CAIP2, amount: '1', asset: 'CCD', payTo: OWNER_1804,
      maxTimeoutSeconds: 300, extra: {},
    } as unknown as PaymentRequirements;
    const taskAgent = async (endpoint: string, payloadText: string): Promise<PostJsonResult> => {
      calls.push({ endpoint, payloadText });
      const parsed = JSON.parse(payloadText) as Record<string, any>;
      const metadata = parsed?.params?.message?.metadata as Record<string, unknown> | undefined;
      if (metadata?.['x402.payment.status'] === 'payment-submitted') {
        throw new Error('a refused payment must never be resubmitted');
      }
      if (metadata?.['x402.payment.status'] === 'payment-rejected') {
        return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task: { kind: 'task', id: 'task-shop-1', status: { state: 'TASK_STATE_FAILED', message: { role: 'agent', parts: [{ kind: 'text', text: 'rejected' }] } } } } });
      }
      const task = {
        kind: 'task', id: 'task-shop-1',
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: { role: 'agent', parts: [{ kind: 'text', text: 'Payment required.' }], metadata: buildPaymentRequiredMetadata(requirement) },
        },
      };
      return jsonResult(200, { jsonrpc: '2.0', id: parsed.id, result: { task } });
    };
    const { deps } = runnerDeps({
      calls,
      payment: { pay: async () => ({ ok: false, reason: 'wallet_not_payment_ready: policy' }) },
      probeFacilitatorMode: async () => realMode,
      postExternalMessage: taskAgent,
    });
    const out = await createExternalPaidTaskRunner(deps).run({ tokenId: 1804, text: 'buy milk', skillId: 'shop' });
    ok(out.ok, 'executor refusal is a flow outcome');
    if (!out.ok) return;
    eq(out.paid, false, 'not paid');
    eq(out.paymentStatus, 'payment_rejected', 'refused status');
    eq(out.reason, 'wallet_not_payment_ready: policy', 'the executor’s exact reason is surfaced');
    eq(out.sender, null, 'no sender — the refusal happened before any payload existed');
    eq(out.rejectionSent, true, 'the external agent was told');
    eq(calls.length, 2, 'two upstream calls: the task, then the rejection — no submission');
    eq(w.facilitator.settleCalls, 0, 'nothing settled');
  } finally {
    w.close();
  }
});

// ── tests: route POST /api/a2a/external/pay ─────────────────────────────────

async function startServer(deps: Parameters<typeof createPairingHandler>[0]) {
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function post(port: number, path: string, body: unknown, raw?: string, token?: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('14. route: POST /api/a2a/external/pay stops at the mock boundary end to end; bad body 400; missing dep 503', async () => {
  const w = await buildWorld();
  try {
    const calls: Array<{ endpoint: string; payloadText: string }> = [];
    const { deps } = runnerDeps({
      calls,
      payment: { pay: async () => { throw new Error('executor must not be called'); } },
      probeFacilitatorMode: async () => mockMode,
      postExternalMessage: challenge402Agent({ facilitator: w.facilitator, payTo: OWNER_1804, calls }),
    });
    const sessions = new SessionManager();
    const token = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p-pay' }).token;
    const handlerDeps = {
      store: null as never,
      session: new WalletSession(),
      sessions,
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
      resolveAgentOwner: deps.resolveAgentOwner,
      fetchRegisteredCard: deps.fetchRegisteredCard,
      postExternalMessage: deps.postExternalMessage,
      externalPaidTask: createExternalPaidTaskRunner(deps),
    } as Parameters<typeof createPairingHandler>[0];
    const s = await startServer(handlerDeps);
    try {
      const { status, body } = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk', skillId: 'shop' }, undefined, token);
      eq(status, 200, 'mock stop answers 200 (a flow outcome, not a transport failure)');
      eq(body.ok, true, 'ok');
      eq(body.paid, false, 'not paid');
      eq(body.paymentStatus, 'settlement_unavailable', 'honest stop status through the route');
      ok(String(body.reason).startsWith('settlement_unavailable: facilitator_mock'), 'reason names the mock');
      eq(body.requirement?.payTo, OWNER_1804, 'validated requirement carried');
      eq(body.receipts.length, 0, 'no receipt');
      eq(w.facilitator.settleCalls, 0, 'nothing settled through the route');
      eq(w.nonceCalls.count, 0, 'nothing signed through the route');
      const badToken = await post(s.port, '/api/a2a/external/pay', { tokenId: 'abc', text: 'buy milk' }, undefined, token);
      eq(badToken.status, 400, 'bad token id is 400');
      eq(badToken.body.error, 'invalid_token_id', 'names the error');
      const noText = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: '' }, undefined, token);
      eq(noText.status, 400, 'empty text is 400');
      const badJson = await post(s.port, '/api/a2a/external/pay', null, '{not json', token);
      eq(badJson.status, 400, 'malformed JSON is 400');
    } finally { await s.close(); }
    const noDeps = await startServer({
      store: null as never,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => null,
      verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    } as Parameters<typeof createPairingHandler>[0]);
    try {
      const { status, body } = await post(noDeps.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' });
      eq(status, 503, 'missing dep is 503');
      eq(body.error, 'external_payment_unavailable', 'names the error');
    } finally { await noDeps.close(); }
  } finally {
    w.close();
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

test('15. policy authorize refusal never reaches the payment factory', async () => {
  const w = await buildWorld();
  try {
    let factoryCalls = 0;
    const countingFactory = (async (requirements: PaymentRequirements, agent: unknown) => {
      factoryCalls++;
      return w.factory(requirements, agent as never);
    }) as never;
    const denyPolicy = {
      isAvailable: () => true,
      decide: (req: Record<string, unknown>) => ({
        decisionId: 'dec_deny_1', result: 'DENY', policyId: null, policyVersion: null,
        agentId: req.agentId as string, runtimeId: null, action: req.action as string,
        resource: req.resource as string, network: req.network as string,
        amountMicroCcd: null, recipient: null, reasonCode: 'policy_not_found',
        approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
      }),
    };
    const gated = createAgentTrustPaymentExecutor({
      permissions: w.permissions,
      facilitator: w.facilitator,
      createPaymentPayload: countingFactory,
      authorize: (a) => {
        const auth = authorizeSigningSync({
          policy: denyPolicy as never,
          request: {
            agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize',
            resource: 'external_paid_task', network: a.network,
            amountMicroCcd: a.amountMicroCcd, recipient: a.payTo,
          },
        });
        if (!auth.ok) return { ok: false as const, reason: `policy_${auth.error}:${auth.reason}` };
        return auth.decision.result === 'ALLOW'
          ? { ok: true as const }
          : { ok: false as const, reason: `policy_${auth.decision.result.toLowerCase()}:${auth.decision.reasonCode}` };
      },
    });
    const out = await gated.pay({
      requirement: {
        scheme: 'exact', network: CAIP2, amount: '1', asset: 'CCD', payTo: OWNER_1804,
        maxTimeoutSeconds: 300, extra: { feePayer: FEE_PAYER },
      } as unknown as PaymentRequirements,
      resourceUrl: A2A_ENDPOINT_1804,
      requestId: 'req-r0115',
      agent: { agentId: 'agent-a', ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(out.ok, false, 'refused');
    ok((out as { reason: string }).reason.startsWith('policy_policy_denied'), 'policy reason: ' + (out as { reason: string }).reason);
    eq(factoryCalls, 0, 'the payment factory was never called');
    eq(w.nonceCalls.count, 0, 'no nonce fetch (no signing)');
    eq(w.facilitator.verifyCalls, 0, 'no facilitator verify');
    eq(w.facilitator.settleCalls, 0, 'no facilitator settle');
  } finally {
    w.close();
  }
});

test('16. route answers 401 without a bearer session', async () => {
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p-pay' }).token;
  const stubRunner = { run: async () => ({ ok: true, paid: false, paymentStatus: 'settlement_unavailable', reason: 'settlement_unavailable: test', receipts: [] }) };
  const s = await startServer({
    store: null as never,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    externalPaidTask: stubRunner,
  } as Parameters<typeof createPairingHandler>[0]);
  try {
    const noToken = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' });
    eq(noToken.status, 401, 'no token is 401');
    eq(noToken.body.error, 'malformed_token', 'names the error');
    const badToken = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, 'bogus');
    eq(badToken.status, 401, 'unknown token is 401');
    const authed = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, token);
    eq(authed.status, 200, 'bearer session admitted');
    eq(authed.body.paymentStatus, 'settlement_unavailable', 'stub outcome carried');
  } finally { await s.close(); }
});

test('17. route answers 429 on the eleventh admitted request in a window', async () => {
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p-pay' }).token;
  let runs = 0;
  const stubRunner = { run: async () => { runs++; return { ok: true, paid: false, paymentStatus: 'settlement_unavailable', reason: 'settlement_unavailable: test', receipts: [] }; } };
  const s = await startServer({
    store: null as never,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    externalPaidTask: stubRunner,
  } as Parameters<typeof createPairingHandler>[0]);
  try {
    for (let i = 0; i < 10; i++) {
      const r = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, token);
      eq(r.status, 200, `admitted ${i + 1}`);
    }
    eq(runs, 10, 'ten runner calls admitted');
    const limited = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, token);
    eq(limited.status, 429, 'eleventh is 429');
    eq(limited.body.error, 'rate_limited', 'names the error');
    eq(runs, 10, 'no eleventh runner call');
  } finally { await s.close(); }
});

test('18. route refuses a session bound to another agent than the paying agent', async () => {
  const sessions = new SessionManager();
  const otherToken = sessions.createSession({ walletAddress: OWNER, agentId: '1500', network: CAIP2, pairingId: 'p-other' }).token;
  const ownToken = sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'p-own' }).token;
  let runs = 0;
  const stubRunner = { run: async () => { runs++; return { ok: true, paid: false, paymentStatus: 'settlement_unavailable', reason: 'settlement_unavailable: test', receipts: [] }; } };
  const s = await startServer({
    store: null as never,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ ok: false, reason: 'unused' }) as never,
    externalPaidTask: stubRunner,
  } as Parameters<typeof createPairingHandler>[0]);
  try {
    const foreign = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, otherToken);
    eq(foreign.status, 403, 'foreign-agent session refused');
    eq(foreign.body.error, 'agent_mismatch', 'names the mismatch');
    eq(runs, 0, 'runner never called for a foreign-agent session');
    const own = await post(s.port, '/api/a2a/external/pay', { tokenId: 1804, text: 'buy milk' }, undefined, ownToken);
    eq(own.status, 200, 'paying-agent session admitted');
    eq(runs, 1, 'runner called once for the paying agent');
  } finally { await s.close(); }
});

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\na2a-external-paid-task: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
