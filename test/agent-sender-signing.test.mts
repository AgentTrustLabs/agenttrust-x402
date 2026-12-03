/**
 * Real agent-wallet sender signing tests (`src/x402/agentSenderSigning.ts`).
 *
 * Covers the V1 sponsored transaction builder for the dedicated agent wallet:
 * structure (sender = agent account, sponsor slot empty, C_t = 300), digest
 * equality with `localSenderSigning.ts` for the same transaction, signature
 * validity via the SDK's `Transaction.verifySignature` (the exact primitive the
 * facilitator's sender verifier uses), fail-closed refusals (wrong network /
 * scheme / asset, missing fee payer, unfunded / paused / revoked wallet, nonce
 * failure, permission denial), and the gRPC nonce provider (fake client +
 * closed-port failure path).
 *
 * No network, no chain, no real keys. All signers are in-test Ed25519 keypairs
 * (the agent wallet's own in-memory key store). The nonce is injected (fixed)
 * except in the nonce-provider tests, which use a fake client or a closed
 * loopback port. No transaction is broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-sender-signing.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage, Transaction } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import {
  buildAgentPaymentPayload,
  createAgentPaymentPayloadFactory,
  agentWalletsPort,
  validateAgentRequirement,
  createGrpcNonceProvider,
  type PaymentReadiness,
} from '../src/x402/agentSenderSigning.js';
import { signSenderTransaction } from '../src/x402/localSenderSigning.js';
import { buildPaymentRequirements } from '../src/payments/x402.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET_CAIP2 = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NOW_MS = 1_000_000_000_000;
const NOW_SEC = 1_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AMOUNT = '1';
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

/** Real in-test Ed25519 signer (AccountSigner shape) + its public key hex. */
function makeRealSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, rawPub };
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

interface StackOpts {
  funded?: boolean;
  policy?: 'manual' | 'bounded_auto';
  perTx?: bigint | null;
  daily?: bigint | null;
  noPermission?: boolean;
  nonce?: number | null;
  nonceThrows?: boolean;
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
  if (!opts.noPermission) {
    await grantPermission(permissions, { policy: opts.policy ?? 'bounded_auto', perTx: opts.perTx ?? null, daily: opts.daily ?? null });
  }
  const getNextNonce = async (_sender: string): Promise<number> => {
    if (opts.nonceThrows) throw new Error('node unreachable');
    if (opts.nonce === null) return NaN;
    return opts.nonce ?? 7;
  };
  // Readiness stub with the exact shape of the manager's readiness result.
  // The default is ready; individual tests override it to exercise the gate.
  const ready: PaymentReadiness = opts.readiness ?? {
    ready: true, missing: [], accountAddress: AGENT_ACCOUNT,
    agentCredential: 'deployed', recoveryCredential: 'verified',
    signingBoundary: 'ok', funded: true,
  };
  const port = agentWalletsPort(mgr);
  port.getPaymentReadiness = () => ready;
  const factory = createAgentPaymentPayloadFactory({
    wallets: port,
    getNextNonce,
    now: () => NOW_MS,
  });
  const requirements = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL,
    network: CAIP2, maxTimeoutSeconds: 300, feePayer: FEE_PAYER,
  });
  const agent = { agentId: 'agent-1', ownerWalletAddress: OWNER, network: CAIP2, context: RESOURCE_URL };
  return { pairing, permissions, mgr, walletId, wallet, port, factory, requirements, agent };
}

const signedCount = (mgr: AgenticWalletManager, walletId: string) =>
  mgr.events(walletId).filter((e) => e.event === 'wallet_signed').length;

// ── 1. valid build ──────────────────────────────────────────────────────────

test('01. valid requirement builds a correctly structured V1 sponsored tx', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  eq(built.sender, AGENT_ACCOUNT, 'sender is the agent account');
  eq(built.walletId, s.walletId, 'wallet id');
  eq(built.nonce, 7, 'nonce from the provider');
  eq(built.expiry, NOW_SEC + 300, 'expiry now + maxTimeoutSeconds');
  eq(built.energy, 635n, 'SDK-recomputed total energy is 635 NRG');
  ok(/^[0-9a-f]{64}$/.test(built.digest), 'digest is 64 hex chars');
  const tx = built.payload.signedTransaction as Record<string, unknown>;
  eq(tx['version'], 1, 'version 1');
  const header = tx['header'] as Record<string, unknown>;
  eq(header['sender'], AGENT_ACCOUNT, 'header sender');
  eq(header['nonce'], 7, 'header nonce');
  eq(header['expiry'], NOW_SEC + 300, 'header expiry');
  eq(header['executionEnergyAmount'], 300, 'C_t is the base cost, not a total');
  eq(header['numSignatures'], 1, 'numSignatures');
  const sponsor = header['sponsor'] as Record<string, unknown>;
  eq(sponsor['account'], FEE_PAYER, 'sponsor is the feePayer');
  eq(sponsor['numSignatures'], 1, 'sponsor numSignatures');
  const payload = tx['payload'] as Record<string, unknown>;
  eq(payload['type'], 'transfer', 'transfer payload');
  eq(payload['toAddress'], PAY_TO, 'recipient');
  eq(payload['amount'], AMOUNT, 'amount');
  const sigs = tx['signatures'] as Record<string, unknown>;
  const senderSig = sigs['sender'] as Record<string, unknown>;
  const sigHex = (senderSig['0'] as Record<string, unknown>)['0'] as string;
  ok(/^[0-9a-f]{128}$/.test(sigHex), 'sender signature is 64-byte hex');
  eq(Object.keys(sigs['sponsor'] as Record<string, unknown>).length, 0, 'sponsor slot empty');
  eq(signedCount(s.mgr, s.walletId), 1, 'exactly one signing event');
});

test('02. digest matches localSenderSigning for the same transaction', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  // The same transaction, signed through the local sender signer with an
  // independent test key. The digest depends only on the transaction content,
  // never on the key — so both digests must be identical.
  const txJson = {
    version: 1,
    header: {
      sender: AGENT_ACCOUNT, nonce: 7, expiry: NOW_SEC + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: FEE_PAYER, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: PAY_TO, amount: AMOUNT },
    signatures: { sender: {}, sponsor: {} },
  };
  const { signer } = makeRealSigner();
  const signed = await signSenderTransaction(txJson, signer as never, {
    expectedSender: AGENT_ACCOUNT, now: () => NOW_MS,
  });
  eq(built.digest, signed.digest, 'digest equals the local sender signer digest');
  eq(built.energy, signed.energy, 'energy equals the local sender signer energy');
});

test('03. agent signature verifies via the SDK primitive the facilitator uses', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, true, 'built');
  if (!built.ok) return;
  const tx = built.payload.signedTransaction as Record<string, unknown>;
  const signable = Transaction.signableFromJSON(tx as never);
  const info = makeFakeAccountInfo({ address: AGENT_ACCOUNT, verifyKey: s.wallet.signingPublicKeyHex });
  const valid = await Transaction.verifySignature(
    signable,
    (tx['signatures'] as Record<string, unknown>)['sender'],
    {
      accountThreshold: info.accountThreshold,
      accountCredentials: info.accountCredentials,
      accountAddress: info.accountAddress,
    },
  );
  eq(valid, true, 'signature verifies against the agent wallet public key');
});

// ── 2. requirement refusals ─────────────────────────────────────────────────

test('04. wrong network / scheme / asset are refused', async () => {
  const s = await buildStack();
  const wrongNetwork = { ...s.requirements, network: MAINNET_CAIP2 };
  const r1 = await s.factory(wrongNetwork as never, s.agent);
  eq(r1.ok, false, 'mainnet network refused');
  eq((r1 as { reason: string }).reason, 'wrong_network', 'reason');
  const wrongScheme = { ...s.requirements, scheme: 'not-exact' };
  const r2 = await s.factory(wrongScheme as never, s.agent);
  eq((r2 as { reason: string }).reason, 'wrong_scheme', 'scheme reason');
  const wrongAsset = { ...s.requirements, asset: 'USDC' };
  const r3 = await s.factory(wrongAsset as never, s.agent);
  eq((r3 as { reason: string }).reason, 'wrong_asset', 'asset reason');
  const wrongAgentNetwork = await s.factory(s.requirements, { ...s.agent, network: MAINNET_CAIP2 });
  eq((wrongAgentNetwork as { reason: string }).reason, 'wrong_network', 'agent network reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('05. missing feePayer, sponsor-is-recipient, sponsor-is-sender refused', async () => {
  const s = await buildStack();
  const noFeePayer = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL, network: CAIP2, maxTimeoutSeconds: 300,
  });
  const r1 = await s.factory(noFeePayer, s.agent);
  eq((r1 as { reason: string }).reason, 'missing_fee_payer', 'no feePayer');
  const sponsorIsRecipient = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL, network: CAIP2, maxTimeoutSeconds: 300, feePayer: PAY_TO,
  });
  const r2 = await s.factory(sponsorIsRecipient, s.agent);
  eq((r2 as { reason: string }).reason, 'sponsor_is_recipient', 'sponsor is recipient');
  const sponsorIsSender = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL, network: CAIP2, maxTimeoutSeconds: 300, feePayer: AGENT_ACCOUNT,
  });
  const r3 = await s.factory(sponsorIsSender, s.agent);
  eq((r3 as { reason: string }).reason, 'sponsor_is_sender', 'sponsor is sender');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('06. invalid amount and invalid timeout refused', async () => {
  const s = await buildStack();
  const zeroAmount = { ...s.requirements, amount: '0' };
  const r1 = await s.factory(zeroAmount as never, s.agent);
  eq((r1 as { reason: string }).reason, 'invalid_amount', 'zero amount');
  const badAmount = { ...s.requirements, amount: '12.5' };
  const r2 = await s.factory(badAmount as never, s.agent);
  eq((r2 as { reason: string }).reason, 'invalid_amount', 'non-integer amount');
  const zeroTimeout = { ...s.requirements, maxTimeoutSeconds: 0 };
  const r3 = await s.factory(zeroTimeout as never, s.agent);
  eq((r3 as { reason: string }).reason, 'invalid_timeout', 'zero timeout');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('07. requirement validation is a pure function', () => {
  const req = buildPaymentRequirements({
    payTo: PAY_TO, amountMicroCcd: AMOUNT, resourceUrl: RESOURCE_URL, network: CAIP2, maxTimeoutSeconds: 300, feePayer: FEE_PAYER,
  });
  eq(validateAgentRequirement(req, CAIP2), null, 'valid');
  eq(validateAgentRequirement({ ...req, network: MAINNET_CAIP2 }, CAIP2), 'wrong_network', 'network');
  eq(validateAgentRequirement(req, MAINNET_CAIP2), 'wrong_network', 'agent network');
  // Single-payment ceiling: above it is refused, exactly at it is allowed.
  eq(validateAgentRequirement({ ...req, amount: '2' }, CAIP2), 'amount_ceiling_exceeded', 'above the ceiling');
  eq(validateAgentRequirement({ ...req, amount: '1' }, CAIP2), null, 'at the ceiling');
  eq(validateAgentRequirement({ ...req, amount: '2' }, CAIP2, 500n), null, 'explicit ceiling override allows');
  eq(validateAgentRequirement({ ...req, amount: '501' }, CAIP2, 500n), 'amount_ceiling_exceeded', 'override ceiling still binds');
  process.env.AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD = '500';
  try {
    eq(validateAgentRequirement({ ...req, amount: '500' }, CAIP2), null, 'operator override raises the ceiling');
  } finally {
    delete process.env.AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD;
  }
  eq(validateAgentRequirement({ ...req, amount: '2' }, CAIP2), 'amount_ceiling_exceeded', 'ceiling restored after override');
});

test('07b. amount above the single-payment ceiling refused before signing', async () => {
  const s = await buildStack();
  const over = { ...s.requirements, amount: '2' };
  const r = await s.factory(over as never, s.agent);
  eq((r as { reason: string }).reason, 'amount_ceiling_exceeded', 'ceiling reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

// ── 3. wallet gates ─────────────────────────────────────────────────────────

test('08. unfunded wallet (no on-chain account) is refused, nothing signed', async () => {
  const s = await buildStack({ funded: false });
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, false, 'refused');
  eq((built as { reason: string }).reason, 'wallet_not_funded', 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('09. paused and revoked wallets are refused, nothing signed', async () => {
  const s = await buildStack();
  s.mgr.pause(s.walletId);
  const paused = await s.factory(s.requirements, s.agent);
  eq((paused as { reason: string }).reason, 'wallet_paused', 'paused reason');
  s.mgr.resume(s.walletId);
  const resumed = await s.factory(s.requirements, s.agent);
  eq(resumed.ok, true, 'resumed builds');
  s.mgr.revoke(s.walletId);
  const revoked = await s.factory(s.requirements, s.agent);
  eq((revoked as { reason: string }).reason, 'wallet_revoked', 'revoked reason');
  eq(signedCount(s.mgr, s.walletId), 1, 'only the resumed build signed');
});

test('10. unknown wallet is refused', async () => {
  const s = await buildStack();
  const built = await s.factory(s.requirements, { ...s.agent, agentId: 'agent-2' });
  eq((built as { reason: string }).reason, 'wallet_not_found', 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

// ── 4. nonce failures ───────────────────────────────────────────────────────

test('11. nonce provider failure fails closed, no signature produced', async () => {
  const s = await buildStack({ nonceThrows: true });
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, false, 'refused');
  ok((built as { reason: string }).reason.startsWith('nonce_unavailable'), 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('12. non-integer nonce fails closed', async () => {
  const s = await buildStack({ nonce: null });
  const built = await s.factory(s.requirements, s.agent);
  eq((built as { reason: string }).reason.startsWith('nonce_unavailable'), true, 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

// ── 5. permission denial inside signing ─────────────────────────────────────

test('13. per-transaction limit denial refuses inside signing, nothing signed', async () => {
  const s = await buildStack({ perTx: 0n });
  const built = await s.factory(s.requirements, s.agent);
  eq(built.ok, false, 'refused');
  eq((built as { reason: string }).reason, 'per_tx_limit_exceeded', 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('14. manual policy without an approval token refuses inside signing', async () => {
  const s = await buildStack({ policy: 'manual' });
  const built = await s.factory(s.requirements, s.agent);
  eq((built as { reason: string }).reason, 'approval_required', 'reason');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

// ── 6. gRPC nonce provider ──────────────────────────────────────────────────

test('15. gRPC nonce provider reads accountNonce from an injected client', async () => {
  const provider = createGrpcNonceProvider({
    client: {
      async getConsensusStatus() { return { genesisBlock: GENESIS } as never; },
      async getAccountInfo() { return { accountNonce: 42n } as never; },
    },
  });
  eq(await provider(AGENT_ACCOUNT), 42, 'nonce 42');
});

test('16. gRPC nonce provider refuses a wrong-network node', async () => {
  const provider = createGrpcNonceProvider({
    client: {
      async getConsensusStatus() { return { genesisBlock: '00'.repeat(32) } as never; },
      async getAccountInfo() { return { accountNonce: 1n } as never; },
    },
  });
  let threw = '';
  try {
    await provider(AGENT_ACCOUNT);
  } catch (e) {
    threw = (e as Error).message;
  }
  ok(/genesis/.test(threw), `refused on genesis mismatch: ${threw}`);
});

test('17. gRPC nonce provider fails closed on a missing account', async () => {
  const provider = createGrpcNonceProvider({
    client: {
      async getConsensusStatus() { return { genesisBlock: GENESIS } as never; },
      async getAccountInfo() { throw new Error('NOT_FOUND: account does not exist'); },
    },
  });
  let threw = '';
  try {
    await provider(AGENT_ACCOUNT);
  } catch (e) {
    threw = (e as Error).message;
  }
  ok(/not found/i.test(threw), `refused on missing account: ${threw}`);
});

test('18. gRPC nonce provider fails closed when the node is unreachable', async () => {
  // Closed loopback port: connection refused immediately, no external network.
  const provider = createGrpcNonceProvider({ host: '127.0.0.1', port: 1, timeoutMs: 2000 });
  let threw = '';
  try {
    await provider(AGENT_ACCOUNT);
  } catch (e) {
    threw = (e as Error).message;
  }
  ok(threw.length > 0, `refused on unreachable node: ${threw}`);
  notOk(/42/.test(threw), 'no nonce value leaked in the error');
});

// ── 7. payment-readiness gate ───────────────────────────────────────────────

test('19. not-ready wallet is refused before any nonce fetch or signing', async () => {
  const s = await buildStack({
    readiness: {
      ready: false, missing: ['recovery_credential', 'signing_boundary'],
      accountAddress: AGENT_ACCOUNT, agentCredential: 'deployed',
      recoveryCredential: 'not_installed', signingBoundary: 'unavailable', funded: true,
    },
  });
  // Counting nonce provider: proves no work is done for a not-ready wallet.
  let nonceCalls = 0;
  const factory = createAgentPaymentPayloadFactory({
    wallets: s.port,
    getNextNonce: async () => { nonceCalls++; return 7; },
    now: () => NOW_MS,
  });
  const built = await factory(s.requirements, s.agent);
  eq(built.ok, false, 'refused');
  eq((built as { reason: string }).reason, 'wallet_not_payment_ready: recovery_credential,signing_boundary', 'reason names every missing prerequisite');
  eq(nonceCalls, 0, 'nonce provider never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('20. readiness provider absent fails closed, no nonce fetch, nothing signed', async () => {
  const s = await buildStack();
  // Hand-built port: findWallet + signDigest only, no getPaymentReadiness.
  const port = { findWallet: s.port.findWallet, signDigest: s.port.signDigest };
  let nonceCalls = 0;
  const factory = createAgentPaymentPayloadFactory({
    wallets: port,
    getNextNonce: async () => { nonceCalls++; return 7; },
    now: () => NOW_MS,
  });
  const built = await factory(s.requirements, s.agent);
  eq(built.ok, false, 'refused');
  eq((built as { reason: string }).reason, 'wallet_not_payment_ready: readiness_unavailable', 'reason');
  eq(nonceCalls, 0, 'nonce provider never called');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
});

test('21. readiness gate runs after the wallet gates, before the nonce', async () => {
  // An unfunded wallet is refused by the wallet gate, not the readiness
  // gate — the readiness check is never reached for a wallet that fails
  // the earlier gates. Proves the gate order (existing gates stay first).
  const s = await buildStack({
    funded: false,
    readiness: {
      ready: false, missing: ['recovery_credential'],
      accountAddress: null, agentCredential: 'unknown',
      recoveryCredential: 'not_installed', signingBoundary: 'unknown', funded: false,
    },
  });
  const built = await s.factory(s.requirements, s.agent);
  eq((built as { reason: string }).reason, 'wallet_not_funded', 'wallet gate wins over readiness');
  eq(signedCount(s.mgr, s.walletId), 0, 'nothing signed');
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
console.log(`\nagent-sender-signing: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
