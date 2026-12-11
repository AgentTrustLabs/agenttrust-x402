/**
 * Autonomous x402 integration tests.
 *
 * Proves the wallet-readiness result is integrated into the existing A2A
 * x402 payment pipeline (`src/a2a/*`, `src/x402/agentSenderSigning.ts`,
 * `src/pairing/walletX402Client.ts`):
 *
 *   - Agent A pays → the sender is Agent A's account; Agent B pays → the
 *     sender is Agent B's account (never the owner wallet, never the
 *     other agent). The signature is cryptographically verified against
 *     the paying agent's own recorded public key.
 *   - The sponsor pays ONLY the transaction fee (sponsor slot in the
 *     header, empty sponsor signature slot); the agent pays the transfer
 *     amount to payTo.
 *   - A policy-authorized payment proceeds with no per-payment human
 *     approval (no approval token anywhere in the path).
 *   - Unauthorized / not-ready payments are refused BEFORE any signing
 *     (zero nonce fetches, zero facilitator calls) with the exact reason.
 *   - The intended amount is wired into `getPaymentReadiness`, so funded
 *     + policy-cap conditions are amount-precise at payment time.
 *   - The independent chain-verification gate is preserved in the
 *     integrated flow (ok → skill executes with receipt incl.
 *     `chainBlockHash`; ambiguous / mismatch → skill never executes;
 *     ambiguous → INPUT_REQUIRED + `submitted`, nothing resubmits on its
 *     own).
 *
 * NOTE (port adaptation): the two facilitator-liveness-tracker tests
 * from the reference set ARE ported here — the liveness tracker module
 * (`src/x402/facilitatorLiveness.ts`) is ported in this worktree, so
 * those tests have their subject here. Everything else below is ported.
 *
 * No chain, no broadcast, no real keys: all signers are in-test Ed25519
 * keypairs in the in-memory key store, the nonce is injected (fixed 7),
 * and real time is used so the signed transaction's expiry passes
 * preflight. The provider agent is 1004 (payTo = its on-chain account).
 * Agent B's account is a synthetic but validly-encoded Concordium
 * address (base58check, version byte 1) derived deterministically in
 * this file — it exists only to prove sender selection between two
 * distinct agents; nothing here touches the chain (nonce injected,
 * chain verifier is a fixture).
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-autonomous-x402.test.mts
 */

import { createHash, createPublicKey, verify as cryptoVerify, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, AccountTransactionV1, Transaction, signMessage } from '@concordium/web-sdk';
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
import { senderOfEnvelope } from '../src/a2a/payment.js';
import { createFacilitatorLivenessTracker } from '../src/x402/facilitatorLiveness.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import type { ChainTransferSummary, ChainVerifier } from '../src/x402/provider.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { PolicyEngine, InMemoryPolicyBackend } from '../src/pairing/policyEngine.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import {
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
} from '../src/a2a/x402Extension.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A_ACCOUNT = syntheticAddress('agenttrust-test-agent-a');
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
// The agreed provider recipient: every payment in this suite is expected
// to go here, so a regression paying any other address fails below.
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const PROVIDER_AGENT_ID = '1004';
const AGENT_A_ID = 'agent-a';
const AGENT_B_ID = 'agent-b';
const AGENT_C_ID = 'agent-c';
const AGENT_D_ID = 'agent-d';
const TEST_BLOCK = 51107042;
const CHAIN_BLOCK_HASH = 'cc'.repeat(32);

/** Synthetic but validly-encoded Concordium addresses (fixture-only, one per agent). */
function syntheticAddress(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  const bytes = new Uint8Array(digest).buffer as ArrayBuffer;
  const address = AccountAddress.fromBuffer(bytes);
  const base58 = address.toString();
  if (base58.length !== 50) throw new Error(`synthetic address for ${seed} is not 50 chars`);
  return base58;
}
const AGENT_B_ACCOUNT = syntheticAddress('agenttrust-test-agent-b');
const AGENT_C_ACCOUNT = syntheticAddress('agenttrust-test-agent-c');
const AGENT_D_ACCOUNT = syntheticAddress('agenttrust-test-agent-d');
for (const [name, addr] of [
  ['agent-b', AGENT_B_ACCOUNT],
  ['agent-c', AGENT_C_ACCOUNT],
  ['agent-d', AGENT_D_ACCOUNT],
] as const) {
  if ([AGENT_A_ACCOUNT, OWNER, FEE_PAYER, PAY_TO, AGENT_B_ACCOUNT, AGENT_C_ACCOUNT, AGENT_D_ACCOUNT].filter((a) => a === addr).length !== 1) {
    throw new Error(`synthetic ${name} address collides with another address`);
  }
}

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

// ── test facilitator double (tests only) ────────────────────────────────────

/**
 * In-memory facilitator: verify runs the REAL preflight, settle is
 * idempotent on the payment digest with a deterministic tx hash,
 * attribution is recorded first-writer-wins. Same double as in
 * `test/a2a-server-client.test.mts` / `test/a2a-chain-verification.test.mts`.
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
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: FEE_PAYER } }] };
  }

  async getPaymentDetail(id: string): Promise<{ status: number; body: unknown }> {
    const rec = this.records.get(id);
    if (!rec) return { status: 404, body: { error: 'not found' } };
    return { status: 200, body: { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId } };
  }
}

// ── configurable chain verifier fixture (tests only) ────────────────────────

type ChainBehavior =
  | { kind: 'summary'; summary: ChainTransferSummary }
  | { kind: 'throw'; error: string };

class ConfigurableChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  constructor(private readonly behavior: ChainBehavior) {}
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    if (this.behavior.kind === 'throw') throw new Error(this.behavior.error);
    return this.behavior.summary;
  }
}

/** The chain summary for a correct 1 µCCD payment from agent A to 1004. */
function chainSummary(overrides: Partial<ChainTransferSummary> = {}): ChainTransferSummary {
  return {
    status: 'finalized',
    failed: false,
    sender: AGENT_A_ACCOUNT,
    sponsor: FEE_PAYER,
    recipient: PAY_TO,
    amount: '1',
    network: CAIP2,
    blockHash: CHAIN_BLOCK_HASH,
    ...overrides,
  };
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
  perTxMicroCcd: bigint | null = null,
) {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  return permissions.grantPermission({
    walletAddress: OWNER, agentId, network: CAIP2, pairingId: 'p1',
    limits: { perTxMicroCcd, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null, policy,
    challenge, signature, accountInfo: accountInfo as never,
  });
}

function requirement(amount: string, feePayer: string = FEE_PAYER): PaymentRequirements {
  return {
    scheme: 'exact',
    network: CAIP2,
    amount,
    asset: 'CCD',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer },
  } as unknown as PaymentRequirements;
}

type SponsorMode = 'ready' | 'unavailable' | 'none';

interface World {
  dir: string;
  mgr: AgenticWalletManager;
  permissions: PermissionManager;
  factory: ReturnType<typeof createAgentPaymentPayloadFactory>;
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  nonceCalls: { count: number };
  walletAId: string;
  walletBId: string;
  walletCId: string;
  walletDId: string;
  providerWalletId: string;
  close: () => void;
}

interface BuildWorldOpts {
  sponsor?: SponsorMode;
  fundA?: bigint;
  fundB?: bigint;
  perTxA?: bigint | null;
}

/**
 * Two fully-ready caller agents (A and B, distinct accounts/keys/wallets),
 * agent C (fully ready except NO permission), agent D (fully ready except
 * NO verified recovery credential), and the provider agent 1004 (on-chain
 * account only — it never signs). Sponsor evidence is configurable:
 * 'ready' (test facilitator ready by construction), 'unavailable', or
 * 'none' (no provider at all).
 */
function paymentPolicy(): PolicyEngine {
  const e = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => Date.now() });
  for (const agentId of [PROVIDER_AGENT_ID, AGENT_A_ID, AGENT_B_ID, AGENT_C_ID, AGENT_D_ID]) {
    const doc = {
      schema: 'agenttrust.policy/1', policyId: 'pol.pay.reverse.' + agentId, version: '1.0.0',
      owner: OWNER, agentId, action: 'payment.authorize', resource: 'reverse_text',
      requiredCapabilities: [], requiredPermissions: [], network: CAIP2, spending: null,
      approval: 'never', validFrom: null, validUntil: null, status: 'active', effect: 'allow',
      createdAt: 1_700_000_000, updatedAt: 1_700_000_000, audit: { createdBy: OWNER, reason: 'test' },
    };
    ok(e.define(doc, { owner: OWNER }).ok, 'payment policy defined for ' + agentId);
  }
  return e;
}

async function buildWorld(opts: BuildWorldOpts = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-autonomous-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  for (const agentId of [AGENT_A_ID, AGENT_B_ID, AGENT_C_ID, AGENT_D_ID, PROVIDER_AGENT_ID]) {
    await seedPairing(pairing, OWNER, agentId);
  }
  const permissions = new PermissionManager({ now });
  const sponsor = opts.sponsor ?? 'ready';
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDbPath }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    ...(sponsor === 'none' ? {} : { sponsorReadiness: () => sponsor }),
    now,
  });

  const provisionReady = async (agentId: string, account: string, fund: bigint, withRecovery: boolean) => {
    const provisioned = await provisionWallet(mgr, OWNER, agentId);
    const walletId = (provisioned as { wallet: { walletId: string } }).wallet.walletId;
    mgr.recordFunding(walletId, fund, account);
    mgr.recordDeploymentStatus(walletId, 'step1_deployed');
    if (withRecovery) mgr.recordRecoveryStatus(walletId, 'verified');
    return walletId;
  };

  const walletAId = await provisionReady(AGENT_A_ID, AGENT_A_ACCOUNT, opts.fundA ?? 1_000_000n, true);
  const walletBId = await provisionReady(AGENT_B_ID, AGENT_B_ACCOUNT, opts.fundB ?? 1_000_000n, true);
  const walletCId = await provisionReady(AGENT_C_ID, AGENT_C_ACCOUNT, 1_000_000n, true);
  const walletDId = await provisionReady(AGENT_D_ID, AGENT_D_ACCOUNT, 1_000_000n, false);
  const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);

  // Readiness includes the auto-policy permission: grant before asserting.
  await grantPermissionAs(permissions, AGENT_A_ID, 'bounded_auto', opts.perTxA ?? null);
  await grantPermissionAs(permissions, AGENT_B_ID, 'bounded_auto');
  await grantPermissionAs(permissions, AGENT_D_ID, 'bounded_auto');
  // Agent C deliberately gets NO permission (the unauthorized case).
  if (sponsor === 'ready') {
    ok(mgr.getPaymentReadiness(walletAId).ready, 'agent A wallet is payment-ready (real gate)');
    ok(mgr.getPaymentReadiness(walletBId).ready, 'agent B wallet is payment-ready (real gate)');
  } else {
    // No/unavailable sponsor evidence: nothing is payment-ready, and the
    // sponsor condition is the (additional) missing prerequisite.
    for (const walletId of [walletAId, walletBId]) {
      const r = mgr.getPaymentReadiness(walletId);
      ok(!r.ready && r.missing.includes('sponsor'), `wallet ${walletId} is NOT payment-ready without sponsor evidence (missing: ${r.missing.join(',')})`);
    }
  }
  ok(!mgr.getPaymentReadiness(walletCId).ready, 'agent C wallet is NOT payment-ready (no permission)');
  ok(!mgr.getPaymentReadiness(walletDId).ready, 'agent D wallet is NOT payment-ready (no verified recovery)');

  const nonceCalls = { count: 0 };
  const getNextNonce = async (_sender: string): Promise<number> => {
    nonceCalls.count++;
    return 7;
  };
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const facilitator = new TestFacilitator();
  const policy = paymentPolicy();
  const executor = createAgentTrustPaymentExecutor({ permissions, facilitator, createPaymentPayload: factory, authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => { const d = policy.decide({ agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize', resource: 'reverse_text', network: a.network, amountMicroCcd: a.amountMicroCcd, recipient: a.payTo }); return d.result === 'ALLOW' ? { ok: true as const } : { ok: false as const, reason: 'policy_' + d.result.toLowerCase() + ':' + d.reasonCode }; } });

  return {
    dir,
    mgr,
    permissions,
    factory,
    executor,
    facilitator,
    nonceCalls,
    walletAId,
    walletBId,
    walletCId,
    walletDId,
    providerWalletId,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

interface ServerWorld extends World {
  url: string;
  baseUrl: string;
  client: ReturnType<typeof createA2AClient>;
  chainVerifier: ConfigurableChainVerifier | null;
  taskStore: A2ATaskStore;
  closeServer: () => Promise<void>;
}

/** buildWorld + a real in-process A2A server (provider 1004) with the given chain evidence. */
async function buildServerWorld(chainVerifier: ConfigurableChainVerifier | null): Promise<ServerWorld> {
  const w = await buildWorld();
  const stateDbPath = join(w.dir, 'state.db');
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrl = `${origin}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
  const card = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin, payTo: PAY_TO });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  const server = new A2AServer({
    agentId: PROVIDER_AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
    taskStore,
    facilitator: w.facilitator,
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
    ...(chainVerifier ? { chainVerifier } : {}),
    policy: paymentPolicy() as never,
    policyOwner: OWNER,
  });
  httpServer.on('request', server.requestListener);
  return {
    ...w,
    url: origin,
    baseUrl,
    client: createA2AClient({ baseUrl }),
    chainVerifier,
    taskStore,
    closeServer: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => {
          taskStore.close();
          w.close();
          resolve();
        });
      }),
  };
}

/** Drive one paid reverse_text task (agent A) through the real client + executor. */
async function runPaid(w: ServerWorld) {
  return sendTaskWithPayment(w.client, {
    text: 'abc',
    skillId: 'reverse_text',
    agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    walletId: w.walletAId,
    payment: w.executor,
    expectedPayTo: PAY_TO,
  });
}

function recordOf(w: World, walletId: string) {
  const rec = w.mgr.listByOwner(OWNER).find((r) => r.walletId === walletId);
  ok(rec, `wallet record exists for ${walletId}`);
  return rec as NonNullable<typeof rec>;
}

// ── tests: sender / sponsor / amount (factory level) ────────────────────────

test('sender: Agent A pays → sender is A’s account, signature verifies against A’s key', async () => {
  const w = await buildWorld();
  try {
    const built = await w.factory(requirement('1'), { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(built.ok, `A payment builds (${built.ok ? '' : (built as { reason: string }).reason})`);
    if (!built.ok) return;
    eq(built.sender, AGENT_A_ACCOUNT, 'sender is Agent A’s account');
    eq(built.walletId, w.walletAId, 'wallet id is Agent A’s wallet');
    eq(built.energy, 635n, 'total energy is 635 NRG (the sponsor-covered fee)');
    const tx = built.payload.signedTransaction as Record<string, unknown>;
    const header = tx['header'] as Record<string, unknown>;
    eq(header['sender'], AGENT_A_ACCOUNT, 'tx header sender is Agent A');
    const sponsor = header['sponsor'] as Record<string, unknown>;
    eq(sponsor['account'], FEE_PAYER, 'tx header sponsor is the fee payer');
    const sigs = tx['signatures'] as { sender: { 0: { 0: string } }; sponsor: Record<string, unknown> };
    const senderSig = sigs.sender[0][0];
    ok(typeof senderSig === 'string' && senderSig.length === 128, 'sender signature present (64-byte Ed25519)');
    eq(Object.keys(sigs.sponsor).length, 0, 'sponsor signature slot is empty (facilitator adds it at settle)');
    const payload = tx['payload'] as Record<string, unknown>;
    eq(payload['toAddress'], PAY_TO, 'transfer recipient is payTo');
    eq(payload['amount'], '1', 'transfer amount is the requirement amount');
    eq(
      senderOfEnvelope({ x402Version: 2, payload: built.payload } as unknown as PaymentPayload),
      AGENT_A_ACCOUNT,
      'envelope sender is Agent A',
    );
    const pubA = recordOf(w, w.walletAId).signingPublicKeyHex;
    ok(verifyEd25519(built.digest, senderSig, pubA), 'signature verifies against Agent A’s recorded public key');
    const pubB = recordOf(w, w.walletBId).signingPublicKeyHex;
    notOk(pubA === pubB, 'Agent A and Agent B have distinct signing keys');
    notOk(verifyEd25519(built.digest, senderSig, pubB), 'signature does NOT verify against Agent B’s key');
  } finally {
    w.close();
  }
});

test('sender: Agent B pays → sender is B’s account, signature verifies against B’s key (never A’s)', async () => {
  const w = await buildWorld();
  try {
    const built = await w.factory(requirement('1'), { agentId: AGENT_B_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(built.ok, `B payment builds (${built.ok ? '' : (built as { reason: string }).reason})`);
    if (!built.ok) return;
    eq(built.sender, AGENT_B_ACCOUNT, 'sender is Agent B’s account');
    eq(built.walletId, w.walletBId, 'wallet id is Agent B’s wallet');
    notOk(built.sender === AGENT_A_ACCOUNT, 'sender is never Agent A’s account for Agent B’s payment');
    const tx = built.payload.signedTransaction as Record<string, unknown>;
    const header = tx['header'] as Record<string, unknown>;
    eq(header['sender'], AGENT_B_ACCOUNT, 'tx header sender is Agent B');
    const sigs = tx['signatures'] as { sender: { 0: { 0: string } }; sponsor: Record<string, unknown> };
    const senderSig = sigs.sender[0][0];
    const pubB = recordOf(w, w.walletBId).signingPublicKeyHex;
    ok(verifyEd25519(built.digest, senderSig, pubB), 'signature verifies against Agent B’s recorded public key');
    const pubA = recordOf(w, w.walletAId).signingPublicKeyHex;
    notOk(verifyEd25519(built.digest, senderSig, pubA), 'signature does NOT verify against Agent A’s key');
    eq(
      senderOfEnvelope({ x402Version: 2, payload: built.payload } as unknown as PaymentPayload),
      AGENT_B_ACCOUNT,
      'envelope sender is Agent B',
    );
  } finally {
    w.close();
  }
});

test('sponsor: fee payer only — sponsor slot is fee-only, sponsor signature slot empty, amount to payTo', async () => {
  const w = await buildWorld();
  try {
    const built = await w.factory(requirement('1'), { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    ok(built.ok, `payment builds (${built.ok ? '' : (built as { reason: string }).reason})`);
    if (!built.ok) return;
    const tx = built.payload.signedTransaction as Record<string, unknown>;
    const header = tx['header'] as Record<string, unknown>;
    const sponsor = header['sponsor'] as Record<string, unknown>;
    eq(sponsor['account'], FEE_PAYER, 'sponsor account is the facilitator fee payer');
    eq(sponsor['numSignatures'], 1, 'sponsor slot expects exactly one (fee) signature');
    notOk(sponsor['account'] === built.sender, 'sponsor is never the sender');
    const sigs = tx['signatures'] as { sender: { 0: { 0: string } }; sponsor: Record<string, unknown> };
    eq(Object.keys(sigs.sponsor).length, 0, 'sponsor has signed nothing here — the fee signature arrives at settle');
    // The transfer itself moves the requirement amount from the agent to
    // payTo; no part of the transfer amount is charged to the sponsor.
    const payload = tx['payload'] as Record<string, unknown>;
    eq(payload['type'], 'transfer', 'payload is a plain transfer');
    eq(payload['toAddress'], PAY_TO, 'transfer goes to payTo, not the sponsor');
    eq(payload['amount'], '1', 'transfer amount is exactly the requirement amount');
    eq(built.energy, 635n, 'total energy (the sponsor-covered fee) is 635 NRG');
  } finally {
    w.close();
  }
});

test('sponsor: feePayer == sender is refused (sponsor_is_sender), nothing signed', async () => {
  const w = await buildWorld();
  try {
    const before = w.nonceCalls.count;
    const built = await w.factory(requirement('1', AGENT_A_ACCOUNT), { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    eq(built.ok, false, 'payment with the sponsor as sender is refused');
    if (built.ok) return;
    eq(built.reason, 'sponsor_is_sender', 'refusal names sponsor_is_sender');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator never contacted');
  } finally {
    w.close();
  }
});

test('owner wallet never signs an agent payment', async () => {
  const w = await buildWorld();
  try {
    for (const agentId of [AGENT_A_ID, AGENT_B_ID]) {
      const built = await w.factory(requirement('1'), { agentId, ownerWalletAddress: OWNER, network: CAIP2 });
      ok(built.ok, `${agentId} payment builds`);
      if (!built.ok) continue;
      notOk(built.sender === OWNER, `${agentId} sender is never the owner wallet`);
      const tx = built.payload.signedTransaction as Record<string, unknown>;
      const header = tx['header'] as Record<string, unknown>;
      notOk(header['sender'] === OWNER, `${agentId} tx header sender is never the owner wallet`);
      const sponsor = header['sponsor'] as Record<string, unknown>;
      notOk(sponsor['account'] === OWNER, `${agentId} sponsor is never the owner wallet`);
      eq(
        senderOfEnvelope({ x402Version: 2, payload: built.payload } as unknown as PaymentPayload),
        built.sender,
        `${agentId} envelope sender is the agent account`,
      );
    }
  } finally {
    w.close();
  }
});

// ── tests: autonomous policy (executor level) ───────────────────────────────

test('authorized payment proceeds without per-payment human approval', async () => {
  const w = await buildWorld();
  try {
    // No approval token exists anywhere in this call: the executor's
    // pay() takes no token, and the bounded_auto policy is the only
    // authorization. The owner is not consulted, prompted, or called.
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-authorized',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, `authorized payment succeeds (${paid.ok ? '' : (paid as { reason: string }).reason})`);
    if (!paid.ok) return;
    eq(paid.sender, AGENT_A_ACCOUNT, 'executor sender is Agent A’s account');
    eq(paid.walletId, w.walletAId, 'executor wallet is Agent A’s wallet');
    eq(w.facilitator.verifyCalls, 1, 'facilitator verify called exactly once');
    eq(w.facilitator.settleCalls, 1, 'facilitator settle called exactly once');
    eq(w.nonceCalls.count, 1, 'exactly one nonce fetch (one signing)');
    const rec = [...w.facilitator.records.values()][0] as { agentId: string | null; walletId: string | null };
    eq(rec.agentId, AGENT_A_ID, 'facilitator record attributes Agent A');
    eq(rec.walletId, w.walletAId, 'facilitator record attributes Agent A’s wallet');
  } finally {
    w.close();
  }
});

test('no permission → refused before signing (wallet_not_payment_ready: policy)', async () => {
  const w = await buildWorld();
  try {
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-c/payment',
      requestId: 'req-no-permission',
      agent: { agentId: AGENT_C_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment without a permission is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: policy', 'refusal names the missing policy');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.verifyCalls, 0, 'facilitator verify never called');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('manual policy → refused before signing (autonomous path carries no approval token)', async () => {
  const w = await buildWorld();
  try {
    await grantPermissionAs(w.permissions, AGENT_C_ID, 'manual');
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-c/payment',
      requestId: 'req-manual-policy',
      agent: { agentId: AGENT_C_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'manual-policy payment is refused on the autonomous path');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: policy', 'refusal names the policy (manual can never be satisfied autonomously)');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('missing verified recovery → refused before signing (wallet_not_payment_ready: recovery_credential)', async () => {
  const w = await buildWorld();
  try {
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-d/payment',
      requestId: 'req-no-recovery',
      agent: { agentId: AGENT_D_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment without a verified recovery credential is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: recovery_credential', 'refusal names the missing recovery credential');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('missing sponsor (no provider) → refused before signing (wallet_not_payment_ready: sponsor)', async () => {
  const w = await buildWorld({ sponsor: 'none' });
  try {
    const readiness = w.mgr.getPaymentReadiness(w.walletAId);
    eq(readiness.sponsor, 'unknown', 'no provider → sponsor is unknown');
    ok(readiness.missing.includes('sponsor'), 'sponsor is missing without a provider');
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-no-sponsor',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment without sponsor evidence is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: sponsor', 'refusal names the missing sponsor');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('sponsor unavailable → refused before signing (wallet_not_payment_ready: sponsor)', async () => {
  const w = await buildWorld({ sponsor: 'unavailable' });
  try {
    const readiness = w.mgr.getPaymentReadiness(w.walletAId);
    eq(readiness.sponsor, 'unavailable', 'unavailable provider → sponsor is unavailable');
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-sponsor-down',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'payment with a down sponsor is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: sponsor', 'refusal names the missing sponsor');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('suspended agent → refused before signing (policy,suspension); signing boundary also blocks', async () => {
  const w = await buildWorld();
  try {
    const paused = w.mgr.pause(w.walletAId, { reason: 'key compromise suspected', authorizedBy: OWNER });
    ok(paused.ok, 'pause succeeds');
    const readiness = w.mgr.getPaymentReadiness(w.walletAId);
    eq(readiness.suspension, 'suspended', 'readiness reports suspended');
    ok(readiness.missing.includes('policy') && readiness.missing.includes('suspension'), 'missing names policy + suspension');
    const before = w.nonceCalls.count;
    const paid = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-suspended',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid.ok, false, 'suspended agent payment is refused');
    if (paid.ok) return;
    eq(paid.reason, 'wallet_not_payment_ready: policy,suspension', 'refusal names policy + suspension');
    eq(w.nonceCalls.count, before, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls, 0, 'facilitator settle never called');
  } finally {
    w.close();
  }
});

test('amount wiring: balance covers 1 µCCD but not 2 (executor pre-check + builder gate)', async () => {
  const w = await buildWorld({ fundA: 1n });
  try {
    // 1 µCCD is covered: the authorized payment proceeds.
    const paid1 = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-amount-1',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid1.ok, `1 µCCD payment succeeds on a 1 µCCD balance (${paid1.ok ? '' : (paid1 as { reason: string }).reason})`);
    // 2 µCCD is NOT covered: the executor pre-check refuses with the
    // amount-precise funded condition — before any reservation/signing.
    const nonceBefore = w.nonceCalls.count;
    const paid2 = await w.executor.pay({
      requirement: requirement('2'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-amount-2',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid2.ok, false, '2 µCCD payment is refused on a 1 µCCD balance');
    if (paid2.ok) return;
    eq(paid2.reason, 'wallet_not_payment_ready: funded', 'refusal names the funded condition (amount-precise)');
    eq(w.nonceCalls.count, nonceBefore, 'no nonce fetched for the refused payment — nothing signed');
    eq(w.facilitator.settleCalls, 1, 'facilitator settle called only for the authorized payment');
    // The builder gate itself got the amount too (not only the executor
    // pre-check): a direct factory build for 2 µCCD refuses at the
    // ceiling, before the readiness check runs.
    const built = await w.factory(requirement('2'), { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 });
    eq(built.ok, false, 'direct builder build for 2 µCCD is refused');
    if (built.ok) return;
    eq(built.reason, 'amount_ceiling_exceeded', 'builder gate refuses above the ceiling before the readiness check');
    eq(w.nonceCalls.count, nonceBefore, 'builder gate refused before the nonce fetch');
  } finally {
    w.close();
  }
});

test('amount wiring: per-tx cap 1 µCCD refuses a 2 µCCD payment, allows 1 µCCD', async () => {
  const w = await buildWorld({ perTxA: 1n });
  try {
    const paid1 = await w.executor.pay({
      requirement: requirement('1'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-cap-1',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid1.ok, `1 µCCD payment succeeds under a 1 µCCD per-tx cap (${paid1.ok ? '' : (paid1 as { reason: string }).reason})`);
    const nonceBefore = w.nonceCalls.count;
    const paid2 = await w.executor.pay({
      requirement: requirement('2'),
      resourceUrl: 'agenttrust://agent/agent-a/payment',
      requestId: 'req-cap-2',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    eq(paid2.ok, false, '2 µCCD payment is refused under a 1 µCCD per-tx cap');
    if (paid2.ok) return;
    eq(paid2.reason, 'wallet_not_payment_ready: policy', 'refusal names the policy cap (amount-precise)');
    eq(w.nonceCalls.count, nonceBefore, 'no nonce fetched for the refused payment — nothing signed');
    eq(w.facilitator.settleCalls, 1, 'facilitator settle called only for the authorized payment');
  } finally {
    w.close();
  }
});

// ── tests: cross-agent custody ──────────────────────────────────────────────

test('signDigest: cross-agent request refused (agent_mismatch); same-agent succeeds', async () => {
  const w = await buildWorld();
  try {
    const transaction = {
      version: 1,
      header: {
        sender: AGENT_A_ACCOUNT, nonce: 7, expiry: Math.floor(Date.now() / 1000) + 300,
        executionEnergyAmount: 300, numSignatures: 1,
        sponsor: { account: FEE_PAYER, numSignatures: 1 },
      },
      payload: { type: 'transfer', toAddress: PAY_TO, amount: '1' },
      signatures: { sender: {}, sponsor: {} },
    };
    const signable = Transaction.signableFromJSON(transaction as never);
    const unsigned = Transaction.preFinalized(signable as never);
    const digest = Buffer.from(AccountTransactionV1.signDigest(unsigned as never));
    const wrong = w.mgr.signDigest({
      walletId: w.walletAId,
      agentId: AGENT_B_ID,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      digest,
      transaction,
      params: { recipient: PAY_TO, amountMicroCcd: '1', context: '' },
    });
    eq(wrong.ok, false, 'Agent B cannot sign with Agent A’s wallet');
    if (wrong.ok) return;
    eq(wrong.reason, 'agent_mismatch', 'refusal names agent_mismatch');
    const right = w.mgr.signDigest({
      walletId: w.walletAId,
      agentId: AGENT_A_ID,
      ownerWalletAddress: OWNER,
      network: CAIP2,
      digest,
      transaction,
      params: { recipient: PAY_TO, amountMicroCcd: '1', context: '' },
    });
    ok(right.ok, 'same-agent signing succeeds');
    if (!right.ok) return;
    const pubA = recordOf(w, w.walletAId).signingPublicKeyHex;
    ok(
      verifyEd25519(Buffer.from(digest).toString('hex'), right.signature[0][0], pubA),
      'direct signature verifies against Agent A’s recorded public key',
    );
  } finally {
    w.close();
  }
});

// ── tests: chain-gate preservation in the integrated flow ──────────────────

test('gate preserved: valid finalization completes the paid skill with receipt incl. chainBlockHash', async () => {
  const w = await buildServerWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary() }));
  try {
    const result = await runPaid(w);
    ok(result.paid, 'valid finalization reports paid:true');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'task completes');
    eq(result.task.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text, 'cba', 'artifact is the real reversal');
    eq(result.receipts.length, 1, 'one receipt returned');
    const receipt = result.receipts[0] as Record<string, unknown>;
    eq(receipt['chainBlockHash'], CHAIN_BLOCK_HASH, 'receipt carries the chain block hash observed by the gate');
    ok((w.chainVerifier?.calls.length ?? 0) >= 1, 'the chain gate ran (readTransfer called)');
    eq(w.chainVerifier?.calls[0], String(receipt['transaction']), 'the chain gate read the settled tx hash');
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'settled', 'record payment status is settled');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verified')), 'the event trail records the chain verification');
  } finally {
    await w.closeServer();
  }
});

test('gate preserved: ambiguous chain evidence keeps the task INPUT_REQUIRED, skill never executes, no auto-retry', async () => {
  const w = await buildServerWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: { status: 'unavailable' } }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'ambiguous outcome is not paid');
    eq(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'ambiguous keeps the task INPUT_REQUIRED');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'submitted', 'record payment status is submitted (outcome unknown)');
    // Two settles for one explicit flow, by design: the executor settles
    // (authorizePayment, settle:true) and the server settles the submitted
    // payload again in verifyPaymentAndExecute — idempotent on the digest,
    // so there is exactly one facilitator record. Neither is a retry.
    eq(w.facilitator.settleCalls, 2, 'two settles for one explicit flow (executor + server re-settle, same digest)');
    eq(w.facilitator.records.size, 1, 'one facilitator record — the server re-settle is idempotent');
    eq(w.chainVerifier?.calls.length, 2, 'chain read twice: pre-settle verification + chain gate');
    // Nothing resubmits on its own: the server has no retry loop.
    await sleep(150);
    eq(w.facilitator.settleCalls, 2, 'no second settle after waiting — nothing auto-retried');
    eq(w.chainVerifier?.calls.length, 2, 'no second chain read after waiting — nothing auto-retried');
    eq(w.taskStore.get(result.task.id)?.paymentStatus, 'submitted', 'record still submitted after waiting');
  } finally {
    await w.closeServer();
  }
});

test('gate preserved: chain mismatch fails the task, skill never executes, both sides preserved', async () => {
  const w = await buildServerWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: chainSummary({ amount: '2' }) }));
  try {
    const result = await runPaid(w);
    notOk(result.paid, 'mismatched payment is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'mismatch fails the task');
    ok(!result.task.artifacts || result.task.artifacts.length === 0, 'no artifact — the skill was never executed');
    const messageText = String(result.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
    ok(messageText.includes('amount mismatch'), `failure names the amount mismatch (got: ${messageText})`);
    const record = w.taskStore.get(result.task.id);
    eq(record?.paymentStatus, 'failed', 'record payment status is failed');
    ok(typeof record?.paymentDigest === 'string' && record.paymentDigest.length === 64, 'record preserves the digest');
    ok(typeof record?.txHash === 'string' && record.txHash.length === 64, 'record preserves the facilitator tx hash');
    eq(w.facilitator.records.size, 1, 'the facilitator DID settle (the gate, not the facilitator, refused the skill)');
    ok(w.taskStore.events(result.task.id).some((e) => e.detail.includes('chain verification mismatch')), 'the event trail records the mismatch');
  } finally {
    await w.closeServer();
  }
});

test('no auto-retry: explicit resubmission of the same payload is client-driven and idempotent', async () => {
  const w = await buildServerWorld(new ConfigurableChainVerifier({ kind: 'summary', summary: { status: 'unavailable' } }));
  try {
    // Manual flow (captures the signed envelope for the resubmission).
    const first = await w.client.sendMessage({ text: 'abc', skillId: 'reverse_text', callerAgentId: AGENT_A_ID, callerWalletId: w.walletAId });
    ok('task' in first, 'paid task created');
    const taskId = first.task.id;
    const req = parsePaymentRequired(first.task.status.message?.metadata)?.requirements;
    ok(req, 'payment-required carries requirements');
    const paid = await w.executor.pay({
      requirement: req as PaymentRequirements,
      resourceUrl: `${w.baseUrl}/tasks/${taskId}`,
      requestId: 'req-ambiguous-resubmit',
      agent: { agentId: AGENT_A_ID, ownerWalletAddress: OWNER, network: CAIP2 },
    });
    ok(paid.ok, 'payment succeeds at the executor (facilitator settles)');
    const submitted = await w.client.sendMessage({
      text: 'Payment submitted.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: AGENT_A_ID,
      callerWalletId: w.walletAId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    ok('task' in submitted, 'submission returns a task');
    eq(submitted.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'ambiguous keeps the task INPUT_REQUIRED');
    eq(w.taskStore.get(taskId)?.paymentStatus, 'submitted', 'record payment status is submitted');
    // Two settles for one explicit flow, by design (executor + server
    // re-settle, idempotent on the digest → one record).
    eq(w.facilitator.settleCalls, 2, 'two settles for the explicit submission (executor + server)');
    eq(w.facilitator.records.size, 1, 'one facilitator record for the explicit submission');
    eq(w.chainVerifier?.calls.length, 2, 'two chain reads for the explicit submission (pre-settle verification + gate)');
    // No background retry between the explicit submissions.
    await sleep(150);
    eq(w.facilitator.settleCalls, 2, 'no settle while waiting — nothing auto-retried');
    eq(w.chainVerifier?.calls.length, 2, 'no chain read while waiting — nothing auto-retried');
    // The CLIENT resubmits the SAME signed payload: the server settles it
    // again (third call, idempotent — no second record), the gate runs
    // again, the task stays INPUT_REQUIRED, the skill still does not execute.
    const resubmitted = await w.client.sendMessage({
      text: 'Payment submitted.',
      skillId: 'reverse_text',
      taskId,
      callerAgentId: AGENT_A_ID,
      callerWalletId: w.walletAId,
      metadata: buildPaymentSubmittedMetadata(paid.payload),
    });
    ok('task' in resubmitted, 'resubmission returns a task');
    eq(resubmitted.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'resubmission still INPUT_REQUIRED');
    ok(!resubmitted.task.artifacts || resubmitted.task.artifacts.length === 0, 'resubmission still executes nothing');
    eq(w.facilitator.settleCalls, 3, 'resubmission settles once more through the server (idempotent)');
    eq(w.facilitator.records.size, 1, 'resubmission created no second facilitator record (idempotent settle)');
    eq(w.chainVerifier?.calls.length, 4, 'the chain gate ran again on the explicit resubmission (pre-settle verification + gate)');
  } finally {
    await w.closeServer();
  }
});

// ── tests: facilitator liveness tracker ─────────────────────────────────────

test('tracker: provider answers ready only from fresh probe evidence', async () => {
  let nowMs = 1_000_000;
  const now = () => nowMs;
  let behavior: 'ok' | 'fail' = 'ok';
  const facilitator = {
    getSupported: async () => {
      if (behavior === 'fail') throw new Error('ECONNREFUSED');
      return { kinds: [{ x402Version: 2 }] };
    },
  };
  const tracker = createFacilitatorLivenessTracker(facilitator, { intervalMs: 1_000, maxAgeMs: 100, now });
  eq(tracker.provider(), 'unknown', 'no probe yet → unknown');
  eq(await tracker.probe(), 'ready', 'successful probe → ready');
  eq(tracker.provider(), 'ready', 'fresh success → ready');
  eq(tracker.state().kinds, 1, 'snapshot records the announced kinds');
  nowMs += 101;
  eq(tracker.provider(), 'unknown', 'stale success → unknown (stale evidence is not fresh)');
  behavior = 'fail';
  eq(await tracker.probe(), 'unavailable', 'failed probe → unavailable');
  eq(tracker.provider(), 'unavailable', 'fresh failure → unavailable (known down)');
  nowMs += 101;
  eq(tracker.provider(), 'unknown', 'stale failure → unknown');
  behavior = 'ok';
  eq(await tracker.probe(), 'ready', 'recovery probe → ready again');
  tracker.stop();
});

test('tracker: interval refreshes evidence; stop() ends it; start() twice is safe', async () => {
  let behavior: 'ok' | 'fail' = 'fail';
  let calls = 0;
  const facilitator = {
    getSupported: async () => {
      calls++;
      if (behavior === 'fail') throw new Error('down');
      return { kinds: [{ x402Version: 2 }] };
    },
  };
  const tracker = createFacilitatorLivenessTracker(facilitator, { intervalMs: 20, maxAgeMs: 10_000 });
  const stop = tracker.start();
  eq(typeof stop, 'function', 'start returns a stop function');
  await sleep(70);
  eq(tracker.provider(), 'unavailable', 'interval probes record the failure');
  ok(calls >= 2, 'interval probed more than once');
  behavior = 'ok';
  await sleep(70);
  eq(tracker.provider(), 'ready', 'interval refresh picks up the recovery');
  const callsAtStop = calls;
  stop();
  await sleep(60);
  eq(calls, callsAtStop, 'no probes after stop()');
  tracker.start();
  tracker.start();
  tracker.stop();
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
console.log(`\na2a-autonomous-x402: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
