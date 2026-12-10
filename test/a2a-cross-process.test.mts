/**
 * A2A cross-process E2E test — Agent A ↔ Agent B over TWO TRULY SEPARATE
 * processes.
 *
 * Topology (three processes, all loopback, all temp state):
 *   1. Agent B (provider): a REAL `scripts/a2a-server.mts` process — its
 *      own temp state DB, its own wallet (agent 1004, on-chain account
 *      PAY_TO), skills echo (free) / reverse_text (paid 1 µCCD).
 *   2. Agent A (caller): a SEPARATE `scripts/a2a-e2e-driver.mts` process
 *      — its OWN temp state DB, its OWN dedicated wallet (agent-1), its
 *      own payment executor (real agent factory + real readiness gate +
 *      real permission gate). It drives the flow through the real A2A
 *      client + sendTaskWithPayment + discoverAgent, and writes its
 *      observed results as JSON to a file the parent test reads.
 *   3. Test facilitator double: an HTTP service hosted by THIS parent
 *      test process (loopback, ephemeral port). It verifies via the REAL
 *      preflight, settles idempotently on the payment digest with a
 *      deterministic tx hash (sha256 of the digest), and records
 *      attribution. BOTH the B server and the A driver reach it over
 *      HTTP through `createHttpFacilitator`.
 *
 * Settlement here is via the TEST FACILITATOR DOUBLE — the tx hash is a
 * deterministic test-double value (sha256 of the payment digest), NEVER
 * presented as a real chain transaction. This is NOT a real Concordium
 * Testnet settlement. No chain, no broadcast, no real keys: all signers
 * are in-test Ed25519 keypairs in the in-memory key store, the nonce is
 * injected (fixed 7), and real time is used so the signed transaction's
 * expiry passes preflight.
 *
 * Because Agent B runs the REAL launcher (`scripts/a2a-server.mts`), B's
 * A2A server enforces the independent chain-verification gate: after
 * the facilitator settles, B reads the tx back from Concordium Testnet
 * through the real ConcordiumChainVerifier. The test-double tx hash exists
 * nowhere on chain, so the gate returns 'unavailable' and the paid task
 * stays INPUT_REQUIRED (outcome unknown) with the facilitator's settle
 * evidence preserved — the paid skill is NEVER executed on a test-double
 * settlement. That is the correct fail-closed behaviour, and this test
 * asserts it across processes. Paid completion is covered in-process
 * (`test/a2a-server-client.test.mts`, chain fixture) and per-case
 * (`test/a2a-chain-verification.test.mts`).
 *
 * The B server is spawned with explicit --owner / --pay-to / --environment
 * local so no registry call and no env default is involved; the driver is
 * spawned with the same explicit --owner. The facilitator double runs on
 * an ephemeral port (never 8787), so the facilitator gate passes with
 * unset environment.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-cross-process.test.mts
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { preflightPaymentPayload, type ConsumerFacilitator } from '../src/payments/x402.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { a2aPaymentDigest } from '../src/a2a/payment.js';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const PROVIDER_AGENT_ID = '1004';
const CALLER_AGENT_ID = 'agent-1';
const NOT_READY_AGENT_ID = 'agent-2';
const TEST_BLOCK = 51107042;
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── test facilitator double over HTTP (tests only) ──────────────────────────

/**
 * HTTP facilitator double. Same semantics as the in-process double in
 * `test/a2a-server-client.test.mts`, but served over HTTP so two separate
 * processes (the B server and the A driver) can both reach it through
 * `createHttpFacilitator`:
 *   GET  /supported          — the kinds announcement (feePayer included)
 *   POST /verify             — REAL preflight; {isValid} / {isValid:false, …}
 *   POST /settle             — idempotent on the payment digest; deterministic
 *                              tx hash = sha256(digest); attribution recorded
 *                              first-writer-wins
 *   GET  /payment/:digest    — the stored record (block + attribution) or 404
 *   GET  /__test__/counts    — test hook: call counts + record count
 *
 * The tx hash is a TEST-DOUBLE value (deterministic, no chain). It is
 * labeled as such everywhere it is asserted or reported.
 */
interface FacilitatorRecord {
  digest: string;
  txHash: string;
  block: number;
  agentId: string | null;
  walletId: string | null;
}

class HttpTestFacilitator {
  readonly records = new Map<string, FacilitatorRecord>();
  verifyCalls = 0;
  settleCalls = 0;
  detailCalls = 0;
  supportedCalls = 0;
  readonly server: ReturnType<typeof createServer>;
  url = '';

  constructor() {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: (e as Error).message }));
        }
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim().length === 0) return {};
    return JSON.parse(text) as Record<string, unknown>;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/supported') {
      this.supportedCalls++;
      this.sendJson(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: FEE_PAYER } }] });
      return;
    }
    if (req.method === 'GET' && path === '/__test__/counts') {
      this.sendJson(res, 200, {
        verifyCalls: this.verifyCalls,
        settleCalls: this.settleCalls,
        detailCalls: this.detailCalls,
        supportedCalls: this.supportedCalls,
        records: this.records.size,
      });
      return;
    }
    if (req.method === 'POST' && path === '/verify') {
      this.verifyCalls++;
      const body = await this.readJson(req);
      const payload = body['paymentPayload'] as PaymentPayload;
      const requirements = body['paymentRequirements'] as PaymentRequirements;
      const pre = preflightPaymentPayload(payload, requirements, Math.floor(Date.now() / 1000));
      if (!pre.ok) {
        this.sendJson(res, 200, { isValid: false, invalidReason: 'preflight', invalidMessage: pre.reason });
        return;
      }
      this.sendJson(res, 200, { isValid: true });
      return;
    }
    if (req.method === 'POST' && path === '/settle') {
      this.settleCalls++;
      const body = await this.readJson(req);
      const payload = body['paymentPayload'] as PaymentPayload;
      const requirements = body['paymentRequirements'] as PaymentRequirements;
      const digest = a2aPaymentDigest(payload);
      const existing = this.records.get(digest);
      if (existing) {
        this.sendJson(res, 200, { success: true, transaction: existing.txHash, network: requirements.network, amount: requirements.amount });
        return;
      }
      const txHash = sha256(digest);
      this.records.set(digest, {
        digest,
        txHash,
        block: TEST_BLOCK,
        agentId: typeof body['agentId'] === 'string' ? (body['agentId'] as string) : null,
        walletId: typeof body['walletId'] === 'string' ? (body['walletId'] as string) : null,
      });
      const out = { success: true, transaction: txHash, network: requirements.network, amount: requirements.amount };
      this.sendJson(res, 200, out);
      return;
    }
    const detailMatch = path.match(/^\/payment\/([^/]+)$/);
    if (req.method === 'GET' && detailMatch) {
      this.detailCalls++;
      const rec = this.records.get(decodeURIComponent(detailMatch[1] as string));
      if (!rec) {
        this.sendJson(res, 404, { error: 'not found' });
        return;
      }
      this.sendJson(res, 200, { digest: rec.digest, transaction: rec.txHash, block: rec.block, agentId: rec.agentId, walletId: rec.walletId });
      return;
    }
    this.sendJson(res, 404, { ok: false, error: 'not_found', path });
  }
}

// ── stack fixtures (real modules, in-test keys) ─────────────────────────────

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
  ok(paired.ok, `seed pairing for ${agentId}`);
}

async function provisionWallet(mgr: AgenticWalletManager, owner = OWNER, agent = PROVIDER_AGENT_ID) {
  const { signer, accountInfo } = makeTestKey(owner);
  const challenge = createWalletChallenge({ ownerWalletAddress: owner, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(owner), challenge.message, signer as never);
  return mgr.provision({
    ownerWalletAddress: owner,
    agentId: agent,
    network: CAIP2,
    genesisHash: GENESIS,
    pairingId: 'p1',
    challenge,
    signature,
    accountInfo: accountInfo as never,
  });
}

/** Wait until `pred` returns true (polling), or throw with the captured output. */
async function waitFor(pred: () => boolean, timeoutMs: number, label: string, dump: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) throw new Error(`${label} (timeout ${timeoutMs}ms)\n${dump()}`);
    await sleep(100);
  }
}

async function stopChild(child: ChildProcess, label: string): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited) {
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
  void label;
}

// ── the cross-process test ──────────────────────────────────────────────────

test('cross-process: Agent A (driver process) ↔ Agent B (a2a-server process) — discover, free, paid fail-closed (chain gate), not-ready, cancel', async () => {
  const dirB = mkdtempSync(join(tmpdir(), 'a2a-xproc-b-'));
  const dirA = mkdtempSync(join(tmpdir(), 'a2a-xproc-a-'));
  const bStateDb = join(dirB, 'state.db');
  const aStateDb = join(dirA, 'state.db');
  const outFile = join(dirA, 'driver-result.json');
  const facilitator = new HttpTestFacilitator();
  let serverChild: ChildProcess | null = null;
  try {
    // 0. Facilitator double up (parent process, loopback, ephemeral port).
    const facUrl = await facilitator.start();

    // 0b. Pre-seed Agent B's wallet record (agent 1004, on-chain account
    // PAY_TO) in B's own temp state DB. The B server reads payTo from this
    // record at startup; B never signs, so no deployment/recovery is needed.
    {
      const now = () => Date.now();
      const pairing = new PairingStore({ now });
      await seedPairing(pairing, OWNER, PROVIDER_AGENT_ID);
      const walletStore = new WalletStore({ path: bStateDb });
      const mgr = new AgenticWalletManager({
        store: walletStore,
        keyStore: new InMemoryWalletKeyStore(),
        pairingStore: pairing,
        permissions: new PermissionManager({ now }),
        now,
      });
      const provider = await provisionWallet(mgr, OWNER, PROVIDER_AGENT_ID);
      ok(provider.ok, 'provision provider wallet (agent 1004)');
      const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
      mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);
      walletStore.close();
    }

    // 1. Agent B: a REAL a2a-server process (own temp state DB).
    // The task-API bearer token is generated here (test-only) and
    // given to BOTH processes: the server enforces it (--task-token)
    // and the driver presents it ($AGENTTRUST_A2A_TASK_TOKEN). This
    // exercises the authenticated task path end to end.
    const taskToken = randomBytes(32).toString('hex');
    const port = 46400 + Math.floor(Math.random() * 500);
    let serverStdout = '';
    let serverStderr = '';
    serverChild = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/a2a-server.mts',
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', PAY_TO, '--environment', 'local',
      '--state-db', bStateDb, '--wallet-db', bStateDb, '--facilitator-url', facUrl,
      '--task-token', taskToken,
    ], { cwd: REPO_ROOT, env: { ...process.env, AGENTTRUST_A2A_POLICY_ALLOW_SKILLS: 'reverse_text' }, stdio: ['ignore', 'pipe', 'pipe'] });
    serverChild.stdout?.on('data', (d) => {
      serverStdout += d.toString();
    });
    serverChild.stderr?.on('data', (d) => {
      serverStderr += d.toString();
    });
    await waitFor(
      () => serverStdout.includes('a2a server: ready'),
      30_000,
      'B server did not become ready',
      () => `stdout:\n${serverStdout.slice(-2000)}\nstderr:\n${serverStderr.slice(-2000)}`,
    );
    const listenMatch = serverStdout.match(/a2a server: listening on (http:\/\/127\.0\.0\.1:\d+)/);
    ok(listenMatch !== null, 'B server printed its listening origin');
    const origin = listenMatch?.[1] as string;
    eq(origin, `http://127.0.0.1:${port}`, 'B server bound the expected port');
    const baseUrl = `${origin}/a2a/agents/${PROVIDER_AGENT_ID}`;
    ok(serverStdout.includes('reverse_text — paid 1 µCCD — advertised'), 'B server advertises the paid skill (payTo + sponsor read)');
    ok(serverStdout.includes('echo — free — advertised'), 'B server advertises the free skill');
    eq(facilitator.supportedCalls, 1, 'B server read the facilitator /supported once at startup');

    // 2. Agent A: a SEPARATE driver process (its own temp state DB + wallet).
    let driverStderr = '';
    const driver = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/a2a-e2e-driver.mts',
      '--server-base-url', baseUrl,
      '--provider-state-db', bStateDb,
      '--state-db', aStateDb,
      '--facilitator-url', facUrl,
      '--owner', OWNER,
      '--out', outFile,
    ], { cwd: REPO_ROOT, env: { ...process.env, AGENTTRUST_A2A_TASK_TOKEN: taskToken }, stdio: ['ignore', 'pipe', 'pipe'] });
    driver.stderr?.on('data', (d) => {
      driverStderr += d.toString();
    });
    const driverCode = await new Promise<number | null>((resolveExit) => {
      const timer = setTimeout(() => {
        driver.kill('SIGKILL');
        resolveExit(null);
      }, 90_000);
      driver.on('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    eq(driverCode, 0, `driver exited 0 (got ${driverCode}); stderr:\n${driverStderr.slice(-3000)}`);
    ok(existsSync(outFile), 'driver wrote its result JSON');
    const result = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, unknown>;
    eq(result['ok'], true, `driver reported ok:true (error: ${String(result['error'] ?? '')})`);

    // 3. Parent-side assertions on the driver's observed flow.
    const discovery = result['discovery'] as Record<string, unknown>;
    eq(discovery['agentId'], '1004', 'discovery: agent id 1004');
    eq(discovery['verified'], true, 'discovery: verified');
    eq(discovery['providerAccount'], PAY_TO, 'discovery: provider on-chain account is PAY_TO');
    eq(discovery['cis8004TokenId'], 1004, 'discovery: CIS-8004 token 1004');
    const callerWalletId = result['callerWalletId'] as string;
    const notReadyWalletId = result['notReadyWalletId'] as string;
    ok(callerWalletId.length > 0 && notReadyWalletId.length > 0, 'driver reports both caller wallet ids');
    notOk(callerWalletId === notReadyWalletId, 'caller and not-ready wallets are distinct');

    const freeTask = result['freeTask'] as Record<string, unknown>;
    eq(freeTask['state'], 'TASK_STATE_COMPLETED', 'free task COMPLETED');
    eq(freeTask['artifactText'], 'hello cross-process world', 'free artifact is the echoed input');
    eq(freeTask['verifyDelta'], 0, 'free task: zero facilitator verify calls');
    eq(freeTask['settleDelta'], 0, 'free task: zero facilitator settle calls');

    // The paid task MUST fail closed: the facilitator settled (test
    // double), but B's real chain gate cannot confirm the test-double tx
    // hash on chain, so the task stays INPUT_REQUIRED (outcome unknown)
    // and the skill is never executed. A test-double settlement is not a
    // chain settlement.
    const paidTask = result['paidTask'] as Record<string, unknown>;
    const paidTaskId = paidTask['taskId'] as string;
    eq(paidTask['state'], 'TASK_STATE_INPUT_REQUIRED', 'paid task stays INPUT_REQUIRED (chain evidence unavailable, outcome unknown)');
    eq(paidTask['paid'], false, 'paid task reports paid:false — the test-double settlement is not a chain settlement');
    eq(paidTask['receipts'], 0, 'paid task has no receipts (never recorded as settled)');
    eq(paidTask['artifactText'], null, 'paid task has no artifact — the skill was never executed');
    eq(paidTask['payTo'], PAY_TO, 'paid task payTo is the provider account');
    eq(paidTask['amount'], '1', 'paid task amount is 1 µCCD');
    eq(paidTask['walletId'], callerWalletId, 'paid task used agent-1’s DEDICATED wallet');
    eq(paidTask['senderAccount'], result['callerAccount'], 'paid task sender is agent-1’s account (as the driver reported it)');
    eq(paidTask['recordsDelta'], 1, 'paid task: exactly one new facilitator payment record (the facilitator DID settle)');
    eq(paidTask['verifyDelta'], 2, 'paid task: verify called twice (driver executor + B server)');
    eq(paidTask['settleDelta'], 2, 'paid task: settle called twice (driver executor + B idempotent replay)');
    eq(paidTask['detailDelta'], 2, 'paid task: B read the facilitator record twice (pre-settle confirmation + post-settle attribution cross-check)');

    const notReadyTask = result['notReadyTask'] as Record<string, unknown>;
    eq(notReadyTask['state'], 'TASK_STATE_FAILED', 'not-ready task FAILED');
    ok(String(notReadyTask['reason']).includes('wallet_not_payment_ready'), 'not-ready failure names the readiness refusal');
    eq(notReadyTask['settleDelta'], 0, 'not-ready: zero facilitator settle calls');
    eq(notReadyTask['verifyDelta'], 0, 'not-ready: zero facilitator verify calls');

    const cancelTask = result['cancelTask'] as Record<string, unknown>;
    eq(cancelTask['state'], 'TASK_STATE_CANCELED', 'canceled task is CANCELED');
    eq(cancelTask['settleDelta'], 0, 'cancel: zero facilitator settle calls');
    eq(cancelTask['verifyDelta'], 0, 'cancel: zero facilitator verify calls');

    // 4. Facilitator double state (parent process, direct access).
    eq(facilitator.records.size, 1, 'exactly one distinct payment was settled (test double)');
    const [[paymentDigest, facRecord]] = [...facilitator.records.entries()] as Array<[string, FacilitatorRecord]>;
    const txHash = facRecord.txHash;
    eq(txHash, sha256(paymentDigest), 'facilitator record tx hash is the deterministic test-double hash of the digest');
    eq(facRecord.block, TEST_BLOCK, 'facilitator record block is the test-double block');
    eq(facRecord.agentId, CALLER_AGENT_ID, 'facilitator recorded the calling agent');
    eq(facRecord.walletId, callerWalletId, 'facilitator recorded the calling wallet');
    eq(facilitator.verifyCalls, 2, 'total facilitator verify calls is 2');
    eq(facilitator.settleCalls, 2, 'total facilitator settle calls is 2 (executor + idempotent replay)');
    eq(facilitator.detailCalls, 2, 'total facilitator detail reads is 2 (pre-settle confirmation + post-settle attribution cross-check)');
    eq(facilitator.supportedCalls, 1, 'total facilitator /supported calls is 1 (B startup)');

    // 5. Durable state in B's own state DB (read after stopping B).
    await stopChild(serverChild, 'B server');
    serverChild = null;
    const taskStore = new A2ATaskStore({ path: bStateDb });
    try {
      const freeRecord = taskStore.get(freeTask['taskId'] as string);
      eq(freeRecord?.taskState, 'TASK_STATE_COMPLETED', 'durable: free task COMPLETED');
      eq(freeRecord?.paymentStatus, 'not_required', 'durable: free task payment not_required');
      eq(freeRecord?.callerAgentId, CALLER_AGENT_ID, 'durable: free task caller is agent-1');
      eq(freeRecord?.providerAgentId, PROVIDER_AGENT_ID, 'durable: free task provider is 1004');
      eq(freeRecord?.walletId, callerWalletId, 'durable: free task wallet is agent-1’s wallet');
      eq(freeRecord?.skillId, 'echo', 'durable: free task skill is echo');

      const paidRecord = taskStore.get(paidTaskId);
      eq(paidRecord?.taskState, 'TASK_STATE_INPUT_REQUIRED', 'durable: paid task stays INPUT_REQUIRED (chain gate, outcome unknown)');
      eq(paidRecord?.paymentStatus, 'submitted', 'durable: paid task payment submitted (not settled — chain evidence unavailable)');
      eq(paidRecord?.paymentDigest, paymentDigest, 'durable: paid task digest is the facilitator-settled digest');
      eq(paidRecord?.txHash, txHash, 'durable: paid task tx hash is the test-double settle hash (preserved as evidence, NOT a chain tx)');
      eq(paidRecord?.block, TEST_BLOCK, 'durable: paid task block is the facilitator test-double block');
      eq(paidRecord?.facilitatorRecordRef, paymentDigest, 'durable: paid task facilitator ref is the digest');
      eq(paidRecord?.walletId, callerWalletId, 'durable: paid task wallet is agent-1’s wallet');
      eq(paidRecord?.callerAgentId, CALLER_AGENT_ID, 'durable: paid task caller is agent-1');
      eq(paidRecord?.providerAgentId, PROVIDER_AGENT_ID, 'durable: paid task provider is 1004');
      eq(paidRecord?.skillId, 'reverse_text', 'durable: paid task skill is reverse_text');
      ok((taskStore.events(paidTaskId).length ?? 0) >= 3, 'durable: paid task has at least three transition events');
      ok(taskStore.events(paidTaskId).some((e) => e.detail.includes('chain verification ambiguous')), 'durable: paid task events record the chain-gate ambiguity');
      const paidTaskJson = paidRecord ? taskStore.taskOf(paidRecord) : null;
      ok(!paidTaskJson?.artifacts || paidTaskJson.artifacts.length === 0, 'durable: paid task has no artifacts — the skill was never executed');

      const notReadyRecord = taskStore.get(notReadyTask['taskId'] as string);
      eq(notReadyRecord?.taskState, 'TASK_STATE_FAILED', 'durable: not-ready task FAILED');
      eq(notReadyRecord?.paymentStatus, 'failed', 'durable: not-ready task payment failed');
      eq(notReadyRecord?.callerAgentId, NOT_READY_AGENT_ID, 'durable: not-ready task caller is agent-2');
      eq(notReadyRecord?.walletId, notReadyWalletId, 'durable: not-ready task wallet is agent-2’s wallet');

      const cancelRecord = taskStore.get(cancelTask['taskId'] as string);
      eq(cancelRecord?.taskState, 'TASK_STATE_CANCELED', 'durable: canceled task CANCELED');
      eq(cancelRecord?.paymentStatus, 'failed', 'durable: canceled task payment failed (never submitted)');
      eq(cancelRecord?.txHash, null, 'durable: canceled task has no tx hash');

      const all = taskStore.list({ providerAgentId: PROVIDER_AGENT_ID });
      eq(all.total, 5, 'durable: exactly five tasks recorded for provider 1004 (free, stream, paid, not-ready, cancel)');
    } finally {
      taskStore.close();
    }

    // Evidence line: the observed identifiers for this run (all values are
    // test-local; the tx hash is the TEST-DOUBLE settle hash, not a chain tx).
    console.log(`  evidence: free=${String(freeTask['taskId'])} paid=${paidTaskId} (INPUT_REQUIRED, chain gate fail-closed) digest=${paymentDigest} txHash(test-double)=${txHash} block=${TEST_BLOCK} callerWallet=${callerWalletId} notReadyWallet=${notReadyWalletId} verify=${facilitator.verifyCalls} settle=${facilitator.settleCalls} detail=${facilitator.detailCalls} supported=${facilitator.supportedCalls} records=${facilitator.records.size}`);
  } finally {
    if (serverChild) await stopChild(serverChild, 'B server');
    await facilitator.stop();
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirA, { recursive: true, force: true });
  }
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
console.log(`\na2a-cross-process: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
