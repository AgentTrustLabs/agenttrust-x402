// x402 checkout: /prepare -> approval page -> signing -> /confirm,
// plus the live balance route and the agent-wallet registry wiring.
// The checkout is a thin layer over authorizePayment +
// buildUnsignedAgentPayment + provider.handlePayment: it adds the
// reservation lifecycle, the signed-transaction match check, and the
// single-use confirm, and never a second payment path.
//
// Run: node node_modules/tsx/dist/cli.mjs test/x402-checkout.test.mts
// No network beyond loopback, no chain, no broadcast. Keys are generated
// in-test; the facilitator and the chain reader are fakes.
import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import type { AccountInfo } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { mockFacilitator } from '../src/commerce/simulation.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { createAgentWalletContextRegistry } from '../src/pairing/agentWalletContextRegistry.js';
import { createCheckoutService } from '../src/pairing/checkout.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  buildPaymentRequirements,
  buildPaymentRequired,
  preflightPaymentPayload,
} from '../src/payments/x402.js';
import { createX402Provider } from '../src/x402/provider.js';
import { agentWalletsPort, buildAgentPaymentPayload } from '../src/x402/agentSenderSigning.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
// The agreed provider recipient (PROVIDER_PAY_TO in
// src/core/walletRoles.ts): prepare refuses any other payTo,
// so the challenge fixture must use it.
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const RECIPIENT2 = OWNER;
const AMOUNT = '1';
const RESOURCE_URL = 'https://example.com/protected';
const ORIGIN = 'http://127.0.0.1:4518';
const EXPLORER_TX = 'https://ccdexplorer.io/testnet/transaction';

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

const fakeAccountInfo = (address: string, microCcd: bigint) => ({
  ...makeFakeAccountInfo({ address }),
  accountAmount: { microCcdAmount: microCcd },
}) as unknown as AccountInfo;

// Same formula as the mock facilitator's fake transaction hash.
const simulatedHash = (requirements: { payTo: string; amount: string; asset: string }) => {
  let h = 0n;
  for (const ch of `simulated:${requirements.payTo}:${requirements.amount}:${requirements.asset}`) {
    h = (h * 131n + BigInt(ch.codePointAt(0)!)) % (1n << 256n);
  }
  return h.toString(16).padStart(64, '0');
};

interface StackOptions {
  policy?: 'manual' | 'bounded_auto';
  perTx?: bigint | null;
  daily?: bigint | null;
  funded?: boolean;
  deployed?: boolean;
  chainStatus?: 'finalized' | 'pending' | 'unavailable' | 'rejected';
  chainFailed?: boolean;
  chainRecipient?: string;
  chainAmount?: string;
  facilitatorMode?: 'ok' | 'reject' | 'settle-fail' | 'settle-nohash' | 'throw';
  feePayer?: string | null;
  withPermission?: boolean;
  nodeDown?: boolean;
  /** Override the pairing predicate (default: the pairing store, as production wires it). */
  isPaired?: (agentId: string, network: string) => boolean;
  /** When set, every facilitator settle waits on this promise first (race tests). */
  settleGate?: Promise<void>;
  /** When set, every facilitator verify waits on this promise first (race tests). */
  verifyGate?: Promise<void>;
  /**
   * Mutable chain state for reconciliation tests: the chain fake reads
   * `status`/`recipient`/`amount` from here (falling back to the
   * fixed `chainStatus`/`chainRecipient`/`chainAmount` options), so a
   * test can flip the chain outcome between confirm and reconcile.
   */
  chainState?: { status?: 'finalized' | 'pending' | 'unavailable' | 'rejected'; recipient?: string; amount?: string };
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

// The pairing server now binds /api/x402/prepare to the bearer session
// buildStack records the owner session it minted; api() attaches
// it unless the caller passes an explicit bearer (undefined = none).
let harnessBearer: string | undefined;
async function api(port: number, path: string, body?: unknown, bearer?: string): Promise<{ status: number; json: any }> {
  const effectiveBearer = bearer === '' ? undefined : (bearer !== undefined ? bearer : harnessBearer);
  const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
  if (effectiveBearer !== undefined) headers['Authorization'] = `Bearer ${effectiveBearer}`;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: Object.keys(headers).length === 0 ? undefined : headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

let checkoutPolicySeq = 0;
class CheckoutPolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  isAvailable() { return true; }
  decide(req: Record<string, unknown>): Record<string, unknown> {
    this.decideCalls.push(req);
    checkoutPolicySeq += 1;
    return {
      decisionId: `dec_test_${checkoutPolicySeq}`, result: 'ALLOW', policyId: null,
      policyVersion: null, agentId: req.agentId as string, runtimeId: (req.runtimeId as string) ?? null,
      action: req.action as string, resource: req.resource as string, network: req.network as string,
      amountMicroCcd: (req.amountMicroCcd as string) ?? null, recipient: (req.recipient as string) ?? null,
      reasonCode: 'allowed', approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
  }
}

async function buildStack(opts: StackOptions = {}) {
  const clock = { ms: NOW_MS };
  const now = () => clock.ms;
  const pairing = new PairingStore({ now });
  const { signer, accountInfo } = makeTestKey(OWNER);
  const c = pairing.issueChallenge('agent-1', CAIP2);
  const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, signer as never);
  const paired = await pairing.verifyAndPair({
    agentId: 'agent-1', walletAddress: OWNER, challengeId: c.id, signature: sig,
    accountInfo: accountInfo as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  assert.equal(paired.ok, true, 'pairing failed: ' + (paired as { reason?: string }).reason);
  const pairingId = (paired as { pairing: { id: string } }).pairing.id;
  const permissions = new PermissionManager({ now });
  const manager = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    now,
    sponsorReadiness: () => 'ready',
  });
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const p = await manager.provision({
    ownerWalletAddress: OWNER, agentId: 'agent-1', network: CAIP2, genesisHash: GENESIS, pairingId,
    challenge, signature, accountInfo: accountInfo as never,
  });
  assert.equal(p.ok, true, 'provision failed: ' + (p as { reason?: string }).reason);
  const wallet = (p as { wallet: { walletId: string; signingPublicKeyHex: string } }).wallet;
  if (opts.funded !== false) manager.recordFunding(wallet.walletId, 1_000_000n, AGENT_ACCOUNT);
  if (opts.deployed !== false) {
    manager.recordDeploymentStatus(wallet.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
    manager.recordRecoveryStatus(wallet.walletId, 'verified');
  }
  if (opts.withPermission !== false) {
    const grantChallenge = permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
    const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
    const granted = await permissions.grantPermission({
      walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId,
      limits: {
        perTxMicroCcd: opts.perTx ?? null,
        dailyMicroCcd: opts.daily ?? null,
        periodMicroCcd: null,
        periodSeconds: null,
      },
      recipientAllowlist: null,
      policy: opts.policy ?? 'bounded_auto',
      challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
    });
    assert.equal(granted.ok, true, 'grant failed: ' + granted.reason);
  }
  const readiness = manager.getPaymentReadiness(wallet.walletId, { amountMicroCcd: AMOUNT });
  const chain = {
    async readTransfer(txHash: string) {
      const status = opts.chainState?.status ?? opts.chainStatus;
      const base = {
        sender: AGENT_ACCOUNT,
        sponsor: opts.feePayer === null ? undefined : (opts.feePayer ?? FEE_PAYER),
        recipient: opts.chainState?.recipient ?? opts.chainRecipient ?? PAY_TO,
        amount: opts.chainState?.amount ?? opts.chainAmount ?? AMOUNT,
        network: CAIP2,
      };
      if (status === 'unavailable') return { ...base, status: 'unavailable' as const, blockHash: undefined };
      if (status === 'pending') return { ...base, status: 'pending' as const, blockHash: undefined };
      if (status === 'rejected') {
        return { ...base, status: 'rejected' as const, blockHash: undefined, failed: opts.chainFailed ?? false };
      }
      return { ...base, status: 'finalized' as const, blockHash: 'block-' + txHash.slice(0, 8) };
    },
  };
  const inner = mockFacilitator(opts.facilitatorMode === 'throw' ? 'ok' : (opts.facilitatorMode ?? 'ok'));
  const settleCalls: Array<{ attribution?: unknown }> = [];
  const verifyCalls: Array<{}> = [];
  const facilitator = {
    ...inner,
    async verify(payload: unknown, reqs: unknown) {
      verifyCalls.push({});
      if (opts.verifyGate) await opts.verifyGate;
      return inner.verify(payload as never, reqs as never);
    },
    async settle(payload: unknown, reqs: unknown, settleOpts?: { attribution?: { agentId: string; walletId: string } }) {
      settleCalls.push({ attribution: settleOpts?.attribution });
      if (opts.settleGate) await opts.settleGate;
      if (opts.facilitatorMode === 'throw') throw new Error('facilitator down');
      return inner.settle(payload as never, reqs as never, settleOpts as never);
    },
  };
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO,
    amountMicroCcd: AMOUNT,
    resourceUrl: RESOURCE_URL,
    network: CAIP2,
    maxTimeoutSeconds: 60,
    ...(opts.feePayer === null ? {} : { feePayer: opts.feePayer ?? FEE_PAYER }),
  });
  const provider = createX402Provider(
    {
      requirements: requirements as never,
      resourceUrl: RESOURCE_URL,
      resource: { body: 'PROTECTED', url: RESOURCE_URL },
      now,
    },
    { facilitator, chain },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const checkout = createCheckoutService({
    wallets: agentWalletsPort(manager),
    getNextNonce: async () => 7,
    facilitator,
    provider,
    chain,
    permissions,
    // Pairing predicate is existence-only: an ACTIVE pairing for
    // (agent, network), read from the same store the production
    // launcher wires in. It takes no presented account — the checkout
    // validates the presenter against the resolved wallet's owner.
    // Tests may override it to flip pairing state mid-checkout.
    isPaired: opts.isPaired ?? ((agentId, network) => pairing.findPaired(agentId, network) !== undefined),
    now,
  });
  const registry = createAgentWalletContextRegistry({
    manager,
    store: pairing,
    allowedOrigins: [ORIGIN],
    now,
    policy: new CheckoutPolicyDouble() as never,
    // A prepared checkout's signing must exclude the capacity that
    // checkout already reserved, or a daily limit below twice the
    // amount would make the signing fail its own capacity re-check.
    resolveReservationId: (digest) => checkout.reservationIdForDigest(digest),
  });
  const accountBalances = new Map<string, bigint>([
    [AGENT_ACCOUNT, 1_234_567n],
    [OWNER, 7_000_000n],
  ]);
  const getAccountInfoFake = async (address: string) => {
    if (opts.nodeDown) throw new Error('node down');
    const micro = accountBalances.get(address);
    if (micro === undefined) return null;
    return fakeAccountInfo(address, micro);
  };
  const sessions = new SessionManager();
  const ownerToken = sessions.createSession({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId }).token;
  harnessBearer = ownerToken;
  const server = await startServer({
    store: pairing,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: getAccountInfoFake as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    permissions,
    walletManager: manager,
    agentWallet: {
      resolveContext: (sessionId) => registry.ensure(sessionId),
      decideApproval: (args) => registry.decideApproval(args),
      onSessionWalletReady: (sessionId) => registry.ensure(sessionId),
    },
    checkout,
  });
  return {
    clock,
    chainState: opts.chainState,
    pairing,
    permissions,
    manager,
    wallet,
    pairingId,
    requirements,
    provider,
    checkout,
    registry,
    facilitator,
    settleCalls,
    verifyCalls,
    server,
    readiness,
    ownerToken,
    sessions,
  };
}

type Stack = Awaited<ReturnType<typeof buildStack>>;

async function buildSignedPayload(stack: Stack, checkout: { txJson: unknown }) {
  // Sign exactly like the approval flow does: the parent client sends the
  // unsigned transaction JSON to the agent wallet context, which validates
  // it and mints a single-use approval token; an explicit approve decision
  // on that token signs through the manager boundary.
  const ctx = stack.registry.ensure(stack.pairingId);
  assert.ok(ctx, 'registry must build a context for the paired session');
  const requested = ctx.handleRequest({
    origin: ORIGIN,
    requestId: randomBytes(8).toString('hex'),
    sessionId: stack.pairingId,
    nonce: randomBytes(8).toString('hex'),
    txJson: checkout.txJson as never,
  });
  assert.equal(requested.ok, true, JSON.stringify(requested));
  assert.equal((requested as { approvalRequired?: boolean }).approvalRequired, true);
  const decided = await ctx.decideApproval({
    approvalToken: (requested as { approvalToken: string }).approvalToken,
    requestHash: (requested as { requestHash: string }).requestHash,
    decision: 'approve',
    approver: {
      walletAddress: OWNER, agentId: 'agent-1', network: CAIP2,
      pairingId: stack.pairingId, sessionId: 'session-record-1',
    },
  });
  assert.equal(decided.ok, true, JSON.stringify(decided));
  assert.equal((decided as { response: { approved: boolean } }).response.approved, true);
  return (decided as { response: { signedTransaction: Record<string, unknown> } }).response.signedTransaction;
}

async function approveViaHttp(stack: Stack, checkout: { txJson: unknown }) {
  const requestId = randomBytes(8).toString('hex');
  const nonce = randomBytes(8).toString('hex');
  const requested = await api(stack.server.port, '/api/agent-wallet/request', {
    origin: ORIGIN,
    requestId,
    sessionId: stack.pairingId,
    nonce,
    txJson: checkout.txJson,
  });
  assert.equal(requested.status, 200, JSON.stringify(requested.json));
  assert.equal(requested.json.ok, true);
  assert.equal(requested.json.approvalRequired, true);
  const decided = await api(stack.server.port, '/api/agent-wallet/decision', {
    approvalToken: requested.json.approvalToken,
    requestHash: requested.json.requestHash,
    decision: 'approve',
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.equal(decided.json.ok, true);
  assert.equal(decided.json.response.approved, true);
  return decided.json.response.signedTransaction as Record<string, unknown>;
}


function pendingReservations(stack: Stack): number {
  // Reservations stay in the map after release/finalize (status
  // 'released' / 'finalized'); only 'pending' / 'retained' hold capacity.
  const p = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2);
  if (!p) return -1;
  let n = 0;
  for (const r of p.reservations.values()) {
    if (r.status === 'pending' || r.status === 'retained') n++;
  }
  return n;
}

function prepareBody(stack: Stack, overrides: Record<string, unknown> = {}) {
  return {
    agentId: 'agent-1',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    ...overrides,
  };
}

test('checkout prepare: unsigned tx, digest, energy, nonce, expiry', async () => {
  const stack = await buildStack();
  try {
    assert.equal(stack.readiness.ready, true, 'readiness missing: ' + stack.readiness.missing.join(','));
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    assert.equal(checkout.status, 'prepared');
    assert.equal(checkout.walletId, stack.wallet.walletId);
    assert.equal(checkout.payTo, PAY_TO);
    assert.equal(checkout.amountMicroCcd, AMOUNT);
    assert.equal(checkout.sender, AGENT_ACCOUNT);
    assert.equal(checkout.sponsor, FEE_PAYER);
    assert.equal(checkout.network, CAIP2);
    assert.equal(checkout.resourceUrl, RESOURCE_URL);
    assert.equal(checkout.energy, '635');
    assert.equal(checkout.nonce, 7);
    assert.equal(checkout.expiresAt, 1_000_000_060_000);
    assert.equal(checkout.txJson.payload.amount, AMOUNT);
    assert.match(checkout.digest, /^[0-9a-f]{64}$/);
    assert.equal(pendingReservations(stack), 1, 'prepare must reserve capacity');
    // A body supplying a sender/account cannot override the authoritative
    // wallet identity (the sender is resolved from the agent's wallet record).
    const spoofed = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack, {
      sender: FEE_PAYER, accountAddress: FEE_PAYER, senderAddress: FEE_PAYER,
    }));
    assert.equal(spoofed.status, 200, JSON.stringify(spoofed.json));
    assert.equal(spoofed.json.checkout.sender, AGENT_ACCOUNT, 'sender stays the agent wallet account');
    assert.equal(spoofed.json.checkout.sponsor, FEE_PAYER, 'sponsor is not taken from the body');
    // The session binds agent/owner/network; any mismatch is refused.
    const wrongOwner = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack, { ownerWalletAddress: FEE_PAYER }));
    assert.equal(wrongOwner.status, 403, JSON.stringify(wrongOwner.json));
    assert.equal(wrongOwner.json.error, 'owner_mismatch');
    const wrongNetwork = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack, { network: 'ccd:00000000000000000000000000000000' }));
    assert.equal(wrongNetwork.status, 403, 'network mismatch refused');
    const noSession = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack), '');
    assert.equal(noSession.status, 401, 'prepare needs a bearer session');
  } finally {
    await stack.server.close();
  }
});

test('checkout prepare refuses unpaired agent, not-ready wallet, manual policy', async () => {
  const stack = await buildStack();
  try {
    const unpaired = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack, { agentId: 'agent-2' }));
    assert.equal(unpaired.status, 403);
    assert.match(String(unpaired.json.error), /owner_mismatch/, 'session binds agent-1: naming agent-2 is refused before pairing state is consulted');
  } finally {
    await stack.server.close();
  }
  const unfunded = await buildStack({ funded: false });
  try {
    const noFunding = await api(unfunded.server.port, '/api/x402/prepare', prepareBody(unfunded));
    assert.equal(noFunding.status, 422);
    assert.match(String(noFunding.json.error), /wallet_not_payment_ready/);
  } finally {
    await unfunded.server.close();
  }
  const undeployed = await buildStack({ deployed: false });
  try {
    const noDeployment = await api(undeployed.server.port, '/api/x402/prepare', prepareBody(undeployed));
    assert.equal(noDeployment.status, 422);
    assert.match(String(noDeployment.json.error), /wallet_not_payment_ready/);
  } finally {
    await undeployed.server.close();
  }
  const manual = await buildStack({ policy: 'manual' });
  try {
    const manualRes = await api(manual.server.port, '/api/x402/prepare', prepareBody(manual));
    assert.equal(manualRes.status, 422);
    assert.match(String(manualRes.json.error), /wallet_not_payment_ready: policy/);
  } finally {
    await manual.server.close();
  }
  const noPermission = await buildStack({ withPermission: false });
  try {
    const noPerm = await api(noPermission.server.port, '/api/x402/prepare', prepareBody(noPermission));
    assert.equal(noPerm.status, 422);
    assert.match(String(noPerm.json.error), /wallet_not_payment_ready: policy/);
  } finally {
    await noPermission.server.close();
  }
});

test('checkout prepare enforces per-tx and daily limits through reservations', async () => {
  // The readiness check is amount-precise and counts reservations, so a
  // limit breach is refused there as `wallet_not_payment_ready: policy`
  // before the gate; the gate remains the authoritative check (and the
  // only one that enforces the recipient allowlist).
  const stack = await buildStack({ perTx: 0n });
  try {
    const perTx = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(perTx.status, 422);
    assert.match(String(perTx.json.error), /wallet_not_payment_ready: policy/);
  } finally {
    await stack.server.close();
  }
  const daily = await buildStack({ daily: 1n });
  try {
    const first = await api(daily.server.port, '/api/x402/prepare', prepareBody(daily));
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(pendingReservations(daily), 1, 'first prepare must reserve capacity');
    const second = await api(daily.server.port, '/api/x402/prepare', prepareBody(daily));
    assert.equal(second.status, 422);
    assert.match(String(second.json.error), /wallet_not_payment_ready: policy/);
  } finally {
    await daily.server.close();
  }
});

test('checkout prepare with explicit send terms uses a dedicated provider at confirm', async () => {
  const stack = await buildStack({ chainRecipient: RECIPIENT2, chainAmount: '1' });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack, {
      payTo: RECIPIENT2,
      amountMicroCcd: '1',
      resourceUrl: 'agenttrust://agent/agent-1/payment',
    }));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    assert.equal(checkout.payTo, RECIPIENT2);
    assert.equal(checkout.amountMicroCcd, '1');
    assert.equal(checkout.resourceUrl, 'agenttrust://agent/agent-1/payment');
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, true);
    assert.equal(confirmed.json.status, 'finalized');
  } finally {
    await stack.server.close();
  }
});

test('checkout prepare fails closed when the challenge has no fee payer', async () => {
  const stack = await buildStack({ feePayer: null });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 422);
    assert.match(String(res.json.error), /missing_fee_payer/);
  } finally {
    await stack.server.close();
  }
});

test('checkout end-to-end over HTTP: prepare -> approval page -> confirm -> finalized', async () => {
  // Daily limit 1 with a 1 payment: prepare reserves 1, and the
  // approval-page signing must exclude that reservation from its own
  // capacity re-check (0 spent + 1 reserved + 1 amount would
  // otherwise exceed 1 and make the checkout unsignable).
  const stack = await buildStack({ daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await approveViaHttp(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, true);
    assert.equal(confirmed.json.status, 'finalized');
    const expectedHash = simulatedHash(stack.requirements as never);
    // The settle hash is simulated (mock facilitator): the checkout view
    // names no chain transaction and links nowhere, even though the
    // chain read reports finalized. The receipt still names the hash
    // the facilitator returned, but carries no explorer link for it.
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
    assert.equal(confirmed.json.receipt.transaction, expectedHash);
    assert.equal(confirmed.json.receipt.explorerUrl, undefined);
    // Settle runs twice by design: authorizePayment, then the provider's
    // independent verification (claim-based, never resubmits). Only the
    // first carries the agent attribution.
    assert.equal(stack.settleCalls.length, 2);
    assert.deepEqual(stack.settleCalls[0].attribution, {
      agentId: 'agent-1',
      walletId: stack.wallet.walletId,
    });
    assert.equal(pendingReservations(stack), 0, 'finalized checkout must not hold a reservation');
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: tampered signed transaction is refused and the reservation released', async () => {
  const stack = await buildStack({ daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const tampered = JSON.parse(JSON.stringify(signed)) as Record<string, unknown>;
    (tampered.payload as Record<string, unknown>).amount = '501';
    const refused = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: tampered,
    });
    assert.equal(refused.status, 422, JSON.stringify(refused.json));
    assert.match(String(refused.json.error), /signed_transaction_mismatch/);
    assert.equal(pendingReservations(stack), 0, 'rejected checkout must release its reservation');
    const again = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(again.status, 200, JSON.stringify(again.json));
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm is single-use: a second confirm is refused', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const first = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const second = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(second.status, 409);
    assert.match(String(second.json.error), /checkout_already_confirmed/);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: pending chain is pending, never success', async () => {
  const stack = await buildStack({ chainStatus: 'pending' });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'pending');
    // Pending means the chain has not confirmed the payment: the
    // checkout names no chain transaction and links nowhere.
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: chain unavailable is unknown, never success', async () => {
  const stack = await buildStack({ chainStatus: 'unavailable' });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'unknown');
    // Unknown means the chain read could not confirm the payment: the
    // checkout names no chain transaction and links nowhere.
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: simulated settle retains the reservation until the chain confirms', async () => {
  // Pending chain: the mock settle ran, but the reservation must stay
  // 'retained' — capacity held, spending NOT recorded — until a chain
  // read confirms the payment.
  const stack = await buildStack({ chainStatus: 'pending', daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.json.status, 'pending');
    const perm = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)!;
    const reservations = [...perm.reservations.values()];
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].status, 'retained', 'pending chain leaves the reservation retained');
    const spent = [...perm.dailySpent.values()].reduce((a, b) => a + b, 0n);
    assert.equal(spent, 0n, 'no spending recorded before chain confirmation');
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: finalized chain finalizes the reservation and records spending', async () => {
  const stack = await buildStack({ daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.json.status, 'finalized');
    const perm = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)!;
    const reservations = [...perm.reservations.values()];
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].status, 'finalized', 'chain confirmation finalizes the reservation');
    const spent = [...perm.dailySpent.values()].reduce((a, b) => a + b, 0n);
    assert.equal(spent, 1n, 'spending recorded only after chain confirmation');
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: chain-rejected transaction is rejected', async () => {
  const stack = await buildStack({ chainStatus: 'rejected' });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'rejected');
    assert.equal(pendingReservations(stack), 0, 'rejected checkout must release its reservation');
  } finally {
    await stack.server.close();
  }
});

test('checkout reservation expiry frees capacity after the TTL', async () => {
  const stack = await buildStack({ chainStatus: 'pending', daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.json.status, 'pending');
    assert.equal(pendingReservations(stack), 1, 'pending chain leaves the reservation retained');
    // Advance past the 900-second reservation TTL: the retained
    // reservation no longer counts against capacity (lazy expiry),
    // even before the reclaim releases the record.
    stack.clock.ms += 901_000;
    const allowed = stack.permissions.isPaymentAllowed({
      walletAddress: OWNER, agentId: 'agent-1', network: CAIP2,
      recipient: PAY_TO, amountMicroCcd: '1',
    });
    assert.equal(allowed.ok, true, 'expired reservation no longer counts against capacity');
    assert.equal(stack.permissions.reclaimExpiredReservations(), 1, 'one expired reservation reclaimed');
    const perm = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)!;
    assert.equal([...perm.reservations.values()][0].status, 'released', 'reclaimed reservation is released');
    // And a fresh payment fits in the freed capacity.
    const again = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(pendingReservations(stack), 1, 'fresh prepare reserves again');
  } finally {
    await stack.server.close();
  }
});

test('checkout reconcile finalizes a pending checkout once the chain confirms', async () => {
  const chainState: { status: 'finalized' | 'pending' | 'unavailable' | 'rejected' } = { status: 'pending' };
  const stack = await buildStack({ chainState, daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.json.status, 'pending');
    assert.equal(pendingReservations(stack), 1, 'pending chain leaves the reservation retained');
    // Still unresolved: reconcile leaves it alone.
    const unresolved = await stack.checkout.reconcileCheckout({ checkoutId: checkout.checkoutId });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.reason, 'still_unresolved');
    assert.equal(pendingReservations(stack), 1, 'unresolved checkout keeps its reservation');
    // The chain confirms: reconcile finalizes and records spending.
    chainState.status = 'finalized';
    const done = await stack.checkout.reconcileCheckout({ checkoutId: checkout.checkoutId });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.status, 'finalized');
    assert.equal(pendingReservations(stack), 0, 'finalized checkout holds no reservation');
    const perm = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)!;
    const spent = [...perm.dailySpent.values()].reduce((a, b) => a + b, 0n);
    assert.equal(spent, 1n, 'spending recorded on chain confirmation');
    assert.equal([...perm.reservations.values()][0].status, 'finalized', 'reservation finalized');
  } finally {
    await stack.server.close();
  }
});

test('checkout reconcile releases a pending checkout the chain rejects', async () => {
  const chainState: { status: 'finalized' | 'pending' | 'unavailable' | 'rejected' } = { status: 'pending' };
  const stack = await buildStack({ chainState, daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    const confirmed = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(confirmed.json.status, 'pending');
    chainState.status = 'rejected';
    const done = await stack.checkout.reconcileCheckout({ checkoutId: checkout.checkoutId });
    assert.equal(done.ok, false);
    assert.equal(done.status, 'rejected');
    assert.equal(pendingReservations(stack), 0, 'rejected checkout releases its reservation');
    const perm = stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)!;
    const spent = [...perm.dailySpent.values()].reduce((a, b) => a + b, 0n);
    assert.equal(spent, 0n, 'no spending recorded for a rejected payment');
  } finally {
    await stack.server.close();
  }
});

test('revocation during facilitator verify refuses before settle', async () => {
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
  const stack = await buildStack({ verifyGate });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    // Start the confirm and let it reach the facilitator verify, where
    // it blocks on the gate: the checkout is now mid-confirm.
    const confirming = stack.checkout.confirm({ checkoutId: checkout.checkoutId, signedTransaction: signed });
    const deadline = Date.now() + 10_000;
    while (stack.verifyCalls.length < 1) {
      if (Date.now() > deadline) throw new Error('confirm did not reach verify in time');
      await new Promise((r) => setTimeout(r, 10));
    }
    // The revocation lands while verify is awaited: the pre-settle
    // re-check must refuse, and no settle may run.
    assert.equal(stack.permissions.revokePermission(OWNER, 'agent-1', CAIP2), true, 'revoke must land');
    releaseVerify();
    const done = await confirming;
    assert.equal(done.ok, false, JSON.stringify(done));
    assert.equal(done.status, 'rejected');
    assert.match(String(done.reason), /pre-settle authorization refused/);
    assert.equal(stack.settleCalls.length, 0, 'settle must never run after revocation');
    assert.equal(pendingReservations(stack), 0, 'reservation released');
  } finally {
    releaseVerify();
    await stack.server.close();
  }
});

async function confirmPrepared(stack: Stack) {
  const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const checkout = res.json.checkout;
  const signed = await buildSignedPayload(stack, checkout);
  return api(stack.server.port, '/api/x402/confirm', {
    checkoutId: checkout.checkoutId,
    signedTransaction: signed,
  });
}

test('checkout confirm: simulated receipt never carries an explorer URL or a chain transaction', async () => {
  // The mock facilitator settles locally: the receipt is simulated, so
  // the checkout view must name no chain transaction and link nowhere —
  // even though the chain read reports finalized.
  const stack = await buildStack();
  try {
    const confirmed = await confirmPrepared(stack);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, true);
    assert.equal(confirmed.json.status, 'finalized');
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
    assert.equal(confirmed.json.receipt.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: pending chain carries no explorer URL or chain transaction', async () => {
  const stack = await buildStack({ chainStatus: 'pending' });
  try {
    const confirmed = await confirmPrepared(stack);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'pending');
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: unknown chain carries no explorer URL or chain transaction', async () => {
  const stack = await buildStack({ chainStatus: 'unavailable' });
  try {
    const confirmed = await confirmPrepared(stack);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'unknown');
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: rejected chain carries no explorer URL or chain transaction', async () => {
  const stack = await buildStack({ chainStatus: 'rejected' });
  try {
    const confirmed = await confirmPrepared(stack);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.ok, false);
    assert.equal(confirmed.json.status, 'rejected');
    assert.equal(confirmed.json.checkout.transaction, undefined);
    assert.equal(confirmed.json.checkout.explorerUrl, undefined);
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm: facilitator settle-fail is rejected, settle throw is unknown', async () => {
  const failStack = await buildStack({ facilitatorMode: 'settle-fail' });
  try {
    const failRes = await api(failStack.server.port, '/api/x402/prepare', prepareBody(failStack));
    const failCheckout = failRes.json.checkout;
    const failSigned = await buildSignedPayload(failStack, failCheckout);
    const failed = await api(failStack.server.port, '/api/x402/confirm', {
      checkoutId: failCheckout.checkoutId,
      signedTransaction: failSigned,
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.status, 'rejected');
  } finally {
    await failStack.server.close();
  }
  const throwStack = await buildStack({ facilitatorMode: 'throw' });
  try {
    const throwRes = await api(throwStack.server.port, '/api/x402/prepare', prepareBody(throwStack));
    const throwCheckout = throwRes.json.checkout;
    const throwSigned = await buildSignedPayload(throwStack, throwCheckout);
    const unknown = await api(throwStack.server.port, '/api/x402/confirm', {
      checkoutId: throwCheckout.checkoutId,
      signedTransaction: throwSigned,
    });
    assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
    assert.equal(unknown.json.ok, false);
    assert.equal(unknown.json.status, 'unknown');
    assert.equal(pendingReservations(throwStack), 1, 'unknown checkout keeps its reservation for resolution');
  } finally {
    await throwStack.server.close();
  }
});

test('checkout confirm: facilitator verify-reject is rejected, settle-nohash is unknown', async () => {
  const rejectStack = await buildStack({ facilitatorMode: 'reject' });
  try {
    const rejectRes = await api(rejectStack.server.port, '/api/x402/prepare', prepareBody(rejectStack));
    const rejectCheckout = rejectRes.json.checkout;
    const rejectSigned = await buildSignedPayload(rejectStack, rejectCheckout);
    const rejected = await api(rejectStack.server.port, '/api/x402/confirm', {
      checkoutId: rejectCheckout.checkoutId,
      signedTransaction: rejectSigned,
    });
    assert.equal(rejected.json.ok, false);
    assert.equal(rejected.json.status, 'rejected');
  } finally {
    await rejectStack.server.close();
  }
  const nohashStack = await buildStack({ facilitatorMode: 'settle-nohash' });
  try {
    const nohashRes = await api(nohashStack.server.port, '/api/x402/prepare', prepareBody(nohashStack));
    const nohashCheckout = nohashRes.json.checkout;
    const nohashSigned = await buildSignedPayload(nohashStack, nohashCheckout);
    const unknown = await api(nohashStack.server.port, '/api/x402/confirm', {
      checkoutId: nohashCheckout.checkoutId,
      signedTransaction: nohashSigned,
    });
    assert.equal(unknown.json.ok, false);
    assert.equal(unknown.json.status, 'unknown');
  } finally {
    await nohashStack.server.close();
  }
});

test('checkout expiry and cancel release the reservation', async () => {
  const stack = await buildStack({ daily: 1n });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    stack.clock.ms = NOW_MS + 61_000;
    const expired = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(expired.status, 422, JSON.stringify(expired.json));
    assert.match(String(expired.json.error), /checkout_expired/);
    assert.equal(pendingReservations(stack), 0, 'expired checkout must release its reservation');
    const again = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(again.status, 200, JSON.stringify(again.json));
    const againCheckout = again.json.checkout;
    const cancelled = await api(stack.server.port, '/api/x402/cancel', {
      checkoutId: againCheckout.checkoutId,
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal(cancelled.json.ok, true);
    assert.equal(cancelled.json.status, 'rejected');
    assert.equal(cancelled.json.reason, 'cancelled');
    assert.equal(pendingReservations(stack), 0, 'cancelled checkout must release its reservation');
    const cancelledTwice = await api(stack.server.port, '/api/x402/cancel', {
      checkoutId: againCheckout.checkoutId,
    });
    assert.equal(cancelledTwice.status, 409);
    assert.match(String(cancelledTwice.json.error), /checkout_already_confirmed/);
    const unknown = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: 'no-such-checkout',
      signedTransaction: signed,
    });
    assert.equal(unknown.status, 404);
    assert.match(String(unknown.json.error), /unknown_checkout/);
  } finally {
    await stack.server.close();
  }
});

test('agent-wallet routes work through the registry (session id == pairing id)', async () => {
  const stack = await buildStack();
  try {
    assert.equal(stack.registry.count(), 0);
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const requested = await api(stack.server.port, '/api/agent-wallet/request', {
      origin: ORIGIN,
      requestId: randomBytes(8).toString('hex'),
      sessionId: stack.pairingId,
      nonce: randomBytes(8).toString('hex'),
      txJson: checkout.txJson,
    });
    assert.equal(requested.status, 200, JSON.stringify(requested.json));
    assert.equal(stack.registry.count(), 1, 'the registry must build one context per pairing');
    assert.equal(requested.json.approvalRequired, true);
    const wrongOrigin = await api(stack.server.port, '/api/agent-wallet/request', {
      origin: 'http://evil.example',
      requestId: randomBytes(8).toString('hex'),
      sessionId: stack.pairingId,
      nonce: randomBytes(8).toString('hex'),
      txJson: checkout.txJson,
    });
    assert.equal(wrongOrigin.status, 422);
    assert.match(String(wrongOrigin.json.error), /origin_not_allowed/);
    const noSession = await api(stack.server.port, '/api/agent-wallet/request', {
      origin: ORIGIN,
      requestId: randomBytes(8).toString('hex'),
      sessionId: 'no-such-pairing',
      nonce: randomBytes(8).toString('hex'),
      txJson: checkout.txJson,
    });
    assert.equal(noSession.status, 503);
  } finally {
    await stack.server.close();
  }
});

test('balance route is a live chain read, honest about failures', async () => {
  const stack = await buildStack();
  try {
    const byWallet = await api(stack.server.port, '/api/wallet/balance?walletId=' + stack.wallet.walletId, undefined, stack.ownerToken);
    assert.equal(byWallet.status, 200, JSON.stringify(byWallet.json));
    assert.equal(byWallet.json.ok, true);
    assert.equal(byWallet.json.available, true);
    assert.equal(byWallet.json.source, 'chain');
    assert.equal(byWallet.json.balanceMicroCcd, '1234567');
    assert.equal(byWallet.json.balanceCcd, '1.234567');
    assert.equal(byWallet.json.accountAddress, AGENT_ACCOUNT);
    const byAddress = await api(stack.server.port, '/api/wallet/balance?address=' + OWNER, undefined, stack.ownerToken);
    assert.equal(byAddress.status, 200, JSON.stringify(byAddress.json));
    assert.equal(byAddress.json.balanceMicroCcd, '7000000');
    const unknownWallet = await api(stack.server.port, '/api/wallet/balance?walletId=no-such-wallet', undefined, stack.ownerToken);
    assert.equal(unknownWallet.status, 404);
    // An address the session owner does not own is refused before any
    // chain read (404 wallet_not_found), never an existence oracle.
    const unknownAddress = await api(stack.server.port, '/api/wallet/balance?address=' + FEE_PAYER, undefined, stack.ownerToken);
    assert.equal(unknownAddress.status, 404);
    assert.equal(unknownAddress.json.error, 'wallet_not_found');
    const unauthenticated = await api(stack.server.port, '/api/wallet/balance?walletId=' + stack.wallet.walletId, undefined, '');
    assert.equal(unauthenticated.status, 401);
    const noParam = await api(stack.server.port, '/api/wallet/balance', undefined, stack.ownerToken);
    assert.equal(noParam.status, 400);
  } finally {
    await stack.server.close();
  }
  const unfunded = await buildStack({ funded: false });
  try {
    const noAccount = await api(unfunded.server.port, '/api/wallet/balance?walletId=' + unfunded.wallet.walletId, undefined, unfunded.ownerToken);
    assert.equal(noAccount.status, 200, JSON.stringify(noAccount.json));
    assert.equal(noAccount.json.available, false);
    assert.equal(noAccount.json.reason, 'account_not_found');
  } finally {
    await unfunded.server.close();
  }
  const down = await buildStack({ nodeDown: true });
  try {
    const downRes = await api(down.server.port, '/api/wallet/balance?address=' + OWNER, undefined, down.ownerToken);
    assert.equal(downRes.status, 502);
    assert.match(String(downRes.json.error), /node_unavailable/);
  } finally {
    await down.server.close();
  }
});

test('dashboard wires the live balance and checkout paths (static checks)', async () => {
  const html = await readFile(join(process.cwd(), 'web/prototype-v5-6.html'), 'utf8');
  for (const needle of [
    '/api/wallet/balance',
    '/api/x402/prepare',
    '/api/x402/confirm',
    '/api/x402/cancel',
    'agent-wallet.html',
    'data-live-balance-for',
    'agent-send-recipient',
    'agent-send-amount',
    'agent-send-btn',
    'agent-send-status',
    'agent-approval-modal',
    'agent-approval-frame',
    'ccdToMicroCcdStr',
    'refreshLiveBalances',
    'signViaApprovalPage',
    'runAgentCheckout',
    'Loading live balance',
    'Not available',
  ]) {
    assert.ok(html.includes(needle), 'dashboard must contain ' + needle);
  }
  // The stored record balance is never shown AS the balance: the
  // hero / Assets spans start as 'Loading live balance…' and are
  // written only by the live chain read (refreshLiveBalances). The
  // record balance is read only for the funded-evidence check, the
  // card change signature, and the labelled funding observation
  // under the hero — never as a balance figure. (The previous
  // blanket ban on the identifier was already false before this
  // change: the funded-evidence check reads it.)
  const storedBalanceReads = html.match(/w\.balanceMicroCcd/g) || [];
  assert.equal(storedBalanceReads.length, 6, 'stored balance is read only in the allowed places, got ' + storedBalanceReads.length);
  assert.ok(html.includes('funding observation from the wallet record, not a chain read'), 'record balance is labelled a funding observation, never a chain read');
  assert.ok(html.includes('ccdSpans.forEach((s) => { s.textContent = ccdText; })'), 'hero spans are written only by the live balance refresh');
  assert.ok(!html.includes('No balance is fetched from the chain'), 'old hardcoded-balance comment must be gone');
  const context = await readFile(join(process.cwd(), 'signing-site/agent-wallet-context.js'), 'utf8');
  assert.ok(context.includes('https://wallet.sabokun.my.id'), 'approval page must allow the production dashboard origin');
});

test('unsigned builder matches the full payload builder', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const built = await buildAgentPaymentPayload(
      stack.requirements as never,
      { agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2 },
      { wallets: agentWalletsPort(stack.manager), getNextNonce: async () => 7, now: () => NOW_MS } as never,
    );
    assert.equal(built.ok, true, 'builder failed: ' + (built as { reason?: string }).reason);
    // The full builder returns the SIGNED transaction; the prepared
    // checkout holds the UNSIGNED one. Strip the sender signature and
    // the two must be identical, with the same digest.
    const signedTx = (built as { payload: { signedTransaction: Record<string, unknown> } }).payload.signedTransaction;
    const unsignedForm = { ...signedTx, signatures: { sender: {}, sponsor: {} } };
    assert.deepEqual(unsignedForm, checkout.txJson);
    assert.equal((built as { digest: string }).digest, checkout.digest);
  } finally {
    await stack.server.close();
  }
});

test('checkout service get returns the public view and hides internals', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    const checkout = res.json.checkout;
    const status = await api(stack.server.port, '/api/x402/checkout?checkoutId=' + checkout.checkoutId);
    assert.equal(status.status, 200, JSON.stringify(status.json));
    assert.equal(status.json.ok, true);
    assert.equal(status.json.checkout.checkoutId, checkout.checkoutId);
    assert.equal('reservationId' in status.json.checkout, false);
    assert.equal('dedicatedProvider' in status.json.checkout, false);
    assert.equal('gate' in status.json.checkout, false);
    const unknown = await api(stack.server.port, '/api/x402/checkout?checkoutId=no-such');
    assert.equal(unknown.status, 404);
  } finally {
    await stack.server.close();
  }
});

/** Re-grant the permission with new limits (fresh challenge + signature). Re-granting preserves the existing spending accounting and reservations; only the grant fields change. */
async function regrant(stack: Stack, limits: { perTxMicroCcd: bigint | null; dailyMicroCcd: bigint | null; periodMicroCcd: bigint | null; periodSeconds: number | null }): Promise<void> {
  const { signer, accountInfo } = makeTestKey(OWNER);
  const grantChallenge = stack.permissions.issueChallenge({ walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const grantSig = await signMessage(AccountAddress.fromBase58(OWNER), grantChallenge.message, signer as never);
  const granted = await stack.permissions.grantPermission({
    walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: stack.pairingId,
    limits, recipientAllowlist: null, policy: 'bounded_auto',
    challenge: grantChallenge, signature: grantSig, accountInfo: accountInfo as never,
  });
  assert.equal(granted.ok, true, 're-grant failed: ' + granted.reason);
}

test('checkout confirm refuses when the pairing was revoked after prepare', async () => {
  const paired = { current: true };
  const stack = await buildStack({
    isPaired: (agentId, network) => paired.current && agentId === 'agent-1' && network === CAIP2,
  });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    assert.equal(pendingReservations(stack), 1, 'prepare must reserve capacity');
    paired.current = false;
    const refused = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    assert.equal(refused.json.ok, false);
    assert.match(String(refused.json.error), /agent_not_paired/);
    assert.equal(refused.json.status, 'rejected');
    assert.equal(pendingReservations(stack), 0, 'refused confirm must release its reservation');
    // The capacity is really free again: a fresh checkout prepares once pairing returns.
    paired.current = true;
    const again = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(again.status, 200, JSON.stringify(again.json));
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm refuses when the permission was invalidated after prepare', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    assert.equal(pendingReservations(stack), 1, 'prepare must reserve capacity');
    const invalidated = stack.permissions.invalidateWallet(OWNER);
    assert.equal(invalidated, 1, 'one permission must be invalidated');
    const refused = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
    assert.equal(refused.json.ok, false);
    assert.match(String(refused.json.error), /permission_revoked/);
    assert.equal(refused.json.status, 'rejected');
    assert.equal(pendingReservations(stack), 0, 'refused confirm must release its reservation');
  } finally {
    await stack.server.close();
  }
});

test('checkout confirm refuses when the grant terms no longer fit after prepare', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    // Narrow the grant below the prepared amount (1): the re-grant
    // preserves the existing reservation, only the terms change.
    await regrant(stack, { perTxMicroCcd: 0n, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null });
    assert.equal(pendingReservations(stack), 1, 're-grant must preserve the reservation');
    const refused = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(refused.status, 200, JSON.stringify(refused.json));
    assert.equal(refused.json.ok, false);
    assert.match(String(refused.json.error), /per_tx_limit_exceeded/);
    assert.equal(refused.json.status, 'rejected');
    assert.equal(pendingReservations(stack), 0, 'refused confirm must release its reservation');
  } finally {
    await stack.server.close();
  }
});

test('unlink cancels a prepared checkout and invalidates the permission; a later confirm is refused', async () => {
  const stack = await buildStack();
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    assert.equal(pendingReservations(stack), 1, 'prepare must reserve capacity');
    const unlink = await api(stack.server.port, '/api/unlink', { pairingId: stack.pairingId });
    assert.equal(unlink.status, 200, JSON.stringify(unlink.json));
    assert.equal(unlink.json.ok, true);
    assert.equal(unlink.json.revoked, true);
    assert.equal(stack.pairing.getPairing(stack.pairingId)?.state, 'revoked', 'pairing must be revoked');
    assert.equal(stack.permissions.getPermission(OWNER, 'agent-1', CAIP2)?.revoked, true, 'permission must be invalidated');
    assert.equal(pendingReservations(stack), 0, 'unlink must release the prepared checkout reservation');
    // The unlink revoked the pairing session, so the stale bearer is
    // refused before the checkout is even read.
    const stale = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    });
    assert.equal(stale.status, 401, JSON.stringify(stale.json));
    assert.equal(stale.json.error, 'session_revoked');
    // A fresh bound session reaches the checkout itself: already
    // cancelled by the unlink, so confirm is 409 and settles nothing.
    const freshToken = stack.sessions.createSession({
      walletAddress: OWNER, agentId: 'agent-1', network: CAIP2, pairingId: stack.pairingId,
    }).token;
    const refused = await api(stack.server.port, '/api/x402/confirm', {
      checkoutId: checkout.checkoutId,
      signedTransaction: signed,
    }, freshToken);
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.ok, false);
    assert.match(String(refused.json.error), /checkout_already_confirmed/);
    assert.equal(pendingReservations(stack), 0, 'refused confirm must hold no reservation');
    // And no fresh checkout can be prepared for the unlinked agent: the
    // unlink revoked the pairing's session, so the stale bearer is 401.
    const again = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(again.status, 401, JSON.stringify(again.json));
  } finally {
    await stack.server.close();
  }
});

test('unlink racing a confirm: at most one wins, no settle after unlink', async () => {
  let releaseSettle!: () => void;
  const settleGate = new Promise<void>((resolve) => { releaseSettle = resolve; });
  const stack = await buildStack({ settleGate });
  try {
    const res = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const checkout = res.json.checkout;
    const signed = await buildSignedPayload(stack, checkout);
    // Start the confirm and let it reach the facilitator settle, where
    // it blocks on the gate: the checkout is now mid-confirm.
    const confirming = stack.checkout.confirm({ checkoutId: checkout.checkoutId, signedTransaction: signed });
    const deadline = Date.now() + 10_000;
    while (stack.settleCalls.length < 1) {
      if (Date.now() > deadline) throw new Error('confirm did not reach settle in time');
      await new Promise((r) => setTimeout(r, 10));
    }
    // The unlink lands while the confirm is in flight: the mid-confirm
    // checkout is left alone (0 cancelled) and the confirm wins.
    const cancelled = stack.checkout.cancelPreparedForAgent('agent-1', CAIP2);
    assert.equal(cancelled, 0, 'a mid-confirm checkout must not be cancelled');
    releaseSettle();
    const done = await confirming;
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.status, 'finalized');
    assert.equal(stack.settleCalls.length, 2, 'settle runs twice by design (authorize + verification)');
    assert.equal(stack.checkout.cancelPreparedForAgent('agent-1', CAIP2), 0, 'no prepared checkout remains');
    // The other order: cancel first, then confirm loses.
    stack.clock.ms += 1_000;
    const res2 = await api(stack.server.port, '/api/x402/prepare', prepareBody(stack));
    assert.equal(res2.status, 200, JSON.stringify(res2.json));
    const checkout2 = res2.json.checkout;
    const signed2 = await buildSignedPayload(stack, checkout2);
    assert.equal(stack.checkout.cancelPreparedForAgent('agent-1', CAIP2), 1, 'the prepared checkout must be cancelled');
    const refused = await stack.checkout.confirm({ checkoutId: checkout2.checkoutId, signedTransaction: signed2 });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 'rejected');
    assert.equal(stack.settleCalls.length, 2, 'the refused confirm must not settle');
    assert.equal(pendingReservations(stack), 0, 'the cancelled checkout must hold no reservation');
  } finally {
    releaseSettle();
    await stack.server.close();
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
console.log(`\nx402-checkout: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
