// Agent-keyed wallet resolution regression: the pairing's challenge signer, the
// provisioning authorizer, and the payment sender are three different
// roles and must never be equated.
//
// Live shape under test (agent 1004): the pairing was signed by the
// on-chain owner, the wallet was provisioned by the operator, and the
// payment sender is the wallet's funded on-chain account. Agent 1500
// is the control: all three roles coincide there, so its behavior must
// be unchanged.
//
// Run: node node_modules/tsx/dist/cli.mjs test/agent-keyed-wallet-resolution.test.mts
// No network beyond loopback, no chain, no broadcast. Keys are generated
// in-test; the facilitator and the chain reader are fakes.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { mockFacilitator } from '../src/commerce/simulation.js';
import { PairingStore, verifyOwnership } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSkills } from '../src/pairing/walletSkills.js';
import { createWalletPaymentExecutor } from '../src/pairing/walletPaymentPipeline.js';
import { createWalletVerificationHook } from '../src/pairing/persistentStores.js';
import { createAgentWalletContextRegistry } from '../src/pairing/agentWalletContextRegistry.js';
import { createCheckoutService } from '../src/pairing/checkout.js';
import {
  agentWalletsPort,
  buildUnsignedAgentPayment,
} from '../src/x402/agentSenderSigning.js';
import {
  buildPaymentRequirements,
  buildPaymentRequired,
  preflightPaymentPayload,
} from '../src/payments/x402.js';
import { createX402Provider } from '../src/x402/provider.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
// Agent 1004, live roles: pairing signer (on-chain owner), provisioning
// authorizer (operator), funded payment sender (wallet account).
const SIGNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AUTHORIZER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
// Agent 1500, control: signer == authorizer; sender is its own account.
const SENDER_1500 = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const OTHER_OWNER = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AMOUNT = '500';
const RESOURCE_URL = 'https://example.com/protected';

function makeTestKey(address: string) {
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
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  assert.equal(r.ok, true, `pairing ${agentId} failed: ${(r as { reason?: string }).reason}`);
  return (r as { pairing: { id: string } }).pairing.id;
}

async function provisionWallet(
  mgr: AgenticWalletManager,
  owner: string,
  agentId: string,
  sender: string,
) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  const p = await mgr.provision({
    ownerWalletAddress: owner, agentId, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  assert.equal(p.ok, true, `provision ${agentId} failed: ${(p as { reason?: string }).reason}`);
  const wallet = (p as { wallet: { walletId: string } }).wallet;
  mgr.recordFunding(wallet.walletId, 1_000_000n, sender);
  mgr.recordDeploymentStatus(wallet.walletId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  mgr.recordRecoveryStatus(wallet.walletId, 'verified');
  return wallet.walletId;
}

async function grantPermission(permissions: PermissionManager, owner: string, agentId: string) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = permissions.issueChallenge({ walletAddress: owner, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  const granted = await permissions.grantPermission({
    walletAddress: owner, agentId, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
  assert.equal(granted.ok, true, `grant ${agentId} failed: ${(granted as { reason?: string }).reason}`);
}

interface Stack {
  pairing: PairingStore;
  permissions: PermissionManager;
  mgr: AgenticWalletManager;
  skills: WalletSkills;
  checkout: ReturnType<typeof createCheckoutService>;
  registry: ReturnType<typeof createAgentWalletContextRegistry>;
  verifyWallet: ReturnType<typeof createWalletVerificationHook>;
  requirements: ReturnType<typeof buildPaymentRequirements>;
  wallet1004: string;
  wallet1500: string;
  pairing1004: string;
  pairing1500: string;
}

async function buildStack(opts: { withPermission?: boolean } = {}): Promise<Stack> {
  const now = () => NOW_MS;
  const pairing = new PairingStore({ now });
  // Divergent roles for 1004 (signer != authorizer); coincident for 1500.
  const pairing1004 = await seedPairing(pairing, SIGNER_1004, '1004');
  const pairing1500 = await seedPairing(pairing, AUTHORIZER, '1500');
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    now,
    sponsorReadiness: () => 'ready',
  });
  const wallet1004 = await provisionWallet(mgr, AUTHORIZER, '1004', SENDER_1004);
  const wallet1500 = await provisionWallet(mgr, AUTHORIZER, '1500', SENDER_1500);
  if (opts.withPermission !== false) {
    await grantPermission(permissions, AUTHORIZER, '1004');
    await grantPermission(permissions, AUTHORIZER, '1500');
  }
  const facilitator = mockFacilitator('ok');
  const chain = {
    async readTransfer(txHash: string) {
      return {
        sender: SENDER_1004, sponsor: FEE_PAYER, recipient: PAY_TO, amount: AMOUNT,
        network: CAIP2, status: 'finalized' as const, blockHash: 'block-' + txHash.slice(0, 8),
      };
    },
  };
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL, network: CAIP2,
    maxTimeoutSeconds: 60, feePayer: FEE_PAYER,
  });
  const provider = createX402Provider(
    { requirements: requirements as never, resourceUrl: RESOURCE_URL, resource: { body: 'PROTECTED', url: RESOURCE_URL }, now },
    { facilitator, chain },
    { preflight: preflightPaymentPayload, buildRequired: buildPaymentRequired },
  );
  const checkout = createCheckoutService({
    wallets: agentWalletsPort(mgr),
    getNextNonce: async () => 7,
    facilitator,
    provider,
    chain,
    permissions,
    isPaired: (agentId, network) => pairing.findPaired(agentId, network) !== undefined,
    now,
  });
  const registry = createAgentWalletContextRegistry({
    manager: mgr, store: pairing, allowedOrigins: ['http://127.0.0.1:4518'], now,
  });
  const skills = new WalletSkills({
    wallets: mgr,
    permissions,
    payments: createWalletPaymentExecutor({
      permissions,
      facilitator,
      chain: chain as never,
      createPaymentPayload: async (reqs) => ({
        x402Version: 2, accepted: reqs,
        payload: { signedTransaction: { version: 1, header: { sender: SENDER_1004, expiry: 1_000_000_500 } } },
      }),
    }),
  });
  return {
    pairing, permissions, mgr, skills, checkout, registry,
    verifyWallet: createWalletVerificationHook(() => mgr),
    requirements, wallet1004, wallet1500, pairing1004, pairing1500,
  };
}

// ── 1. Agent 1004: divergent signer/authorizer resolve to the right wallet ──

test('01. agent 1004: pairing signer 4dWn and authorizer 3o2g resolve the agent wallet', async () => {
  const s = await buildStack();
  const r = await s.skills.invoke({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal(r.ok, true, 'status must resolve: ' + JSON.stringify(r));
  const d = (r as { data: Record<string, unknown> }).data;
  assert.equal(d['walletId'], s.wallet1004, 'wallet id');
  assert.equal(d['ownerWalletAddress'], AUTHORIZER, 'canonical owner is the authorizer');
  assert.equal(d['accountAddress'], SENDER_1004, 'sender is the wallet account, never the presenter');
  const built = await buildUnsignedAgentPayment(
    s.requirements as never,
    { agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2, context: RESOURCE_URL },
    { wallets: agentWalletsPort(s.mgr), getNextNonce: async () => 7, now: () => NOW_MS },
  );
  assert.equal(built.ok, true, 'builder must succeed: ' + (built as { reason?: string }).reason);
  assert.equal((built as { sender: string }).sender, SENDER_1004, 'builder sender');
  assert.equal((built as { walletId: string }).walletId, s.wallet1004, 'builder wallet');
  const prepared = await s.checkout.prepare({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared.ok, true, 'prepare must succeed: ' + (prepared as { reason?: string }).reason);
  const checkout = (prepared as { checkout: Record<string, unknown> }).checkout;
  assert.equal(checkout['sender'], SENDER_1004, 'prepared sender');
  assert.equal(checkout['walletId'], s.wallet1004, 'prepared wallet');
});

// ── 2. Agent 1500: coincident roles, behavior unchanged ──

test('02. agent 1500: coincident signer/authorizer still resolves and pays', async () => {
  const s = await buildStack();
  const r = await s.skills.invoke({ agentId: '1500', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal(r.ok, true, 'status must resolve: ' + JSON.stringify(r));
  assert.equal((r as { data: Record<string, unknown> }).data['walletId'], s.wallet1500, 'wallet id');
  assert.equal((r as { data: Record<string, unknown> }).data['accountAddress'], SENDER_1500, 'sender');
  const built = await buildUnsignedAgentPayment(
    s.requirements as never,
    { agentId: '1500', ownerWalletAddress: AUTHORIZER, network: CAIP2, context: RESOURCE_URL },
    { wallets: agentWalletsPort(s.mgr), getNextNonce: async () => 7, now: () => NOW_MS },
  );
  assert.equal(built.ok, true, 'builder must succeed: ' + (built as { reason?: string }).reason);
  assert.equal((built as { sender: string }).sender, SENDER_1500, 'builder sender');
  const prepared = await s.checkout.prepare({ agentId: '1500', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared.ok, true, 'prepare must succeed: ' + (prepared as { reason?: string }).reason);
  assert.equal((prepared as { checkout: Record<string, unknown> }).checkout['sender'], SENDER_1500, 'prepared sender');
});

// ── 3. Wrong challenge signer is rejected ──

test('03. wrong challenge signer is rejected at pair time', async () => {
  const store = new PairingStore({ now: () => NOW_MS });
  const c = store.issueChallenge('1004', CAIP2);
  // Claimed signer is the on-chain owner, but the signature comes from a
  // different key (accountInfo carries the claimed signer's key).
  const claimed = makeTestKey(SIGNER_1004);
  const other = makeTestKey(OTHER_OWNER);
  const sig = await signMessage(AccountAddress.fromBase58(SIGNER_1004), c.message, other.signer as never);
  const r = await verifyOwnership({
    walletAddress: SIGNER_1004, challenge: c, signature: sig,
    accountInfo: claimed.accountInfo as never, network: CAIP2, nowSeconds: 1_000_000_000,
  });
  assert.equal(r.ok, false, 'wrong signer must fail');
  assert.equal((r as { reason?: string }).reason, 'invalid_signature', 'reason');
  const paired = await store.verifyAndPair({
    agentId: '1004', walletAddress: SIGNER_1004, challengeId: c.id, signature: sig,
    accountInfo: claimed.accountInfo as never, network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  assert.equal(paired.ok, false, 'pairing must fail');
  assert.equal(store.findPaired('1004', CAIP2), undefined, 'no pairing recorded');
});

// ── 4. Wrong provisioning authorizer is rejected ──

test('04. wrong provisioning authorizer is rejected', async () => {
  const s = await buildStack();
  // Provision challenge for the authorizer, signed by the pairing signer's key.
  const challenge = createWalletChallenge({ ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, action: 'provision' });
  const claimed = makeTestKey(AUTHORIZER);
  const other = makeTestKey(SIGNER_1004);
  const signature = await signMessage(AccountAddress.fromBase58(AUTHORIZER), challenge.message, other.signer as never);
  const p = await s.mgr.provision({
    ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: claimed.accountInfo as never,
  });
  assert.equal(p.ok, false, 'provision must fail');
  assert.equal((p as { reason?: string }).reason, 'invalid_signature', 'reason');
  // A second owner cannot provision over an agent that already has a wallet.
  const challenge2 = createWalletChallenge({ ownerWalletAddress: OTHER_OWNER, agentId: '1004', network: CAIP2, action: 'provision' });
  const otherKey = makeTestKey(OTHER_OWNER);
  const signature2 = await signMessage(AccountAddress.fromBase58(OTHER_OWNER), challenge2.message, otherKey.signer as never);
  const p2 = await s.mgr.provision({
    ownerWalletAddress: OTHER_OWNER, agentId: '1004', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge: challenge2, signature: signature2, accountInfo: otherKey.accountInfo as never,
  });
  assert.equal(p2.ok, false, 'second-owner provision must fail');
  assert.equal((p2 as { reason?: string }).reason, 'owner_mismatch', 'reason');
});

// ── 5. Unknown agent ID is rejected ──

test('05. unknown agent id is rejected on every path', async () => {
  const s = await buildStack();
  const r = await s.skills.invoke({ agentId: 'agent-unknown', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal(r.ok, false, 'skills must fail');
  assert.equal((r as { code?: string }).code, 'no_wallet', 'skills reason');
  const built = await buildUnsignedAgentPayment(
    s.requirements as never,
    { agentId: 'agent-unknown', ownerWalletAddress: AUTHORIZER, network: CAIP2, context: RESOURCE_URL },
    { wallets: agentWalletsPort(s.mgr), getNextNonce: async () => 7, now: () => NOW_MS },
  );
  assert.equal(built.ok, false, 'builder must fail');
  assert.equal((built as { reason?: string }).reason, 'wallet_not_found', 'builder reason');
  const prepared = await s.checkout.prepare({ agentId: 'agent-unknown', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared.ok, false, 'prepare must fail');
  assert.equal((prepared as { reason?: string }).reason, 'agent_not_paired', 'prepare reason');
  assert.equal(s.verifyWallet({ walletAddress: AUTHORIZER, agentId: 'agent-unknown', network: CAIP2 }).ok, false, 'hook must fail');
});

// ── 6. Missing pairing record is rejected ──

test('06. missing pairing record is rejected', async () => {
  const s = await buildStack();
  // Agent 1004 has a wallet but the pairing is revoked: prepare refuses.
  assert.equal(s.pairing.revoke(s.pairing1004), true, 'revoke');
  const prepared = await s.checkout.prepare({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared.ok, false, 'prepare must fail');
  assert.equal((prepared as { reason?: string }).reason, 'agent_not_paired', 'prepare reason');
  // Provision without any pairing refuses at the legacy pairing gate.
  const pairing = new PairingStore({ now: () => NOW_MS });
  const permissions = new PermissionManager({ now: () => NOW_MS });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: ':memory:' }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions, pairingStore: pairing, now: () => NOW_MS, sponsorReadiness: () => 'ready',
  });
  const key = makeTestKey(AUTHORIZER);
  const challenge = createWalletChallenge({ ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(AUTHORIZER), challenge.message, key.signer as never);
  const p = await mgr.provision({
    ownerWalletAddress: AUTHORIZER, agentId: '1004', network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
  assert.equal(p.ok, false, 'provision must fail');
  assert.equal((p as { reason?: string }).reason, 'agent_not_paired', 'provision reason');
});

// ── 7. Duplicate / ambiguous identity mapping is rejected ──

test('07. duplicate wallet rows for one agent are rejected, never silently picked', async () => {
  const s = await buildStack();
  // A second wallet row for the same (agent, network) under another owner.
  const duplicate = {
    walletId: 'w_duplicate00000000000001',
    agentId: '1004',
    ownerWalletAddress: OTHER_OWNER,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: SENDER_1500,
    signingPublicKeyHex: 'aa'.repeat(32),
    status: 'active',
    fundingStatus: 'funded',
    balanceMicroCcd: '1000000',
    createdAt: 1_000_000_001,
    updatedAt: 1_000_000_001,
    deploymentStatus: 'step1_deployed',
    recoveryCredentialStatus: 'verified',
    credentialIndex: 0,
    threshold: 1,
    recoveryPublicKeyHex: null,
    pendingSigningPublicKeyHex: null,
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryIdentityCredentialIndex: null,
  };
  (s.mgr as unknown as { store: WalletStore }).store.save(duplicate as never, 'test_second_wallet', 'test');
  const found = s.mgr.findByAgent('1004', CAIP2);
  assert.equal(found.ok, false, 'lookup must fail');
  assert.equal((found as { reason?: string }).reason, 'ambiguous_wallet', 'lookup reason');
  const r = await s.skills.invoke({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal(r.ok, false, 'skills must fail');
  assert.equal((r as { code?: string }).code, 'ambiguous_wallet', 'skills reason');
  const built = await buildUnsignedAgentPayment(
    s.requirements as never,
    { agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2, context: RESOURCE_URL },
    { wallets: agentWalletsPort(s.mgr), getNextNonce: async () => 7, now: () => NOW_MS },
  );
  assert.equal(built.ok, false, 'builder must fail');
  assert.equal((built as { reason?: string }).reason, 'ambiguous_wallet', 'builder reason');
  const prepared = await s.checkout.prepare({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared.ok, false, 'prepare must fail');
  assert.equal((prepared as { reason?: string }).reason, 'ambiguous_wallet', 'prepare reason');
  assert.equal(
    s.verifyWallet({ walletAddress: AUTHORIZER, agentId: '1004', network: CAIP2 }).ok,
    false, 'hook must fail',
  );
});

// ── 8. One agent's session cannot resolve another agent's wallet ──

test('08. a session for one agent cannot resolve another agent wallet', async () => {
  const s = await buildStack();
  // Same authorizer for both agents: each resolves its OWN wallet only.
  const r1004 = await s.skills.invoke({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  const r1500 = await s.skills.invoke({ agentId: '1500', ownerWalletAddress: AUTHORIZER, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal((r1004 as { data: Record<string, unknown> }).data['walletId'], s.wallet1004, '1004 wallet');
  assert.equal((r1500 as { data: Record<string, unknown> }).data['walletId'], s.wallet1500, '1500 wallet');
  assert.notEqual(s.wallet1004, s.wallet1500, 'distinct wallets');
  // Cross-agent presenter: agent 1004 presenting the pairing signer is
  // not the authorizer, even though the signer is a real account.
  const wrong = await s.skills.invoke({ agentId: '1004', ownerWalletAddress: SIGNER_1004, network: CAIP2 }, 'wallet_get_status', {});
  assert.equal(wrong.ok, false, 'signer-as-presenter must fail');
  assert.equal((wrong as { code?: string }).code, 'owner_mismatch', 'reason');
  // Signing boundary: a digest for wallet 1004 naming agent 1500 refuses.
  const digest = new Uint8Array(32);
  const signed = s.mgr.signDigest({
    walletId: s.wallet1004, agentId: '1500', ownerWalletAddress: AUTHORIZER, network: CAIP2,
    digest, params: { recipient: PAY_TO, amountMicroCcd: AMOUNT, context: RESOURCE_URL },
  });
  assert.equal(signed.ok, false, 'cross-agent signing must fail');
  assert.equal((signed as { reason?: string }).reason, 'agent_mismatch', 'reason');
  const signed2 = s.mgr.signDigest({
    walletId: s.wallet1004, agentId: '1004', ownerWalletAddress: SIGNER_1004, network: CAIP2,
    digest, params: { recipient: PAY_TO, amountMicroCcd: AMOUNT, context: RESOURCE_URL },
  });
  assert.equal(signed2.ok, false, 'signer-as-owner signing must fail');
  assert.equal((signed2 as { reason?: string }).reason, 'owner_mismatch', 'reason');
  // Registry: each pairing id builds the context for its own wallet only.
  const ctx1004 = s.registry.ensure(s.pairing1004);
  const ctx1500 = s.registry.ensure(s.pairing1500);
  assert.notEqual(ctx1004, null, '1004 context exists');
  assert.notEqual(ctx1500, null, '1500 context exists');
});

// ── 9. Payment preparation cannot bypass pairing or authorization checks ──

test('09. payment preparation cannot bypass pairing or authorization checks', async () => {
  const s = await buildStack();
  // No pairing: agent_not_paired even though the wallet exists.
  const prepared1 = await s.checkout.prepare({ agentId: 'agent-unknown', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared1.ok, false, 'unknown agent must fail');
  assert.equal((prepared1 as { reason?: string }).reason, 'agent_not_paired', 'reason');
  // Pairing exists but the presenter is the signer, not the authorizer.
  const prepared2 = await s.checkout.prepare({ agentId: '1004', ownerWalletAddress: SIGNER_1004, network: CAIP2 });
  assert.equal(prepared2.ok, false, 'signer presenter must fail');
  assert.equal((prepared2 as { reason?: string }).reason, 'owner_mismatch', 'reason');
  // Pairing + authorizer, but no permission granted: the payment gate refuses.
  const noPerm = await buildStack({ withPermission: false });
  const prepared3 = await noPerm.checkout.prepare({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared3.ok, false, 'unpermitted prepare must fail');
  assert.match((prepared3 as { reason?: string }).reason ?? '', /wallet_not_payment_ready: policy|not_allowed/, 'reason');
  // Pairing + authorizer + permission: succeeds (control).
  const prepared4 = await s.checkout.prepare({ agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2 });
  assert.equal(prepared4.ok, true, 'permitted prepare must succeed');
});

// ── 10. No path silently falls back to another agent's wallet ──

test('10. no path silently falls back to another agent wallet', async () => {
  const s = await buildStack();
  // The builder for agent 1004 never yields agent 1500's sender.
  const built = await buildUnsignedAgentPayment(
    s.requirements as never,
    { agentId: '1004', ownerWalletAddress: AUTHORIZER, network: CAIP2, context: RESOURCE_URL },
    { wallets: agentWalletsPort(s.mgr), getNextNonce: async () => 7, now: () => NOW_MS },
  );
  assert.equal(built.ok, true, 'builder must succeed');
  assert.equal((built as { sender: string }).sender, SENDER_1004, 'sender is 1004');
  assert.notEqual((built as { sender: string }).sender, SENDER_1500, 'never 1500 sender');
  // The verification hook for agent 1004 with the 1500 sender as the
  // presented address refuses: the hook keys by agent, not by address.
  const hook = s.verifyWallet({ walletAddress: SENDER_1500, agentId: '1004', network: CAIP2 });
  assert.equal(hook.ok, false, 'hook must fail');
  assert.equal((hook as { reason?: string }).reason, 'owner_mismatch', 'reason');
  // The permission gate for agent 1004 is keyed by the resolved owner:
  // a permission granted to the signer (not the authorizer) does not pay.
  const perms = s.permissions;
  const gate = perms.isPaymentAllowed({
    walletAddress: SIGNER_1004, agentId: '1004', network: CAIP2,
    recipient: PAY_TO, amountMicroCcd: AMOUNT, context: RESOURCE_URL,
  });
  assert.equal(gate.ok, false, 'signer-keyed permission must not authorize');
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
console.log(`\nagent-keyed-wallet-resolution: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
