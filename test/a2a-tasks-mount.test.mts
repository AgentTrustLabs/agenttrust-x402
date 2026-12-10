/**
 * A2A tasks mounted in the pairing server.
 *
 * Proves the pairing server serves the ported A2A implementation on its
 * own origin, through the `a2aTasks` store option and the `a2aServer`
 * mount option of `createPairingHandler`:
 *
 *   - discovery: the per-agent AgentCard is served at
 *     /a2a/agents/<id>/.well-known/agent-card.json;
 *   - execution: free + paid skills run through the pairing server's
 *     JSON-RPC endpoint (SendMessage / GetTask / ListTasks);
 *   - status: the durable task records are readable at
 *     GET /api/a2a/tasks and GET /api/a2a/tasks/:id from the same store
 *     the A2A server writes to;
 *   - settlement: a paid skill settles (facilitator verify + idempotent
 *     settle, independent chain verification) and the settled record —
 *     payment status, tx hash, block, receipts — is visible through the
 *     mounted status API.
 *
 * Negative cases (each asserts SIGNING WAS NEVER INVOKED — the factory
 * call counter is the spy, driven through the MOUNTED paths):
 *
 *   - readiness failure (wallet with no permission): refused, factory
 *     never invoked, no nonce fetched, no facilitator call, no
 *     reservation, task FAILED;
 *   - reservation failure (recipient outside the allowlist): refused,
 *     factory never invoked, no nonce fetched, no facilitator call, no
 *     reservation, task FAILED.
 *
 * Also proves the mount fails closed when absent (tasks 503, card and
 * JSON-RPC fall through to the pairing 404) and that the pairing routes
 * served by the same handler are unaffected.
 *
 * No chain, no broadcast, no real keys: all signers are in-test Ed25519
 * keypairs in the in-memory key store, the nonce is injected (fixed 7),
 * and real time is used so the signed transaction's expiry passes
 * preflight.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-tasks-mount.test.mts
 */

import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, ok } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { PolicyEngine, InMemoryPolicyBackend } from '../src/pairing/policyEngine.js';
import { createAgentPaymentPayloadFactory, agentWalletsPort } from '../src/x402/agentSenderSigning.js';
import { preflightPaymentPayload, type ConsumerFacilitator, type VerifyResponse, type SettleResponse } from '../src/payments/x402.js';
import type { ChainTransferSummary, ChainVerifier } from '../src/x402/provider.js';
import { buildAgentTrustAgentCard, a2aAgentBasePath } from '../src/a2a/agentCard.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { A2AServer } from '../src/a2a/server.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor, a2aPaymentDigest, type A2APaymentExecutor } from '../src/a2a/payment.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_ACCOUNT = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const PROVIDER_AGENT_ID = '1004';
const CALLER_AGENT_ID = 'agent-1';
const NOT_READY_AGENT_ID = 'agent-2';
const ALLOWLIST_AGENT_ID = 'agent-e';
const TEST_BLOCK = 51107042;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── test facilitator double (tests only) ────────────────────────────────────

/**
 * In-memory facilitator: verify runs the REAL preflight, settle is
 * idempotent on the payment digest with a deterministic tx hash, and
 * getPaymentDetail serves the stored record (block included) so the
 * server's attribution cross-check runs.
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

// ── test chain verifier double (tests only) ─────────────────────────────────

/**
 * Chain verifier fixture: returns a canned FINALIZED summary matching
 * the paid flow (sender = the caller agent's account, recipient = the
 * provider payTo, amount 1 µCCD, Testnet, sponsor = the facilitator fee
 * payer).
 */
class TestChainVerifier implements ChainVerifier {
  readonly calls: string[] = [];
  async readTransfer(txHash: string): Promise<ChainTransferSummary> {
    this.calls.push(txHash);
    return {
      status: 'finalized',
      failed: false,
      sender: AGENT_ACCOUNT,
      sponsor: FEE_PAYER,
      recipient: PAY_TO,
      amount: '1',
      network: CAIP2,
      blockHash: 'aa'.repeat(32),
    };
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

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = CALLER_AGENT_ID) {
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

interface World {
  dir: string;
  origin: string;
  baseUrl: string;
  bareOrigin: string;
  client: ReturnType<typeof createA2AClient>;
  executor: A2APaymentExecutor;
  facilitator: TestFacilitator;
  chainVerifier: TestChainVerifier;
  taskStore: A2ATaskStore;
  permissions: PermissionManager;
  callerWalletId: string;
  notReadyWalletId: string;
  allowlistWalletId: string;
  nonceCalls: { count: number };
  factoryCalls: { count: number };
  observedPendingAtSigning: Array<{ amount: string; status: string }> | null;
  echoTaskId: string | null;
  close: () => Promise<void>;
}

/**
 * One pairing server (real loopback HTTP) with the A2A server mounted,
 * plus a second pairing server with no A2A options (fail-closed
 * reference). Caller agent-1 is fully ready; agent-2 is funded but has
 * no permission (readiness gate refuses it); agent-e is ready except its
 * allowlist excludes the provider payTo (reservation gate refuses it).
 */
function paymentPolicy(): PolicyEngine {
  const e = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => Date.now() });
  for (const agentId of [PROVIDER_AGENT_ID, CALLER_AGENT_ID]) {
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

async function buildWorld(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-mount-'));
  const stateDbPath = join(dir, 'state.db');
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  for (const agentId of [CALLER_AGENT_ID, NOT_READY_AGENT_ID, ALLOWLIST_AGENT_ID, PROVIDER_AGENT_ID]) {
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

  const callerWalletId = await provisionReady(CALLER_AGENT_ID, AGENT_ACCOUNT);
  const allowlistWalletId = await provisionReady(ALLOWLIST_AGENT_ID, AGENT_ACCOUNT);
  const notReadyProvisioned = await provisionWallet(mgr, OWNER, NOT_READY_AGENT_ID);
  const notReadyWalletId = (notReadyProvisioned as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(notReadyWalletId, 1_000_000n, FEE_PAYER);
  const providerProvisioned = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
  const providerWalletId = (providerProvisioned as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);
  await grantPermissionAs(permissions, CALLER_AGENT_ID, 'bounded_auto');
  await grantPermissionAs(permissions, ALLOWLIST_AGENT_ID, 'bounded_auto', [OWNER]); // allowlist excludes payTo
  // Agent-2 deliberately gets NO permission.
  ok(mgr.getPaymentReadiness(callerWalletId).ready, 'agent-1 wallet is payment-ready (real gate)');
  ok(!mgr.getPaymentReadiness(notReadyWalletId).ready, 'agent-2 wallet is NOT payment-ready (no permission)');
  ok(mgr.getPaymentReadiness(allowlistWalletId).ready, 'agent-e wallet is payment-ready (allowlist is checked at reservation, not readiness)');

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
    origin: '',
    baseUrl: '',
    bareOrigin: '',
    client: null as unknown as ReturnType<typeof createA2AClient>,
    executor: null as unknown as A2APaymentExecutor,
    facilitator,
    chainVerifier: new TestChainVerifier(),
    taskStore: null as unknown as A2ATaskStore,
    permissions,
    callerWalletId,
    notReadyWalletId,
    allowlistWalletId,
    nonceCalls,
    factoryCalls: { count: 0 },
    observedPendingAtSigning: null as Array<{ amount: string; status: string }> | null,
    echoTaskId: null as string | null,
    close: async () => { /* replaced below */ },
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
  const policy = paymentPolicy();
  world.executor = createAgentTrustPaymentExecutor({
    permissions,
    facilitator,
    createPaymentPayload: spiedFactory,
    authorize: (a: { agentId: string; ownerWalletAddress: string; network: string; payTo: string; amountMicroCcd: string; resourceUrl: string }) => { const d = policy.decide({ agentId: a.agentId, owner: a.ownerWalletAddress, action: 'payment.authorize', resource: 'reverse_text', network: a.network, amountMicroCcd: a.amountMicroCcd, recipient: a.payTo }); return d.result === 'ALLOW' ? { ok: true as const } : { ok: false as const, reason: 'policy_' + d.result.toLowerCase() + ':' + d.reasonCode }; },
  });

  const minimalDeps = () => ({
    store: pairing,
    session: new WalletSession(),
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
    config: { network: CAIP2, defaultAgentId: PROVIDER_AGENT_ID },
  });

  // Mounted server: bind first so the card carries the real origin.
  const httpServer = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrl = `${origin}${a2aAgentBasePath(PROVIDER_AGENT_ID)}`;
  const card = buildAgentTrustAgentCard({ agentId: PROVIDER_AGENT_ID, origin, payTo: PAY_TO });
  const taskStore = new A2ATaskStore({ path: stateDbPath });
  const a2a = new A2AServer({
    agentId: PROVIDER_AGENT_ID,
    agentCard: card,
    basePath: a2aAgentBasePath(PROVIDER_AGENT_ID),
    taskStore,
    facilitator,
    payTo: PAY_TO,
    feePayer: FEE_PAYER,
    network: CAIP2,
    chainVerifier: world.chainVerifier,
    policy: policy as never,
    policyOwner: OWNER,
  });
  httpServer.on('request', createPairingHandler({ ...minimalDeps(), a2aTasks: taskStore, a2aServer: a2a }));

  // Bare server: same pairing handler with no A2A options.
  const bareServer = createServer();
  await new Promise<void>((resolve) => bareServer.listen(0, '127.0.0.1', () => resolve()));
  const bareAddr = bareServer.address() as { port: number };
  const bareOrigin = `http://127.0.0.1:${bareAddr.port}`;
  bareServer.on('request', createPairingHandler({ ...minimalDeps() }));

  world.origin = origin;
  world.baseUrl = baseUrl;
  world.bareOrigin = bareOrigin;
  world.client = createA2AClient({ baseUrl });
  world.taskStore = taskStore;
  world.close = () =>
    new Promise<void>((resolve) => {
      httpServer.close(() => {
        bareServer.close(() => {
          taskStore.close();
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      });
    });
  return world;
}

function reservationsOf(w: World, agentId: string): Array<{ amount: string; status: string }> {
  const perm = w.permissions.getPermission(OWNER, agentId, CAIP2);
  return [...(perm?.reservations.values() ?? [])].map((r) => ({ amount: String(r.amount), status: r.status }));
}

async function getJson(base: string, path: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function postJson(base: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const w = await buildWorld();

test('mount: discovery — AgentCard served through the pairing server', async () => {
    const card = await w.client.discoverCard();
    ok(card.skills.some((s) => s.id === 'echo'), 'card advertises the free echo skill');
    ok(card.skills.some((s) => s.id === 'reverse_text'), 'card advertises the paid reverse_text skill');
    eq(card.supportedInterfaces[0]?.url, `${w.baseUrl}/jsonrpc`, 'card JSON-RPC URL names the pairing origin');
    const res = await fetch(`${w.baseUrl}/.well-known/agent-card.json`);
    eq(res.status, 200, 'raw card fetch is 200');
    eq(res.headers.get('a2a-version'), '1.0', 'card carries the A2A version header');
  });

  test('mount: execution — free skill completes through the pairing JSON-RPC', async () => {
    const sent = await w.client.sendMessage({
      text: 'hello mount',
      skillId: 'echo',
      callerAgentId: CALLER_AGENT_ID,
      callerWalletId: w.callerWalletId,
    });
    if (!('task' in sent)) throw new Error('free skill returned no task');
    const task = sent.task;
    eq(task.status.state, 'TASK_STATE_COMPLETED', 'echo task completes');
    ok(JSON.stringify(task).includes('hello mount'), 'echo artifact carries the input verbatim');
    w.echoTaskId = task.id;
    const again = await w.client.getTask(task.id);
    eq(again.status.state, 'TASK_STATE_COMPLETED', 'GetTask through the mount returns the completed task');
    const listed = await w.client.listTasks({});
    ok(listed.tasks.some((t) => t.id === task.id), 'ListTasks through the mount discovers the task');
  });

  test('mount: status — task records readable through the pairing tasks API', async () => {
    if (!w.echoTaskId) throw new Error('echo task id missing (execution test must run first)');
    const list = await getJson(w.origin, `/api/a2a/tasks?providerAgentId=${PROVIDER_AGENT_ID}`);
    eq(list.status, 200, 'tasks list is 200');
    eq(list.json['ok'], true, 'tasks list ok');
    ok((list.json['total'] as number) >= 1, 'tasks list is non-empty');
    ok(((list.json['tasks'] as Array<Record<string, unknown>>)).some((r) => r['taskId'] === w.echoTaskId), 'tasks list contains the mounted echo task');
    const detail = await getJson(w.origin, `/api/a2a/tasks/${w.echoTaskId}`);
    eq(detail.status, 200, 'task detail is 200');
    eq(detail.json['taskState'], 'TASK_STATE_COMPLETED', 'detail reports the completed state');
    ok(Array.isArray(detail.json['events']), 'detail carries the task events');
    ok(((detail.json['events'] as unknown[]).length) >= 1, 'detail carries at least the creation event');
    const missing = await getJson(w.origin, '/api/a2a/tasks/no-such-task');
    eq(missing.status, 404, 'unknown task id is 404');
    eq(missing.json['error'], 'task_not_found', 'unknown task id names task_not_found');
  });

  test('mount: status — a foreign provider filter is refused even with no session gate wired', async () => {
    if (!w.echoTaskId) throw new Error('echo task id missing (execution test must run first)');
    const foreign = await getJson(w.origin, '/api/a2a/tasks?providerAgentId=1500');
    eq(foreign.status, 403, 'foreign provider filter is 403');
    const own = await getJson(w.origin, `/api/a2a/tasks?providerAgentId=${PROVIDER_AGENT_ID}`);
    eq(own.status, 200, 'own-provider filter is still 200');
    ok(((own.json['tasks'] as Array<Record<string, unknown>>)).some((r) => r['taskId'] === w.echoTaskId), 'own-provider filter still returns the mounted echo task');
  });

  test('mount: settlement — paid skill settles through the pairing server, record visible on the mount', async () => {
    const before = {
      factory: w.factoryCalls.count,
      nonce: w.nonceCalls.count,
      settle: w.facilitator.settleCalls,
      verify: w.facilitator.verifyCalls,
      records: w.facilitator.records.size,
      chain: w.chainVerifier.calls.length,
    };
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.callerWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    eq(result.paid, true, 'paid task completes after settlement');
    eq(result.task.status.state, 'TASK_STATE_COMPLETED', 'paid task is COMPLETED');
    eq(result.receipts.length, 1, 'one settlement receipt');
    ok(JSON.stringify(result.task).includes('cba'), 'paid skill executed: reversal present');
    eq(w.factoryCalls.count - before.factory, 1, 'signing factory invoked exactly once');
    eq(w.nonceCalls.count - before.nonce, 1, 'exactly one nonce fetch (one signing)');
    ok(w.facilitator.settleCalls - before.settle >= 1, 'facilitator settle called (executor + server idempotent settle)');
    ok(w.facilitator.verifyCalls - before.verify >= 1, 'facilitator verify called by the server');
    eq(w.facilitator.records.size - before.records, 1, 'one facilitator settlement record');
    const recs = [...w.facilitator.records.values()];
    const rec = recs[recs.length - 1] as { agentId: string | null; walletId: string | null };
    eq(rec.agentId, CALLER_AGENT_ID, 'facilitator record attributes agent-1');
    eq(rec.walletId, w.callerWalletId, 'facilitator record attributes agent-1 wallet');
    ok(w.chainVerifier.calls.length - before.chain >= 1, 'independent chain verification ran');
    // Observed INSIDE the factory, at signing time: the reservation was
    // already there — the executor reserved before it built the payload.
    ok(w.observedPendingAtSigning !== null, 'the factory observed the reservation state at signing time');
    eq(w.observedPendingAtSigning?.length, 1, 'exactly one reservation existed at signing time');
    eq(w.observedPendingAtSigning?.[0]?.amount, '1', 'the reservation at signing time is for the requirement amount (1 µCCD)');
    eq(w.observedPendingAtSigning?.[0]?.status, 'pending', 'the reservation at signing time is pending');
    const after = reservationsOf(w, CALLER_AGENT_ID);
    eq(after.filter((r) => r.status === 'finalized').length, 1, 'one reservation finalized by the settle lifecycle');
    eq(after.filter((r) => r.status === 'pending').length, 0, 'no reservation left pending after settle');
    // The settled record is visible through the MOUNTED status API.
    const detail = await getJson(w.origin, `/api/a2a/tasks/${result.task.id}`);
    eq(detail.status, 200, 'settled task detail is 200');
    eq(detail.json['paymentStatus'], 'settled', 'mounted record reports the payment settled');
    eq(detail.json['taskState'], 'TASK_STATE_COMPLETED', 'mounted record reports the task completed');
    ok(/^[0-9a-f]{64}$/.test(String(detail.json['txHash'] ?? '')), 'mounted record carries the settlement tx hash');
    eq(detail.json['block'], TEST_BLOCK, 'mounted record carries the settlement block');
  });

  test('NEGATIVE mount: readiness failure — not-ready wallet refused, signing factory NEVER invoked', async () => {
    const before = {
      factory: w.factoryCalls.count,
      nonce: w.nonceCalls.count,
      settle: w.facilitator.settleCalls,
      verify: w.facilitator.verifyCalls,
    };
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: NOT_READY_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.notReadyWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    eq(result.paid, false, 'not-ready payment is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'refused payment fails the task');
    eq(w.factoryCalls.count - before.factory, 0, 'SIGNING FACTORY NEVER INVOKED — the pre-check refused first');
    eq(w.nonceCalls.count - before.nonce, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls - before.settle, 0, 'facilitator settle never called');
    eq(w.facilitator.verifyCalls - before.verify, 0, 'facilitator verify never called');
    eq(reservationsOf(w, NOT_READY_AGENT_ID).length, 0, 'no reservation was created for the refused payment');
    const detail = await getJson(w.origin, `/api/a2a/tasks/${result.task.id}`);
    eq(detail.json['taskState'], 'TASK_STATE_FAILED', 'mounted record reports the refused task failed');
  });

  test('NEGATIVE mount: reservation failure — recipient outside allowlist refused, signing factory NEVER invoked', async () => {
    const before = {
      factory: w.factoryCalls.count,
      nonce: w.nonceCalls.count,
      settle: w.facilitator.settleCalls,
      verify: w.facilitator.verifyCalls,
    };
    const result = await sendTaskWithPayment(w.client, {
      text: 'abc',
      skillId: 'reverse_text',
      agent: { agentId: ALLOWLIST_AGENT_ID, ownerWalletAddress: OWNER, network: CAIP2 },
      walletId: w.allowlistWalletId,
      payment: w.executor,
      expectedPayTo: PAY_TO,
    });
    eq(result.paid, false, 'payment to a non-allowlisted recipient is not paid');
    eq(result.task.status.state, 'TASK_STATE_FAILED', 'refused payment fails the task');
    eq(w.factoryCalls.count - before.factory, 0, 'SIGNING FACTORY NEVER INVOKED — the reservation gate refused first');
    eq(w.nonceCalls.count - before.nonce, 0, 'no nonce fetched — nothing signed');
    eq(w.facilitator.settleCalls - before.settle, 0, 'facilitator settle never called');
    eq(w.facilitator.verifyCalls - before.verify, 0, 'facilitator verify never called');
    eq(reservationsOf(w, ALLOWLIST_AGENT_ID).length, 0, 'no reservation was created for the refused payment');
  });

  test('mount absent fails closed: tasks 503, card and JSON-RPC fall through to the pairing 404', async () => {
    const tasks = await getJson(w.bareOrigin, '/api/a2a/tasks');
    eq(tasks.status, 503, 'tasks list without the store is 503');
    eq(tasks.json['error'], 'a2a_tasks_unavailable', 'tasks list names a2a_tasks_unavailable');
    const card = await getJson(w.bareOrigin, `${a2aAgentBasePath(PROVIDER_AGENT_ID)}/.well-known/agent-card.json`);
    eq(card.status, 404, 'card without the server is the pairing 404');
    eq(card.json['error'], 'not found', 'card 404 is the pairing shape');
    const rpc = await postJson(w.bareOrigin, `${a2aAgentBasePath(PROVIDER_AGENT_ID)}/jsonrpc`, { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } });
    eq(rpc.status, 404, 'JSON-RPC without the server is the pairing 404');
    eq(rpc.json['error'], 'not found', 'JSON-RPC 404 is the pairing shape');
    const wrongAgent = await getJson(w.origin, '/a2a/agents/9999/.well-known/agent-card.json');
    eq(wrongAgent.status, 404, 'another agent card is not served by this mount');
    eq(wrongAgent.json['error'], 'not found', 'wrong-agent card 404 is the pairing shape, not the A2A server');
  });

  test('no regression: pairing routes still served by the same handler', async () => {
    const config = await getJson(w.origin, '/api/config');
    eq(config.status, 200, 'config is 200');
    eq(config.json['defaultAgentId'], PROVIDER_AGENT_ID, 'config still names the configured agent');
    eq(config.json['network'], CAIP2, 'config still names the network');
    const status = await getJson(w.origin, '/api/status');
    eq(status.status, 200, 'status is 200');
    eq(status.json['ok'], true, 'status ok');
    const skills = await getJson(w.origin, '/api/skills');
    eq(skills.status, 503, 'skills without the dep still fail closed');
    eq(skills.json['error'], 'skills_unavailable', 'skills 503 names skills_unavailable');
    const unknown = await getJson(w.origin, '/api/definitely-not-a-route');
    eq(unknown.status, 404, 'unknown pairing path is still 404');
    eq(unknown.json['error'], 'not found', 'unknown pairing path keeps the pairing 404 shape');
  });

// ── runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
try {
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
} finally {
  await w.close();
}
console.log(`\na2a-tasks-mount: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
