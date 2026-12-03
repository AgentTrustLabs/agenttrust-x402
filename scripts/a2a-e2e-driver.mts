/**
 * Agent A driver for the A2A cross-process E2E test (`test/a2a-cross-process.test.mts`).
 *
 * This is a SEPARATE PROCESS from the provider A2A server (Agent B,
 * `scripts/a2a-server.mts`) and from the parent test. It is the calling
 * agent: it owns its own temp state DB + its own dedicated wallet, and it
 * drives the flow through the real A2A client (`src/a2a/client.ts`) +
 * `sendTaskWithPayment` + `discoverAgent`.
 *
 * It never signs for Agent B, never touches B's state DB for writing, and
 * never settles on a real chain: settlement goes through the TEST
 * FACILITATOR DOUBLE (an HTTP service hosted by the parent test), whose
 * tx hash is deterministic (sha256 of the payment digest) and is labeled
 * as a test-double value everywhere it appears. This is NOT a real
 * Concordium Testnet settlement.
 *
 * Because B runs the REAL launcher (`scripts/a2a-server.mts`), B's A2A
 * server enforces the independent chain-verification gate: after
 * the facilitator settles, B reads the tx back from Concordium Testnet
 * through the real ConcordiumChainVerifier. The test-double tx hash
 * exists nowhere on chain, so the gate returns 'unavailable' and the
 * paid task stays INPUT_REQUIRED (outcome unknown) — the paid skill is
 * NEVER executed on a test-double settlement. That is the correct
 * fail-closed behaviour, and step 4 asserts it. Paid completion is
 * covered in-process (`test/a2a-server-client.test.mts`, chain fixture)
 * and per-case (`test/a2a-chain-verification.test.mts`).
 *
 * Usage (spawned by the parent test; do not run by hand against a live server):
 *   node node_modules/tsx/dist/cli.mjs scripts/a2a-e2e-driver.mts \
 *     --server-base-url http://127.0.0.1:<port>/a2a/agents/1004 \
 *     --provider-state-db <B's state DB path> \
 *     --state-db <A's own state DB path> \
 *     --facilitator-url http://127.0.0.1:<port> \
 *     --owner <token 1004 owner account> \
 *     --out <result JSON path>
 *
 * Task API authentication: the driver presents the bearer token from
 * $AGENTTRUST_A2A_TASK_TOKEN (the same value the server was started
 * with) on every task call. Paid calls also pass the provider account
 * learned at discovery as the expected recipient, so the client
 * validates the provider's payment demand before paying.
 *
 * The result JSON is written to --out (never to stdout — stdout stays
 * clean for the parent's spawn plumbing). Progress goes to stderr.
 * Exit 0 when every step passed; exit 1 with {ok:false, error, step}
 * in the result file otherwise.
 */

import { generateKeyPairSync, createHash, sign as edSign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { createAgentPaymentPayloadFactory, agentWalletsPort } from '../src/x402/agentSenderSigning.js';
import { createHttpFacilitator } from '../src/payments/x402Sdk.js';
import { createA2AClient, sendTaskWithPayment } from '../src/a2a/client.js';
import { createAgentTrustPaymentExecutor } from '../src/a2a/payment.js';
import { discoverAgent } from '../src/a2a/discovery.js';
import { validateAgentCard } from '../src/a2a/agentCard.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796'; // Testnet genesis hash (public value)
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
/** Synthetic but validly-encoded Concordium address (fixture-only, agent-1's own account). */
function syntheticAddress(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  const bytes = new Uint8Array(digest).buffer as ArrayBuffer;
  const address = AccountAddress.fromBuffer(bytes);
  const base58 = address.toString();
  if (base58.length !== 50) throw new Error(`synthetic address for ${seed} is not 50 chars`);
  return base58;
}
const AGENT_ACCOUNT = syntheticAddress('agenttrust-test-agent-1');
const NOT_READY_ACCOUNT = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S'; // isolated test account (not the owner wallet)
const CALLER_AGENT_ID = 'agent-1';
const NOT_READY_AGENT_ID = 'agent-2';

function log(msg: string): void {
  console.error(`[a2a-e2e-driver] ${msg}`);
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} requires a value`);
    out[key] = value;
    i++;
  }
  return out;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function eq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}\n  expected: ${String(expected)}\n  actual  : ${String(actual)}`);
  }
}

interface FacilitatorCounts {
  verifyCalls: number;
  settleCalls: number;
  detailCalls: number;
  supportedCalls: number;
  records: number;
}

async function facilitatorCounts(facilitatorUrl: string): Promise<FacilitatorCounts> {
  const res = await fetch(`${facilitatorUrl.replace(/\/+$/, '')}/__test__/counts`);
  if (!res.ok) throw new Error(`facilitator counts endpoint HTTP ${res.status}`);
  return (await res.json()) as FacilitatorCounts;
}

function makeTestKey(address = OWNER) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string): Promise<void> {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey(walletAddress);
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const paired = await store.verifyAndPair({
    agentId,
    walletAddress,
    challengeId: c.id,
    signature: sig,
    accountInfo: accountInfo as never,
    network: CAIP2,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  assert(paired.ok, `seed pairing for ${agentId} failed`);
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = CALLER_AGENT_ID) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner,
    agentId: agent,
    network: CAIP2,
    genesisHash: GENESIS_HASH,
    pairingId: 'p1',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
}

async function grantPermission(permissions: PermissionManager, agentId: string): Promise<void> {
  const { signer, accountInfo } = makeTestKey();
  const challenge = permissions.issueChallenge({ walletAddress: OWNER, agentId, network: CAIP2, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const granted = await permissions.grantPermission({
    walletAddress: OWNER,
    agentId,
    network: CAIP2,
    pairingId: 'p1',
    limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: null,
    policy: 'bounded_auto',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
  assert(granted.ok, `grant permission for ${agentId} failed`);
}

async function main(): Promise<Record<string, unknown>> {
  const args = parseArgs(process.argv.slice(2));
  const serverBaseUrl = args['server-base-url'];
  const providerStateDb = args['provider-state-db'];
  const stateDb = args['state-db'];
  const facilitatorUrl = args['facilitator-url'];
  const outPath = args['out'];
  assert(serverBaseUrl, '--server-base-url is required');
  assert(providerStateDb, '--provider-state-db is required');
  assert(stateDb, '--state-db is required');
  assert(facilitatorUrl, '--facilitator-url is required');
  assert(outPath, '--out is required');
  const owner = args['owner'] ?? OWNER;

  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, owner, CALLER_AGENT_ID);
  await seedPairing(pairing, owner, NOT_READY_AGENT_ID);
  const permissions = new PermissionManager({ now });
  const mgr = new AgenticWalletManager({
    store: new WalletStore({ path: stateDb }),
    keyStore: new InMemoryWalletKeyStore(),
    permissions,
    pairingStore: pairing,
    // Fixture sponsor evidence: the test facilitator is "ready" by
    // construction. Without a provider the sponsor condition is 'unknown'
    // and no wallet is ever payment-ready — the driver failed its own
    // readiness assert until this was wired.
    sponsorReadiness: () => 'ready',
    now,
  });

  // Caller agent-1: fully ready (funded + agent credential deployed +
  // recovery credential verified) — the real readiness gate passes.
  // Readiness now includes the auto-policy permission, so grant it
  // before asserting the gate passes (same fix as the A2A test
  // fixtures).
  const caller = await provisionWallet(mgr, owner, CALLER_AGENT_ID);
  assert(caller.ok, 'provision agent-1 failed');
  const callerWalletId = (caller as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(callerWalletId, 1_000_000n, AGENT_ACCOUNT);
  mgr.recordDeploymentStatus(callerWalletId, 'step1_deployed');
  mgr.recordRecoveryStatus(callerWalletId, 'verified');
  await grantPermission(permissions, CALLER_AGENT_ID);
  assert(mgr.getPaymentReadiness(callerWalletId).ready, 'agent-1 wallet is not payment-ready (real gate)');
  // Not-ready agent-2: funded but no agent credential, no verified
  // recovery credential — the readiness gate must refuse it.
  const notReady = await provisionWallet(mgr, owner, NOT_READY_AGENT_ID);
  assert(notReady.ok, 'provision agent-2 failed');
  const notReadyWalletId = (notReady as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(notReadyWalletId, 1_000_000n, NOT_READY_ACCOUNT);
  assert(!mgr.getPaymentReadiness(notReadyWalletId).ready, 'agent-2 wallet is unexpectedly payment-ready');

  const getNextNonce = async (_sender: string): Promise<number> => 7;
  const port = agentWalletsPort(mgr);
  const factory = createAgentPaymentPayloadFactory({ wallets: port, getNextNonce, now });
  const executor = createAgentTrustPaymentExecutor({
    permissions,
    facilitator: createHttpFacilitator({ url: facilitatorUrl }),
    createPaymentPayload: factory,
  });
  const client = createA2AClient({
    baseUrl: serverBaseUrl,
    ...(process.env.AGENTTRUST_A2A_TASK_TOKEN
      ? { taskToken: process.env.AGENTTRUST_A2A_TASK_TOKEN }
      : {}),
  });
  const result: Record<string, unknown> = {
    callerWalletId,
    notReadyWalletId,
    callerAccount: AGENT_ACCOUNT,
    notReadyAccount: NOT_READY_ACCOUNT,
  };

  // 1. Discovery: Agent A discovers Agent B via AgentTrust discovery.
  log('step 1: discoverAgent');
  const found = await discoverAgent({ baseUrl: serverBaseUrl, stateDbPath: providerStateDb });
  eq(found.agentId, '1004', 'discovered agent id');
  eq(found.verified, true, 'discovery verified');
  eq(found.card.name, 'AgentTrust Agent #1004', 'card name');
  assert(found.wallet !== null, 'AgentTrust wallet record found for agent 1004');
  const providerWalletId = found.wallet?.walletId ?? '';
  const providerAccount = found.wallet?.accountAddress ?? '';
  assert(providerAccount.length > 0, 'provider wallet has an on-chain account (payTo)');
  eq(found.cis8004?.tokenId, 1004, 'CIS-8004 token id is 1004');
  eq(found.cis8004?.ownerAccount, owner, 'CIS-8004 owner is the token 1004 owner');
  eq(found.x402Extension.declared, true, 'x402 extension declared');
  eq(found.x402Extension.required, true, 'x402 extension required');
  const echoSkill = found.skills.find((s) => s.id === 'echo');
  const reverseSkill = found.skills.find((s) => s.id === 'reverse_text');
  eq(echoSkill?.paid, false, 'echo is free');
  eq(reverseSkill?.paid, true, 'reverse_text is paid');
  eq(reverseSkill?.priceMicroCcd, '1', 'reverse_text price is 1 µCCD');
  result['discovery'] = {
    agentId: found.agentId,
    cardName: found.card.name,
    verified: found.verified,
    providerWalletId,
    providerAccount,
    cis8004TokenId: found.cis8004?.tokenId,
    skills: found.skills,
    x402Declared: found.x402Extension.declared,
    x402Required: found.x402Extension.required,
    checks: found.checks,
  };

  // 2. Card fetch + validation through the client.
  log('step 2: discoverCard');
  const card = await client.discoverCard();
  const problems = validateAgentCard(card);
  eq(problems.length, 0, `card validates (problems: ${problems.join('; ')})`);
  eq(card.version, '1.0.0', 'card version is 1.0.0 (the agent version)');
  assert((card.skills?.length ?? 0) >= 2, 'card carries at least the two skills');
  result['card'] = {
    name: card.name,
    version: card.version,
    url: card.supportedInterfaces?.[0]?.url ?? null,
    skills: card.skills.map((s) => s.id),
    capabilities: card.capabilities,
  };

  // 3. Free task: echo, COMPLETED with a real artifact, zero facilitator calls.
  log('step 3: free task (echo)');
  const countsBeforeFree = await facilitatorCounts(facilitatorUrl);
  const free = await client.sendMessage({
    text: 'hello cross-process world',
    skillId: 'echo',
    callerAgentId: CALLER_AGENT_ID,
    callerWalletId,
  });
  assert('task' in free, 'free skill returns a task');
  const freeTask = free.task;
  eq(freeTask.status.state, 'TASK_STATE_COMPLETED', 'echo completes');
  const freeArtifact = freeTask.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text;
  eq(freeArtifact, 'hello cross-process world', 'free artifact is the echoed input');
  const freeFetched = await client.getTask(freeTask.id);
  eq(freeFetched.status.state, 'TASK_STATE_COMPLETED', 'GetTask returns the completed free task');
  eq(freeFetched.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text, 'hello cross-process world', 'GetTask artifact matches');
  const countsAfterFree = await facilitatorCounts(facilitatorUrl);
  eq(countsAfterFree.verifyCalls - countsBeforeFree.verifyCalls, 0, 'free task: zero new facilitator verify calls');
  eq(countsAfterFree.settleCalls - countsBeforeFree.settleCalls, 0, 'free task: zero new facilitator settle calls');
  result['freeTask'] = {
    taskId: freeTask.id,
    state: freeTask.status.state,
    artifactText: freeArtifact,
    verifyDelta: countsAfterFree.verifyCalls - countsBeforeFree.verifyCalls,
    settleDelta: countsAfterFree.settleCalls - countsBeforeFree.settleCalls,
  };

  // 3b. Streaming free task (SSE): proves streaming works across processes.
  log('step 3b: streaming free task (echo via SSE)');
  const streamStates: string[] = [];
  let streamArtifact = '';
  for await (const event of client.sendMessageStream({
    text: 'stream me',
    skillId: 'echo',
    callerAgentId: CALLER_AGENT_ID,
    callerWalletId,
  })) {
    if ('task' in event && event.task) streamStates.push(event.task.status.state);
    if ('statusUpdate' in event && event.statusUpdate) streamStates.push(event.statusUpdate.status.state);
    if ('artifactUpdate' in event && event.artifactUpdate) {
      streamArtifact = event.artifactUpdate.artifact.parts.find((p) => typeof p.text === 'string')?.text ?? '';
    }
  }
  assert(streamStates.includes('TASK_STATE_COMPLETED'), `stream reaches COMPLETED (saw: ${streamStates.join(',')})`);
  eq(streamArtifact, 'stream me', 'stream artifact is the echoed input');
  const streamList = await client.listTasks({ status: 'TASK_STATE_COMPLETED' });
  assert(streamList.tasks.length >= 2, 'ListTasks shows the completed tasks');
  result['streamTask'] = { states: streamStates, artifactText: streamArtifact };

  // 4. Paid task: reverse_text, paid via agent-1's DEDICATED wallet.
  // The executor settles through the TEST FACILITATOR DOUBLE, but B's
  // real chain gate cannot confirm the test-double tx hash on chain, so
  // the paid task MUST stay INPUT_REQUIRED (outcome unknown) and the
  // skill MUST NOT execute. This is the fail-closed gate working: a
  // facilitator settlement that is not a real chain settlement never
  // releases a paid skill.
  log('step 4: paid task (reverse_text) — expect fail-closed on the chain gate');
  const countsBeforePaid = await facilitatorCounts(facilitatorUrl);
  const paid = await sendTaskWithPayment(client, {
    text: 'abc',
    skillId: 'reverse_text',
    agent: { agentId: CALLER_AGENT_ID, ownerWalletAddress: owner, network: CAIP2 },
    walletId: callerWalletId,
    payment: executor,
    expectedPayTo: providerAccount,
  });
  eq(paid.paid, false, 'paid task reports paid:false — the test-double settlement is not a chain settlement');
  eq(paid.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'paid task stays INPUT_REQUIRED (chain evidence unavailable, outcome unknown)');
  eq(paid.receipts.length, 0, 'paid task has no receipts (never recorded as settled)');
  assert(!paid.task.artifacts || paid.task.artifacts.length === 0, 'paid task has no artifact — the skill was never executed');
  const paidMessage = String(paid.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
  assert(paidMessage.includes('cannot be confirmed on chain'), `waiting message names the chain ambiguity (got: ${paidMessage})`);
  eq(paid.requirement?.amount, '1', 'requirement amount is 1 µCCD');
  eq(paid.requirement?.payTo, providerAccount, 'requirement payTo is the provider account');
  const paidFetched = await client.getTask(paid.task.id);
  eq(paidFetched.status.state, 'TASK_STATE_INPUT_REQUIRED', 'GetTask still shows the paid task awaiting verified payment');
  assert(!paidFetched.artifacts || paidFetched.artifacts.length === 0, 'GetTask shows no artifact for the unverified paid task');
  const countsAfterPaid = await facilitatorCounts(facilitatorUrl);
  // The facilitator DID settle (the gate runs AFTER settle): verify +2,
  // settle +2 (executor + B idempotent replay), detail +2 (one
  // pre-settle confirmation read + one post-settle attribution
  // cross-check read), records +1.
  // The gate, not the facilitator, is what refused the skill.
  eq(countsAfterPaid.verifyCalls - countsBeforePaid.verifyCalls, 2, 'paid task: verify called twice (driver executor + B server)');
  eq(countsAfterPaid.settleCalls - countsBeforePaid.settleCalls, 2, 'paid task: settle called twice (driver executor + B idempotent replay)');
  eq(countsAfterPaid.detailCalls - countsBeforePaid.detailCalls, 2, 'paid task: B read the facilitator record twice (pre-settle confirmation + post-settle attribution cross-check)');
  eq(countsAfterPaid.records - countsBeforePaid.records, 1, 'paid task: exactly one new facilitator payment record');
  result['paidTask'] = {
    taskId: paid.task.id,
    state: paid.task.status.state,
    paid: paid.paid,
    artifactText: null,
    receipts: paid.receipts.length,
    payTo: paid.requirement?.payTo,
    amount: paid.requirement?.amount,
    walletId: callerWalletId,
    senderAccount: AGENT_ACCOUNT,
    verifyDelta: countsAfterPaid.verifyCalls - countsBeforePaid.verifyCalls,
    settleDelta: countsAfterPaid.settleCalls - countsBeforePaid.settleCalls,
    detailDelta: countsAfterPaid.detailCalls - countsBeforePaid.detailCalls,
    recordsDelta: countsAfterPaid.records - countsBeforePaid.records,
    chainGate: 'chain evidence unavailable for the test-double tx hash — skill not executed (fail closed)',
  };

  // 5. Not-ready caller: refused honestly, zero settle calls.
  log('step 5: not-ready caller (agent-2)');
  const countsBeforeNotReady = await facilitatorCounts(facilitatorUrl);
  const notReadyResult = await sendTaskWithPayment(client, {
    text: 'abc',
    skillId: 'reverse_text',
    agent: { agentId: NOT_READY_AGENT_ID, ownerWalletAddress: owner, network: CAIP2 },
    walletId: notReadyWalletId,
    payment: executor,
    expectedPayTo: providerAccount,
  });
  eq(notReadyResult.paid, false, 'not-ready payment is not paid');
  eq(notReadyResult.task.status.state, 'TASK_STATE_FAILED', 'not-ready task is FAILED');
  const notReadyText = String(notReadyResult.task.status.message?.parts.find((p) => typeof p.text === 'string')?.text ?? '');
  assert(notReadyText.includes('wallet_not_payment_ready'), `failure names the readiness refusal (got: ${notReadyText})`);
  const countsAfterNotReady = await facilitatorCounts(facilitatorUrl);
  eq(countsAfterNotReady.settleCalls - countsBeforeNotReady.settleCalls, 0, 'not-ready: zero new facilitator settle calls');
  eq(countsAfterNotReady.verifyCalls - countsBeforeNotReady.verifyCalls, 0, 'not-ready: zero new facilitator verify calls');
  result['notReadyTask'] = {
    taskId: notReadyResult.task.id,
    state: notReadyResult.task.status.state,
    reason: notReadyText,
    settleDelta: countsAfterNotReady.settleCalls - countsBeforeNotReady.settleCalls,
    verifyDelta: countsAfterNotReady.verifyCalls - countsBeforeNotReady.verifyCalls,
  };

  // 6. Cancel: a paid task cancelled before payment reaches CANCELED, no settlement.
  log('step 6: cancel');
  const countsBeforeCancel = await facilitatorCounts(facilitatorUrl);
  const toCancel = await client.sendMessage({
    text: 'abc',
    skillId: 'reverse_text',
    callerAgentId: CALLER_AGENT_ID,
    callerWalletId,
  });
  assert('task' in toCancel, 'cancel target created');
  eq(toCancel.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'cancel target awaits payment');
  const canceled = await client.cancelTask(toCancel.task.id);
  eq(canceled.status.state, 'TASK_STATE_CANCELED', 'cancel moves INPUT_REQUIRED to CANCELED');
  const canceledFetched = await client.getTask(toCancel.task.id);
  eq(canceledFetched.status.state, 'TASK_STATE_CANCELED', 'GetTask still shows CANCELED');
  const countsAfterCancel = await facilitatorCounts(facilitatorUrl);
  eq(countsAfterCancel.settleCalls - countsBeforeCancel.settleCalls, 0, 'cancel: zero new facilitator settle calls');
  eq(countsAfterCancel.verifyCalls - countsBeforeCancel.verifyCalls, 0, 'cancel: zero new facilitator verify calls');
  result['cancelTask'] = {
    taskId: toCancel.task.id,
    state: canceled.status.state,
    settleDelta: countsAfterCancel.settleCalls - countsBeforeCancel.settleCalls,
    verifyDelta: countsAfterCancel.verifyCalls - countsBeforeCancel.verifyCalls,
  };

  // 7. ListTasks: all five tasks are visible from the client side.
  const all = await client.listTasks({});
  const ids = new Set(all.tasks.map((t) => t.id));
  const expectedIds = [
    (result['freeTask'] as { taskId: string }).taskId,
    (result['paidTask'] as { taskId: string }).taskId,
    (result['notReadyTask'] as { taskId: string }).taskId,
    (result['cancelTask'] as { taskId: string }).taskId,
  ];
  for (const id of expectedIds) assert(ids.has(id), `ListTasks contains ${id}`);
  assert(all.totalSize >= 5, `ListTasks total is at least 5 (got ${all.totalSize})`);
  result['listTasks'] = { totalSize: all.totalSize };

  result['ok'] = true;
  log('all driver steps passed');
  return result;
}

async function run(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const outPath = args['out'] as string;
  try {
    const result = await main();
    writeFileSync(outPath, JSON.stringify(result, null, 2));
  } catch (e) {
    const failure: Record<string, unknown> = {
      ok: false,
      error: (e as Error).message,
      stack: (e as Error).stack,
    };
    if (outPath) {
      try {
        writeFileSync(outPath, JSON.stringify(failure, null, 2));
      } catch {
        /* out path itself is broken; stderr carries the error */
      }
    }
    console.error(`[a2a-e2e-driver] FAILED: ${(e as Error).message}`);
    process.exit(1);
  }
}

void run();
