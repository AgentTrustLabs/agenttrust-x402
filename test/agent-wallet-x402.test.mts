/**
 * Agent Wallet x402 integration tests.
 *
 * Mocks only: no browser, no node, no real transaction. The provider's chain
 * verifier is a fake that returns a finalized transfer for the mock facilitator's
 * simulated transaction hash. Replay protection is the real `ReplayStore`.
 *
 * Two executors are in play, both from existing code:
 *   - `createWalletPaymentExecutor` backs `wallet_request_payment`.
 *   - `createProviderPaymentExecutor` binds a payment to the provider's
 *     exact requirement and is what the x402 client uses.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { authorizeSigningSync } from '../src/pairing/signingBoundary.js';
import { createProviderPaymentExecutor, parseProviderChallenge, AgentWalletX402Client } from '../src/pairing/walletX402Client.js';
import { createX402Provider, ReplayStore } from '../src/x402/provider.js';
import { authorizePayment, buildPaymentRequirements, buildPaymentRequired, preflightPaymentPayload, type ConsumerFacilitator } from '../src/payments/x402.js';
import { mockFacilitator, structuralPayload } from '../src/commerce/simulation.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const RECIPIENT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const OTHER_RECIPIENT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const RESOURCE_URL = 'https://example.com/protected';
const AMOUNT = '1';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── fixtures ────────────────────────────────────────────────────────────────

function makeTestKey(address = SENDER) {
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

async function provisionWallet(mgr: AgenticWalletManager, owner = SENDER, agent = 'agent-1') {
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
  opts: { policy?: 'manual' | 'bounded_auto'; perTx?: bigint | null } = {},
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: opts.perTx ?? null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy: opts.policy ?? 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
}

const simulatedHash = (requirements: { payTo: string; amount: string; asset: string }) => {
  let h = 0n;
  for (const ch of `simulated:${requirements.payTo}:${requirements.amount}:${requirements.asset}`) {
    h = (h * 131n + BigInt(ch.codePointAt(0)!)) % (1n << 256n);
  }
  return h.toString(16).padStart(64, '0');
};

interface StackOpts {
  policy?: 'manual' | 'bounded_auto';
  funded?: boolean;
  perTx?: bigint | null;
  noPermission?: boolean;
}

async function buildStack(opts: StackOpts = {}) {
  const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
  await seedPairing(pairing, SENDER, 'agent-1');
  const permissions = new PermissionManager({ now: () => 1_000_000_000_000 });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }), keyStore: new InMemoryWalletKeyStore(),
    permissions, pairingStore: pairing, now: () => 1_000_000_000_000,
  });
  const p = await provisionWallet(mgr);
  const walletId = (p as any).wallet.walletId as string;
  if (opts.funded !== false) mgr.recordFunding(walletId, 1_000_000n, RECIPIENT);
  if (!opts.noPermission) await grantPermission(permissions, { policy: opts.policy ?? 'bounded_auto', perTx: opts.perTx ?? null });

  const requirements = buildPaymentRequirements({
    payTo: RECIPIENT, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL,
    network: CAIP2, maxTimeoutSeconds: 60,
  });
  const txHash = simulatedHash(requirements);
  const mkChain = (summary: Record<string, unknown>) => ({
    async readTransfer(_h: string) { return summary as never; },
  });
  const goodChain = mkChain({ status: 'finalized', sender: SENDER, sponsor: RECIPIENT, recipient: RECIPIENT, amount: AMOUNT, network: CAIP2, blockHash: 'bb'.repeat(32) });

  const facilitator = mockFacilitator('ok');
  const replay = new ReplayStore();
  const provider = createX402Provider(
    { requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED-CONTENT', url: RESOURCE_URL }, now: () => 1_000_000_000_000 },
    { facilitator, chain: goodChain },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired, replayStore: replay },
  );

  // The wallet executor expects a complete x402 payload; the provider executor
  // wraps its factory output inside `payload`, so it needs the inner body only.
  const providerPayload = async (_reqs: unknown) => ({
    signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } },
  });
  const walletPayload = async (reqs: unknown) => ({
    x402Version: 2, accepted: reqs,
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
  });

  const providerExecutor = createProviderPaymentExecutor({
    permissions, facilitator,
    createPaymentPayload: providerPayload as never,
    nowSeconds: () => 1_000_000_100,
  });
  const walletExecutor = createWalletPaymentExecutor({
    permissions, facilitator,
    createPaymentPayload: walletPayload as never,
    nowSeconds: () => 1_000_000_100,
  });
  const skills = new WalletSkills({ wallets: mgr, permissions, payments: walletExecutor });
  const client = new AgentWalletX402Client({ skills, executor: providerExecutor, requestIdFactory: () => 'req-1' });

  return { pairing, permissions, mgr, skills, client, provider, replay, facilitator, txHash, requirements, mkChain };
}

const ctx = () => ({ agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2 });
const bodyOf = (o: unknown) => (o as { body: Record<string, unknown> }).body;

// ── 1. parsing + 402 ────────────────────────────────────────────────────────

test('01. provider challenge parses into requirement + resource binding', async () => {
  const s = await buildStack();
  const parsed = parseProviderChallenge(s.provider.challenge());
  ok(parsed !== null, 'parsed');
  eq(parsed!.resourceUrl, RESOURCE_URL, 'resource url');
  eq(parsed!.requirements.payTo, RECIPIENT, 'payTo');
  eq(parsed!.requirements.amount, AMOUNT, 'amount');
  eq(parsed!.requirements.network, CAIP2, 'network');
});

test('02. malformed challenge is rejected', () => {
  eq(parseProviderChallenge(null), null, 'null');
  eq(parseProviderChallenge({}), null, 'empty');
  eq(parseProviderChallenge({ x402Version: 1 }), null, 'wrong version');
  eq(parseProviderChallenge({ x402Version: 2, resource: { url: RESOURCE_URL }, accepts: [] }), null, 'empty accepts');
  eq(parseProviderChallenge({ x402Version: 2, resource: { url: RESOURCE_URL }, accepts: [{ scheme: 'nope' }] }), null, 'bad scheme');
});

test('02b. challenge demanding more than the ceiling does not parse', async () => {
  const over = parseProviderChallenge({
    x402Version: 2,
    resource: { url: RESOURCE_URL },
    accepts: [{ scheme: 'exact', network: CAIP2, amount: '2', payTo: RECIPIENT, asset: 'CCD' }],
  });
  eq(over, null, 'above the ceiling');
  const at = parseProviderChallenge({
    x402Version: 2,
    resource: { url: RESOURCE_URL },
    accepts: [{ scheme: 'exact', network: CAIP2, amount: '1', payTo: RECIPIENT, asset: 'CCD' }],
  });
  ok(at !== null, 'at the ceiling parses');
  eq(at!.requirements.amount, '1', 'amount');
  const raised = parseProviderChallenge(
    {
      x402Version: 2,
      resource: { url: RESOURCE_URL },
      accepts: [{ scheme: 'exact', network: CAIP2, amount: '500', payTo: RECIPIENT, asset: 'CCD' }],
    },
    500n,
  );
  ok(raised !== null, 'explicit ceiling override parses');
});

test('03. provider returns HTTP 402 with a valid requirement', async () => {
  const s = await buildStack();
  const outcome = s.provider.handleUnpaid();
  eq(outcome.status, 402, '402');
  ok(parseProviderChallenge(outcome.body) !== null, 'parseable');
});

// ── 2. valid flows ──────────────────────────────────────────────────────────

test('04. valid bounded-auto flow returns the protected resource', async () => {
  const s = await buildStack();
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 200, '200');
  eq((bodyOf(outcome).resource as { body: string }).body, 'PROTECTED-CONTENT', 'resource returned');
  eq((outcome as { transaction: string }).transaction, s.txHash, 'tx hash');
});

test('05. manual approval-required flow returns approval_required', async () => {
  const s = await buildStack({ policy: 'manual' });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'approval_required', 'approval required');
});

test('06. owner approval then payment succeeds', async () => {
  const s = await buildStack({ policy: 'manual' });
  const req = await s.skills.invoke(ctx(), 'wallet_request_approval', { recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1' });
  eq(req.ok, true, 'approval requested');
  const approvalId = (req as { data: { approvalId: string } }).data.approvalId;

  const { signer, accountInfo } = makeTestKey();
  const challenge = s.permissions.issueChallenge({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, action: 'approve' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const ap = await s.permissions.approveApproval({
    approvalId, walletAddress: SENDER, agentId: 'agent-1', network: CAIP2,
    recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1', challenge, signature, accountInfo: accountInfo as never,
  });
  eq(ap.ok, true, 'approved');
  const token = (ap as { token: string }).token;

  const pay = await s.skills.invoke(ctx(), 'wallet_request_payment', {
    recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1', approvalToken: token,
  });
  eq(pay.ok, true, 'payment settles (simulated) through the wallet executor');
  eq((pay as { data: { state: string } }).data.state, 'simulated', 'simulated settle is never reported as executed');

  // provider verifies the same bound payload independently
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const payload = {
    x402Version: 2, accepted: parsed.requirements,
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
    resource: { url: parsed.resourceUrl }, requestId: 'req-manual',
  };
  const outcome = await s.provider.handlePayment(JSON.stringify(payload));
  eq(outcome.status, 200, 'provider 200 after independent verification');
});

// ── 3. binding / tampering ──────────────────────────────────────────────────

test('07. approval parameter tampering is rejected', async () => {
  const s = await buildStack({ policy: 'manual' });
  const req = await s.skills.invoke(ctx(), 'wallet_request_approval', { recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1' });
  const approvalId = (req as { data: { approvalId: string } }).data.approvalId;

  const { signer, accountInfo } = makeTestKey();
  const challenge = s.permissions.issueChallenge({ walletAddress: SENDER, agentId: 'agent-1', network: CAIP2, action: 'approve' });
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, signer as never);
  const ap = await s.permissions.approveApproval({
    approvalId, walletAddress: SENDER, agentId: 'agent-1', network: CAIP2,
    recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1', challenge, signature, accountInfo: accountInfo as never,
  });
  const token = (ap as { token: string }).token;

  const tampered = await s.skills.invoke(ctx(), 'wallet_request_payment', {
    recipient: RECIPIENT, amountMicroCcd: '999', context: 'c1', approvalToken: token,
  });
  eq(tampered.ok, false, 'tampered rejected');
  eq((tampered as { code: string }).code, 'approval_param_mismatch', 'code');
});

test('08. wrong recipient / amount / resource binding is rejected by the provider', async () => {
  const s = await buildStack();
  const parsed = parseProviderChallenge(s.provider.challenge())!;

  const badRecipient = {
    x402Version: 2, accepted: { ...parsed.requirements, payTo: OTHER_RECIPIENT },
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
    resource: { url: parsed.resourceUrl }, requestId: 'req-x',
  };
  const r1 = await s.provider.handlePayment(JSON.stringify(badRecipient));
  eq(r1.status, 402, 'wrong recipient rejected');

  const badResource = {
    x402Version: 2, accepted: parsed.requirements,
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
    resource: { url: 'https://evil.example.com/x' }, requestId: 'req-y',
  };
  const r2 = await s.provider.handlePayment(JSON.stringify(badResource));
  eq(r2.status, 400, 'binding rejected');
  eq((r2 as { reason: string }).reason, 'binding', 'reason');
});

test('09. wrong wallet / agent / owner / network is rejected', async () => {
  const s = await buildStack();
  const r1 = await s.client.requestAccess(s.provider, { agentId: 'agent-2', ownerWalletAddress: SENDER, network: CAIP2 });
  eq(r1.status, 402, 'no wallet for agent-2');
  const r2 = await s.client.requestAccess(s.provider, { agentId: 'agent-1', ownerWalletAddress: OTHER_OWNER, network: CAIP2 });
  eq(r2.status, 402, 'no wallet for other owner');
  // and the skill layer refuses the same contexts outright
  const s1 = await s.skills.invoke({ agentId: 'agent-2', ownerWalletAddress: SENDER, network: CAIP2 }, 'wallet_get_status', {});
  eq((s1 as { code: string }).code, 'no_wallet', 'skill no_wallet');
});

// ── 4. unfunded / inactive ──────────────────────────────────────────────────

test('10. unfunded (locally provisioned only) wallet is rejected', async () => {
  const s = await buildStack({ funded: false });
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'wallet_not_funded', 'code');
  eq(bodyOf(outcome).accountAddressPresent, false, 'stored-address flag');
});

// ── 5. permissions ──────────────────────────────────────────────────────────

test('11. disabled permissions reject and never call the facilitator', async () => {
  const s = await buildStack({ noPermission: true });
  const before = s.facilitator.calls.length;
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'no_permission', 'code');
  eq(s.facilitator.calls.length, before, 'no facilitator call');
});

test('12. revoked permission rejects and never reaches the facilitator', async () => {
  const s = await buildStack();
  s.permissions.revokePermission(SENDER, 'agent-1', CAIP2);
  const before = s.facilitator.calls.length;
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'permission_revoked', 'code');
  eq(s.facilitator.calls.length, before, 'no facilitator call');
});

test('13. spending-limit rejection never reaches the facilitator', async () => {
  const s = await buildStack({ perTx: 0n });
  const before = s.facilitator.calls.length;
  const outcome = await s.client.requestAccess(s.provider, ctx());
  eq(outcome.status, 402, '402');
  eq(bodyOf(outcome).error, 'per_tx_limit_exceeded', 'code');
  eq(s.facilitator.calls.length, before, 'no facilitator call');
});

// ── 6. replay ────────────────────────────────────────────────────────────────

const proofPayload = (requirements: unknown, url: string, requestId: string) => JSON.stringify({
  x402Version: 2, accepted: requirements,
  payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
  resource: { url }, requestId,
});

test('14. replay against the same request is refused', async () => {
  const s = await buildStack();
  const first = await s.client.requestAccess(s.provider, ctx());
  eq(first.status, 200, 'first 200');
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const replay = await s.provider.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-1'));
  eq(replay.status, 409, 'replay refused');
  eq((replay as { reason: string }).reason, 'replay', 'reason');
});

test('15. replay of the same transaction against a different request is refused', async () => {
  const s = await buildStack();
  await s.client.requestAccess(s.provider, ctx());
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const replay = await s.provider.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-other'));
  eq(replay.status, 409, 'same tx hash, different request refused');
});

test('16. concurrent duplicate payments: exactly one unlocks the resource', async () => {
  const s = await buildStack();
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const p = proofPayload(parsed.requirements, parsed.resourceUrl, 'req-concurrent');
  const [a, b] = await Promise.all([
    s.provider.handlePayment(p),
    s.provider.handlePayment(p),
  ]);
  const success = [a.status, b.status].filter((x) => x === 200).length;
  eq(success, 1, 'exactly one success');
  const others = [a.status, b.status].filter((x) => x !== 200);
  eq(others.length, 1, 'one rejected');
  eq(others[0], 409, 'rejected as replay');
});

// ── 7. provider verification ────────────────────────────────────────────────

test('17. finalized but failed transaction is rejected', async () => {
  const s = await buildStack();
  const badProvider = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('ok'), chain: s.mkChain({ status: 'finalized', failed: true, recipient: RECIPIENT, amount: AMOUNT, network: CAIP2 }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const parsed = parseProviderChallenge(badProvider.challenge())!;
  const outcome = await badProvider.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-bad'));
  eq(outcome.status, 402, 'rejected');
  eq((outcome as { reason: string }).reason, 'chain_mismatch', 'reason');
  notOk('resource' in bodyOf(outcome), 'no resource released');
});

test('18. unfinalized transaction is rejected', async () => {
  const s = await buildStack();
  const pendingProvider = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('ok'), chain: s.mkChain({ status: 'pending', recipient: RECIPIENT, amount: AMOUNT, network: CAIP2 }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const parsed = parseProviderChallenge(pendingProvider.challenge())!;
  const outcome = await pendingProvider.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-pending'));
  eq(outcome.status, 402, 'not finalized');
  eq((outcome as { reason: string }).reason, 'not_finalized', 'reason');
});

test('19. on-chain amount / recipient mismatch is rejected', async () => {
  const s = await buildStack();
  const wrongAmount = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('ok'), chain: s.mkChain({ status: 'finalized', recipient: RECIPIENT, amount: '999', network: CAIP2 }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const parsed = parseProviderChallenge(wrongAmount.challenge())!;
  const r1 = await wrongAmount.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-amt'));
  eq(r1.status, 402, 'amount mismatch');
  eq((r1 as { reason: string }).reason, 'chain_mismatch', 'reason');

  const wrongRecipient = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('ok'), chain: s.mkChain({ status: 'finalized', recipient: OTHER_RECIPIENT, amount: AMOUNT, network: CAIP2 }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const p2 = parseProviderChallenge(wrongRecipient.challenge())!;
  const r2 = await wrongRecipient.handlePayment(proofPayload(p2.requirements, p2.resourceUrl, 'req-rcpt'));
  eq(r2.status, 402, 'recipient mismatch');
});

test('20. chain unavailable fails closed with 503 and releases nothing', async () => {
  const s = await buildStack();
  const unavailable = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('ok'), chain: s.mkChain({ status: 'unavailable' }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const parsed = parseProviderChallenge(unavailable.challenge())!;
  const outcome = await unavailable.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-unavail'));
  eq(outcome.status, 503, 'unavailable');
  eq((outcome as { reason: string }).reason, 'verification_unavailable', 'reason');
  notOk('resource' in bodyOf(outcome), 'no resource');
});

test('21. ambiguous settlement does not unlock the resource', async () => {
  const s = await buildStack();
  // facilitator reports success but returns no hash → provider refuses to release
  const noHash = createX402Provider(
    { requirements: s.requirements, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED' }, now: () => 1_000_000_000_000 },
    { facilitator: mockFacilitator('settle-nohash'), chain: s.mkChain({ status: 'finalized', recipient: RECIPIENT, amount: AMOUNT, network: CAIP2 }) },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const parsed = parseProviderChallenge(noHash.challenge())!;
  const outcome = await noHash.handlePayment(proofPayload(parsed.requirements, parsed.resourceUrl, 'req-nohash'));
  eq(outcome.status, 402, 'not released');
  eq((outcome as { reason: string }).reason, 'settle', 'reason');
  notOk('resource' in bodyOf(outcome), 'no resource');
});

// ── 8. resource release boundary ───────────────────────────────────────────

test('22. protected resource is never present on a non-200 outcome', async () => {
  const s = await buildStack({ funded: false });
  const failed = await s.client.requestAccess(s.provider, ctx());
  notOk(failed.status === 200, 'not 200');
  notOk('resource' in bodyOf(failed), 'no resource on failure');

  const s2 = await buildStack();
  const success = await s2.client.requestAccess(s2.provider, ctx());
  eq(success.status, 200, '200 on success');
  eq((bodyOf(success).resource as { body: string }).body, 'PROTECTED-CONTENT', 'has resource');
});

// ── 9. no leakage ──────────────────────────────────────────────────────────

test('23. no private key or signing material in any outcome or skill result', async () => {
  const s = await buildStack();
  const outcome = await s.client.requestAccess(s.provider, ctx());
  const status = await s.skills.invoke(ctx(), 'wallet_get_status', {});
  const perms = await s.skills.invoke(ctx(), 'wallet_get_permissions', {});
  for (const blob of [JSON.stringify(outcome), JSON.stringify(status), JSON.stringify(perms)]) {
    notOk(/privateKey|privateKeyDer|seedPhrase|mnemonic|signKey|-----BEGIN/i.test(blob), 'no key material');
  }
});


// ── 10. skills-executor finality ───────────────────────────────────────────

test('24. simulated settle grants with a simulated reason, never a final settled reason', async () => {
  const s = await buildStack();
  const payload = {
    x402Version: 2, accepted: s.requirements,
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
  };
  const d = await authorizePayment({
    facilitator: mockFacilitator('ok'),
    paymentPayload: payload,
    requirements: s.requirements,
    settle: true,
    nowSeconds: 1_000_000_100,
  });
  eq(d.granted, true, 'simulated settle grants the settle step');
  eq(d.reason, 'settled_simulated', 'simulated reason is explicit');
  eq(d.simulated, true, 'decision marks simulated');
  eq(d.receipt!.simulated, true, 'receipt is marked simulated');
});

test('25. live settle keeps the settled reason', async () => {
  const s = await buildStack();
  const txHash = 'b'.repeat(64);
  const live: ConsumerFacilitator = {
    async getSupported() { return { kinds: [] }; },
    async verify() { return { isValid: true, payer: SENDER }; },
    async settle() { return { success: true, transaction: txHash, network: CAIP2, payer: SENDER }; },
  };
  const payload = {
    x402Version: 2, accepted: s.requirements,
    payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
  };
  const d = await authorizePayment({
    facilitator: live,
    paymentPayload: payload,
    requirements: s.requirements,
    settle: true,
    nowSeconds: 1_000_000_100,
  });
  eq(d.granted, true, 'live settle grants');
  eq(d.reason, 'settled', 'live reason stays settled');
  eq(d.simulated, false, 'decision marks live');
  eq(d.receipt!.simulated, undefined, 'live receipt is not simulated');
});

test('26. wallet executor with a finalized chain read reports executed', async () => {
  const s = await buildStack();
  const txHash = 'b'.repeat(64);
  const live: ConsumerFacilitator = {
    async getSupported() { return { kinds: [] }; },
    async verify() { return { isValid: true, payer: SENDER }; },
    async settle() { return { success: true, transaction: txHash, network: CAIP2, payer: SENDER }; },
  };
  const payments = createWalletPaymentExecutor({
    permissions: s.permissions,
    facilitator: live,
    chain: s.mkChain({ status: 'finalized', recipient: RECIPIENT, amount: AMOUNT, network: CAIP2, blockHash: 'c'.repeat(64) }),
    createPaymentPayload: async (reqs: unknown) => ({
      x402Version: 2, accepted: reqs,
      payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
    }) as never,
    nowSeconds: () => 1_000_000_100,
  });
  const skills = new WalletSkills({ wallets: s.mgr, permissions: s.permissions, payments });
  const r = await skills.invoke(ctx(), 'wallet_request_payment', { recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c' });
  eq(r.ok, true, 'skill ran');
  const d = (r as { data: any }).data;
  eq(d.state, 'executed', 'finalized matching transfer executes');
  eq(d.receipt.transaction, txHash, 'receipt hash');
});

// ── 9. reservation before signing ────────────────────────────────────────

const walletExecuteArgs = {
  ownerWalletAddress: SENDER, agentId: 'agent-1', network: CAIP2,
  recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c',
};

function pendingOrRetainedCount(s: Awaited<ReturnType<typeof buildStack>>): number {
  const p = s.permissions.getPermission(SENDER, 'agent-1', CAIP2);
  if (!p) return -1;
  return [...p.reservations.values()].filter((r) => r.status === 'pending' || r.status === 'retained').length;
}

test('27. refused payment never reaches the signing factory', async () => {
  const s = await buildStack({ perTx: 0n });
  let factoryCalls = 0;
  const executor = createWalletPaymentExecutor({
    permissions: s.permissions, facilitator: s.facilitator,
    createPaymentPayload: async () => { factoryCalls++; return {}; },
    nowSeconds: () => 1_000_000_100,
  });
  const before = s.facilitator.calls.length;
  const r = await executor.execute(walletExecuteArgs);
  eq(r.ok, false, 'refused');
  ok(String(r.reason).includes('permission:'), 'permission reason');
  eq(factoryCalls, 0, 'factory never called: no signature exists for a refused payment');
  eq(s.facilitator.calls.length, before, 'no facilitator call');
  eq(pendingOrRetainedCount(s), 0, 'no reservation held');
});

test('28. signing failure releases the reservation', async () => {
  const s = await buildStack();
  const executor = createWalletPaymentExecutor({
    permissions: s.permissions, facilitator: s.facilitator,
    createPaymentPayload: async () => { throw new Error('signing unavailable'); },
    nowSeconds: () => 1_000_000_100,
  });
  const r = await executor.execute(walletExecuteArgs);
  eq(r.ok, false, 'refused');
  ok(String(r.reason).startsWith('payload: '), 'reason');
  eq(pendingOrRetainedCount(s), 0, 'reservation released on build failure');
});

test('29. reservation is made before signing and threaded to the factory', async () => {
  const s = await buildStack();
  let seenIdentity: { reservationId?: string } | null = null;
  let reservationPendingAtSignTime = false;
  const executor = createWalletPaymentExecutor({
    permissions: s.permissions, facilitator: s.facilitator,
    createPaymentPayload: async (reqs, identity) => {
      seenIdentity = identity as { reservationId?: string };
      const p = s.permissions.getPermission(SENDER, 'agent-1', CAIP2)!;
      const r = identity.reservationId ? p.reservations.get(identity.reservationId) : undefined;
      reservationPendingAtSignTime = r?.status === 'pending';
      return {
        x402Version: 2, accepted: reqs,
        payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
      };
    },
    nowSeconds: () => 1_000_000_100,
  });
  const r = await executor.execute(walletExecuteArgs);
  eq(r.ok, true, 'paid');
  ok(seenIdentity !== null && typeof seenIdentity.reservationId === 'string', 'reservationId threaded to the factory');
  eq(reservationPendingAtSignTime, true, 'reservation already pending when the factory runs');
});

test('30. factory refusal releases the reservation', async () => {
  const s = await buildStack();
  const executor = createWalletPaymentExecutor({
    permissions: s.permissions, facilitator: s.facilitator,
    createPaymentPayload: async () => ({ ok: false, reason: 'wallet_not_payment_ready: funded' }),
    nowSeconds: () => 1_000_000_100,
  });
  const r = await executor.execute(walletExecuteArgs);
  eq(r.ok, false, 'refused');
  eq(r.reason, 'wallet_not_payment_ready: funded', 'factory reason surfaces');
  eq(pendingOrRetainedCount(s), 0, 'reservation released on factory refusal');
});

// ── 4. pairing launcher payload wiring ──────────────────────────────────────
// The pairing launcher wires the provider executor's factory to the
// structural double. The executor wraps the factory result inside
// `payload`, so the factory must return the inner body — handing it the
// whole envelope nests it one level too deep and mock verify reads
// `payload.payload.signedTransaction` as undefined
// (`invalid_transaction_format`). These tests drive the executor
// directly with a real clock (the structural double stamps a real
// expiry, while this file's stack runs on a fixed fake clock), and
// assert on the exact payload the verifier receives.

test('31. launcher wiring: structural inner body reaches the verifier intact', async () => {
  const s = await buildStack();
  const seen: unknown[] = [];
  const inner = mockFacilitator('ok');
  const recording = {
    ...inner,
    async verify(payload: unknown, requirements: unknown) {
      seen.push(payload);
      return inner.verify(payload as never, requirements as never);
    },
  };
  const executor = createProviderPaymentExecutor({
    permissions: s.permissions,
    facilitator: recording as never,
    createPaymentPayload: (async (requirements: unknown) => structuralPayload(requirements as never).payload) as never,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  });
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const result = await executor.execute({
    ctx: ctx(), requirement: parsed.requirements, resourceUrl: parsed.resourceUrl, requestId: 'req-launcher',
  });
  eq(result.ok, true, 'launcher wiring executes');
  ok(seen.length > 0, 'verify was called');
  const verified = seen[0] as { payload?: { signedTransaction?: { version?: unknown; header?: { sender?: unknown } } } };
  const signed = verified.payload?.signedTransaction;
  ok(signed !== undefined, 'verifier receives signedTransaction at payload.payload');
  eq(signed?.version, 1, 'signed transaction version 1');
  eq(signed?.header?.sender, '', 'structural payload names no sender');
});

test('32. full-envelope factory fails at mock verify (pre-fix wiring)', async () => {
  const s = await buildStack();
  const executor = createProviderPaymentExecutor({
    permissions: s.permissions,
    facilitator: s.facilitator,
    createPaymentPayload: (async (requirements: unknown) => structuralPayload(requirements as never)) as never,
    nowSeconds: () => Math.floor(Date.now() / 1000),
  });
  const parsed = parseProviderChallenge(s.provider.challenge())!;
  const result = await executor.execute({
    ctx: ctx(), requirement: parsed.requirements, resourceUrl: parsed.resourceUrl, requestId: 'req-envelope',
  });
  eq(result.ok, false, 'envelope wiring refused');
  ok(String(result.reason).includes('invalid_transaction_format'), 'mock verify rejects the nested envelope');
});

// ── runner ───────────────────────────────────────────────────────────────────
// ── R-01.16: skills-executor policy gate ─────────────────────────────────

test('33. skills executor authorize refusal never reaches the factory and reserves nothing', async () => {
  const s = await buildStack({ perTx: BigInt(AMOUNT) });
  let factoryCalls = 0;
  const countingFactory = (async (requirements: unknown, identity: unknown) => {
    factoryCalls++;
    return {
      x402Version: 2, accepted: requirements,
      payload: { signedTransaction: { version: 1, header: { sender: SENDER, expiry: 1_000_000_500 } } },
    };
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
  const gated = createWalletPaymentExecutor({
    permissions: s.permissions,
    facilitator: s.facilitator,
    createPaymentPayload: countingFactory,
    nowSeconds: () => 1_000_000_100,
    authorize: (a) => {
      const auth = authorizeSigningSync({
        policy: denyPolicy as never,
        request: {
          agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize',
          resource: 'wallet_request_payment', network: a.network,
          amountMicroCcd: a.amountMicroCcd, recipient: a.recipient,
        },
      });
      if (!auth.ok) return { ok: false as const, reason: `policy_${auth.error}:${auth.reason}` };
      return auth.decision.result === 'ALLOW'
        ? { ok: true as const }
        : { ok: false as const, reason: `policy_${auth.decision.result.toLowerCase()}:${auth.decision.reasonCode}` };
    },
  });
  const args = {
    ownerWalletAddress: SENDER, agentId: 'agent-1', network: CAIP2,
    recipient: RECIPIENT, amountMicroCcd: AMOUNT, context: 'c1',
  };
  const refused = await gated.execute(args);
  eq(refused.ok, false, 'refused');
  ok((refused as { reason: string }).reason.startsWith('policy_policy_denied'), 'policy reason: ' + (refused as { reason: string }).reason);
  eq(factoryCalls, 0, 'the factory was never called');
  // No reservation leaked: the same amount still fits the perTx limit.
  const allowPolicy = {
    isAvailable: () => true,
    decide: (req: Record<string, unknown>) => ({
      decisionId: 'dec_allow_1', result: 'ALLOW', policyId: null, policyVersion: null,
      agentId: req.agentId as string, runtimeId: null, action: req.action as string,
      resource: req.resource as string, network: req.network as string,
      amountMicroCcd: null, recipient: null, reasonCode: 'allowed',
      approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    }),
  };
  const allowed = createWalletPaymentExecutor({
    permissions: s.permissions,
    facilitator: s.facilitator,
    createPaymentPayload: countingFactory,
    nowSeconds: () => 1_000_000_100,
    authorize: (a) => {
      const auth = authorizeSigningSync({
        policy: allowPolicy as never,
        request: {
          agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize',
          resource: 'wallet_request_payment', network: a.network,
          amountMicroCcd: a.amountMicroCcd, recipient: a.recipient,
        },
      });
      if (!auth.ok) return { ok: false as const, reason: `policy_${auth.error}:${auth.reason}` };
      return { ok: true as const };
    },
  });
  const second = await allowed.execute(args);
  eq(second.ok, true, 'second payment still fits the limit (no leaked reservation): ' + JSON.stringify(second));
  eq(factoryCalls, 1, 'the factory was called exactly once (the allowed payment)');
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
console.log(`\nagent-wallet-x402: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
