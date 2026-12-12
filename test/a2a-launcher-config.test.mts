/**
 * Launcher config tests — `scripts/a2a-server.mts` refuses bad config
 * before it does anything (no signing, no DB creation, no network).
 *
 *   1. Missing --state-db/--wallet-db → non-zero exit, NO file created
 *      in the working directory.
 *   2. Missing --facilitator-url → non-zero exit.
 *   3. Malformed --facilitator-url → non-zero exit (the process never
 *      starts, so nothing is signed).
 *   4. Missing environment + the production facilitator port (8787) →
 *      non-zero exit at config resolution, before any connection (the
 *      8787 string is a refusal assertion only — nothing connects).
 *   5. Wrong owner (explicit --owner has no wallet row in the state DB)
 *      → the server still starts, but paid skills stay DISABLED: the
 *      card advertises only `echo`. The --owner value must match the
 *      registry owner for the token; the registry is stubbed locally.
 *   6. Agreed provider recipient (4dWn…) → the server starts, the paid
 *      skill is advertised, the free skill still runs end to end, and
 *      the task records endpoint answers.
 *   7. Any other --pay-to — a different recipient, the owner-primary
 *      wallet (3o2g…), the sponsor (3xRV…), or the retired payTo
 *      (3dX7…) — refuses at startup, before the server listens or
 *      advertises anything (no paid skill is ever offered or run).
 *   8. Explicit --owner matching the registry owner starts.
 *   9. Explicit --owner that mismatches the registry owner refuses
 *      at startup (exact byte equality — a case-variant is a
 *      different account and refuses too).
 *  10. Unreachable registry with --owner refuses at startup (fail
 *      closed — no silent fallback to a configured value).
 *  11. No --owner resolves the owner from the registry (unchanged).
 *  12. No --owner + unreachable registry falls back to the
 *      operator-configured owner with a loud warning (unchanged).
 *  13. A malformed --fee-payer refuses at startup.
 *  14. A --fee-payer that disagrees with the facilitator's own
 *      /supported sponsor announcement refuses at startup.
 *  15. A --fee-payer matching the announcement starts and advertises
 *      the paid skill.
 *
 * The registry is stubbed locally (plain HTTP JSON-RPC `tools/call`
 * for `agent_of`); nothing here contacts the real registry.
 *
 * All spawns use temp dirs and ephemeral ports only. The spawned env is
 * stripped of every AGENTTRUST_* variable so no ambient config leaks in.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/a2a-launcher-config.test.mts
 */

import { createServer } from 'node:http';
import { generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { InMemoryWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { createA2AClient } from '../src/a2a/client.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const WRONG_OWNER = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S'; // valid address, no wallet row here
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';
const AGREED_PAY_TO = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d'; // PROVIDER_PAY_TO — the single agreed provider recipient
const OPERATOR_GRANTOR = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const RETIRED_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const PROVIDER_AGENT_ID = '1004';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
const LAUNCHER = join(REPO_ROOT, 'scripts/a2a-server.mts');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Spawn env with no ambient AGENTTRUST_* config leaking in. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('AGENTTRUST_')) delete env[key];
  }
  return env;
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

async function stopChild(child: ChildProcess): Promise<void> {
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
}

interface Spawned {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  waitExit: (timeoutMs: number) => Promise<number | null>;
}

function spawnLauncher(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Spawned {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [TSX, LAUNCHER, ...args], {
    cwd,
    env: { ...cleanEnv(), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => { out += d.toString(); });
  child.stderr?.on('data', (d) => { err += d.toString(); });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    waitExit: (timeoutMs: number) =>
      new Promise<number | null>((resolveExit) => {
        if (child.exitCode !== null) {
          resolveExit(child.exitCode);
          return;
        }
        const timer = setTimeout(() => resolveExit(null), timeoutMs);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolveExit(code);
        });
      }),
  };
}

/** Minimal facilitator stub: only /supported, served on an ephemeral port. */
async function startSupportedStub(announcedFeePayer: string = FEE_PAYER): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: CAIP2, extra: { feePayer: announcedFeePayer } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal registry stub: answers MCP `tools/call` for `agent_of` with a record naming `ownerAccount`. */
async function startRegistryStub(ownerAccount: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', () => {
      let id: unknown = 1;
      try {
        id = (JSON.parse(body) as { id?: unknown }).id ?? 1;
      } catch {
        /* keep the default id */
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              token_id: 1004,
              owner_account: ownerAccount,
              agent_wallet: AGREED_PAY_TO,
              status: 'active',
            }),
          }],
        },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A loopback port with nothing listening on it (bind, read, close). */
async function closedPort(): Promise<number> {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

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

/** Seed a wallet row for OWNER (funded with PAY_TO) in a temp state DB. */
async function seedOwnerWalletRow(stateDb: string): Promise<string> {
  const now = () => Date.now();
  const pairing = new PairingStore({ now });
  await seedPairing(pairing, OWNER, PROVIDER_AGENT_ID);
  const walletStore = new WalletStore({ path: stateDb });
  const mgr = new AgenticWalletManager({
    store: walletStore,
    keyStore: new InMemoryWalletKeyStore(),
    pairingStore: pairing,
    permissions: new PermissionManager({ now }),
    now,
  });
  const { signer, accountInfo } = makeTestKey(OWNER);
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: PROVIDER_AGENT_ID, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const provider = await mgr.provision({
    ownerWalletAddress: OWNER, agentId: PROVIDER_AGENT_ID, network: CAIP2, genesisHash: GENESIS, pairingId: 'p1',
    challenge, signature, accountInfo: accountInfo as never,
  });
  ok(provider.ok, 'provision provider wallet (agent 1004)');
  const providerWalletId = (provider as { wallet: { walletId: string } }).wallet.walletId;
  mgr.recordFunding(providerWalletId, 1_000_000n, PAY_TO);
  walletStore.close();
  return providerWalletId;
}

// ── tests ───────────────────────────────────────────────────────────────────

test('missing --state-db/--wallet-db refuses and creates NO file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-nodb-'));
  const stub = await startSupportedStub();
  try {
    const before = readdirSync(dir).sort();
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', PAY_TO, '--environment', 'local',
      '--facilitator-url', stub.url,
    ], dir);
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(
      combined.includes('state-db') || combined.includes('wallet-db'),
      `the refusal names the missing DB flag (output: ${combined.slice(-500)})`,
    );
    const after = readdirSync(dir).sort();
    eq(JSON.stringify(after), JSON.stringify(before), 'no file was created in the working directory');
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing --facilitator-url refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-nofac-'));
  try {
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
    ], dir);
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(
      combined.includes('facilitator'),
      `the refusal names the facilitator URL (output: ${combined.slice(-500)})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — malformed --facilitator-url refuses before startup (nothing signed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-badfac-'));
  try {
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', 'not-a-url',
    ], dir);
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused a malformed facilitator URL (exit ${code})`);
    notOk(spawned.stdout().includes('a2a server: ready'), 'the server never became ready — nothing started, nothing signed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — missing env + production port 8787 refuses at config resolution, before any connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-noenv-'));
  try {
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    // No --environment and no AGENTTRUST_ENV in the spawn env (cleanEnv
    // strips it): the 8787 URL must be refused before any connection is
    // attempted — there is nothing listening on 8787 in this test.
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', PAY_TO,
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', 'http://127.0.0.1:8787',
    ], dir);
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused unset env + 8787 (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('8787'), `the refusal names the production port (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), 'the server never became ready — nothing started, nothing signed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrong owner (no wallet row for the resolved owner) keeps paid skills disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-wrongowner-'));
  const stub = await startSupportedStub();
  // The explicit --owner must match the registry owner for the token:
  // the stub names the same wrong owner, so the check passes and the
  // wallet-row miss is what disables paid skills.
  const registry = await startRegistryStub(WRONG_OWNER);
  let spawned: Spawned | null = null;
  try {
    // The DB holds a wallet row for OWNER (4dWn) — but the server is
    // started with an explicit --owner that has NO row here.
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', WRONG_OWNER, '--pay-to', PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'wrong-owner server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — NOT advertised (no payTo)'), 'paid skill is NOT advertised for the wrong owner');
    ok(spawned.stdout().includes('echo — free — advertised'), 'free skill is still advertised');
    const listenMatch = spawned.stdout().match(/a2a server: listening on (http:\/\/127\.0\.0\.1:\d+)/);
    ok(listenMatch !== null, 'server printed its listening origin');
    const origin = listenMatch?.[1] as string;
    const res = await fetch(`${origin}/a2a/agents/${PROVIDER_AGENT_ID}/.well-known/agent-card.json`);
    eq(res.status, 200, 'card fetch succeeds');
    const card = (await res.json()) as { skills?: Array<{ id: string }> };
    const skillIds = (card.skills ?? []).map((s) => s.id);
    eq(JSON.stringify(skillIds), JSON.stringify(['echo']), 'the card advertises only echo (paid skills disabled)');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── runner ──────────────────────────────────────────────────────────────────

/** Spawn with a seeded owner wallet row and a --pay-to that must be refused. */
async function expectPayToRefused(payTo: string, label: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-badpayto-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  try {
    // The wallet row must exist: without it the launcher takes the
    // no-wallet branch (paid disabled) and never reaches the guard, so a
    // bad payTo would look "refused" for the wrong reason.
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', payTo, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    const code = await spawned.waitExit(20_000);
    notOk(code === null, `${label}: the launcher exited (did not hang)`);
    notOk(code === 0, `${label}: the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('refusing to start'), `${label}: the refusal says it refuses to start (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), `${label}: the server never became ready — no paid skill advertised, nothing served`);
    notOk(spawned.stdout().includes('a2a server: listening on'), `${label}: the server never listened`);
    notOk(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), `${label}: the paid skill was never advertised`);
  } finally {
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('agreed provider recipient (4dWn…) starts and advertises the paid skill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-agreedpayto-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  let spawned: Spawned | null = null;
  try {
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    // The launcher gates the task API on a bearer <redacted> The test
    // supplies an explicit one to the launcher and presents the same
    // token from its client, exercising the authenticated path.
    const taskToken = randomBytes(32).toString('hex');
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url, '--task-token', taskToken,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'agreed-payTo server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), 'paid skill is advertised for the agreed recipient');
    ok(spawned.stdout().includes('echo — free — advertised'), 'free skill is still advertised');
    const listenMatch = spawned.stdout().match(/a2a server: listening on (http:\/\/127\.0\.0\.1:\d+)/);
    ok(listenMatch !== null, 'server printed its listening origin');
    const origin = listenMatch?.[1] as string;
    const res = await fetch(`${origin}/a2a/agents/${PROVIDER_AGENT_ID}/.well-known/agent-card.json`);
    eq(res.status, 200, 'card fetch succeeds');
    const card = (await res.json()) as { skills?: Array<{ id: string }> };
    const skillIds = (card.skills ?? []).map((s) => s.id);
    eq(JSON.stringify(skillIds), JSON.stringify(['echo', 'reverse_text']), 'the card advertises echo + reverse_text');
    // Free skill still runs end to end (no payment path involved).
    const client = createA2AClient({ baseUrl: `${origin}/a2a/agents/${PROVIDER_AGENT_ID}`, taskToken });
    const free = await client.sendMessage({ text: 'hello world', skillId: 'echo' });
    ok('task' in free, 'free skill returns a task');
    const freeTask = free.task;
    eq(freeTask.status.state, 'TASK_STATE_COMPLETED', 'echo completes immediately');
    const artifactText = freeTask.artifacts?.[0]?.parts.find((p) => typeof p.text === 'string')?.text;
    eq(artifactText, 'hello world', 'artifact text is the echoed input, verbatim');
    // Paid skill is offered but waits for payment (never run for free).
    const paid = await client.sendMessage({ text: 'abc', skillId: 'reverse_text' });
    ok('task' in paid, 'paid skill returns a task');
    eq(paid.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'paid skill waits for payment');
    // Non-payment A2A function: the task records endpoint answers.
    const tasksRes = await fetch(`${origin}/api/a2a/tasks`, {
      headers: { Authorization: `Bearer ${taskToken}` },
    });
    eq(tasksRes.status, 200, 'task records endpoint answers');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — a different recipient (4Efgog…) is refused at startup', async () => {
  await expectPayToRefused(PAY_TO, 'different recipient');
});

test('NEGATIVE — operator-grantor account (3o2g…) as payTo is refused at startup', async () => {
  await expectPayToRefused(OPERATOR_GRANTOR, 'operator grantor');
});

test('NEGATIVE — sponsor fee payer (3xRV…) as payTo is refused at startup', async () => {
  await expectPayToRefused(FEE_PAYER, 'sponsor');
});

test('NEGATIVE — retired historical payTo (3dX7…) is refused at startup', async () => {
  await expectPayToRefused(RETIRED_PAY_TO, 'retired payTo');
});

/** Spawn with a seeded owner wallet row and a --fee-payer that must be refused. */
async function expectFeePayerRefused(feePayer: string, label: string, refusalNeedle: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-badfeepayer-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  try {
    // The wallet row must exist: without it the launcher takes the
    // no-wallet branch (paid disabled) and never reaches the sponsor
    // checks, so a bad fee-payer would look "refused" for the wrong reason.
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', AGREED_PAY_TO, '--fee-payer', feePayer, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    const code = await spawned.waitExit(20_000);
    notOk(code === null, `${label}: the launcher exited (did not hang)`);
    notOk(code === 0, `${label}: the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('refusing to start'), `${label}: the refusal says it refuses to start (output: ${combined.slice(-500)})`);
    ok(combined.includes(refusalNeedle), `${label}: the refusal names the fee-payer problem (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), `${label}: the server never became ready — no paid skill advertised, nothing served`);
    notOk(spawned.stdout().includes('a2a server: listening on'), `${label}: the server never listened`);
  } finally {
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('NEGATIVE — malformed --fee-payer is refused at startup', async () => {
  await expectFeePayerRefused('not-an-address', 'malformed fee-payer', 'not a valid Concordium account address');
});

test('NEGATIVE — --fee-payer disagreeing with the facilitator announcement is refused at startup', async () => {
  await expectFeePayerRefused(WRONG_OWNER, 'mismatched fee-payer', 'does not match the sponsor announced');
});

test('--fee-payer matching the facilitator announcement starts and advertises the paid skill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-feepayerok-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  let spawned: Spawned | null = null;
  try {
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', AGREED_PAY_TO, '--fee-payer', FEE_PAYER, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'matching fee-payer server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes(`a2a server: feePayer overridden from --fee-payer (${FEE_PAYER})`), 'the override is logged');
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), 'paid skill is advertised for the matching sponsor override');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit --owner matching the registry owner starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-ownermatch-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  let spawned: Spawned | null = null;
  try {
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'matching-owner server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes(`a2a server: owner ${OWNER} (--owner)`), 'the owner line names the explicit --owner');
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), 'paid skill is advertised for the verified owner');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — --owner mismatching the registry owner refuses at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-ownermismatch-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  try {
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', WRONG_OWNER, '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('refusing to start'), `the refusal says it refuses to start (output: ${combined.slice(-500)})`);
    ok(combined.includes('does not match the registry owner'), `the refusal names the registry mismatch (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), 'the server never became ready');
    notOk(spawned.stdout().includes('a2a server: listening on'), 'the server never listened');
  } finally {
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — a case-variant --owner is a different owner and refuses at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-ownercase-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  try {
    // Same letters, one case flipped: Concordium addresses are
    // case-sensitive base58, so this names a different account.
    const caseVariant = OWNER.replace('W', 'w');
    notOk(caseVariant === OWNER, 'the variant really differs from the registry owner');
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', caseVariant, '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('does not match the registry owner'), `the refusal names the registry mismatch (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), 'the server never became ready');
  } finally {
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NEGATIVE — unreachable registry with --owner refuses at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-registrydown-'));
  const stub = await startSupportedStub();
  try {
    const dead = await closedPort();
    const stateDb = join(dir, 'state.db');
    const port = 46600 + Math.floor(Math.random() * 300);
    const spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--owner', OWNER, '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: `http://127.0.0.1:${dead}` });
    const code = await spawned.waitExit(20_000);
    notOk(code === null, 'the launcher exited (did not hang)');
    notOk(code === 0, `the launcher refused (exit ${code})`);
    const combined = spawned.stdout() + spawned.stderr();
    ok(combined.includes('refusing to start'), `the refusal says it refuses to start (output: ${combined.slice(-500)})`);
    ok(combined.includes('cannot verify --owner'), `the refusal names the unverifiable --owner (output: ${combined.slice(-500)})`);
    notOk(spawned.stdout().includes('a2a server: ready'), 'the server never became ready');
    notOk(spawned.stdout().includes('a2a server: listening on'), 'the server never listened');
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no --owner resolves the owner from the registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-noowner-'));
  const stub = await startSupportedStub();
  const registry = await startRegistryStub(OWNER);
  let spawned: Spawned | null = null;
  try {
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: registry.url });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'no---owner server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes(`a2a server: owner ${OWNER} (registry)`), 'the owner line names the registry as the source');
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), 'paid skill is advertised for the registry-resolved owner');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no --owner + unreachable registry falls back to the operator-configured owner with a warning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-launcher-noownerfallback-'));
  const stub = await startSupportedStub();
  let spawned: Spawned | null = null;
  try {
    const dead = await closedPort();
    const stateDb = join(dir, 'state.db');
    await seedOwnerWalletRow(stateDb);
    const port = 46600 + Math.floor(Math.random() * 300);
    spawned = spawnLauncher([
      '--port', String(port), '--agent-id', PROVIDER_AGENT_ID,
      '--pay-to', AGREED_PAY_TO, '--environment', 'local',
      '--state-db', stateDb, '--wallet-db', stateDb,
      '--facilitator-url', stub.url,
    ], dir, { AGENTTRUST_REGISTRY_URL: `http://127.0.0.1:${dead}`, AGENTTRUST_OWNER_PRIMARY_ACCOUNT: OWNER });
    await waitFor(
      () => spawned?.stdout().includes('a2a server: ready') ?? false,
      30_000,
      'fallback-owner server did not become ready',
      () => `stdout:\n${spawned?.stdout().slice(-2000)}\nstderr:\n${spawned?.stderr().slice(-2000)}`,
    );
    ok(spawned.stdout().includes(`a2a server: owner ${OWNER} (operator-configured)`), 'the owner line names the operator-configured fallback');
    ok((spawned.stdout() + spawned.stderr()).includes('NOT registry-verified'), 'the fallback carries the loud NOT-registry-verified warning');
    ok(spawned.stdout().includes('reverse_text — paid 1 µCCD — advertised'), 'paid skill is advertised for the fallback owner');
  } finally {
    if (spawned) await stopChild(spawned.child);
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
console.log(`\na2a-launcher-config: ${passed} passed, ${failed} failed (${tests.length} total)`);
process.exit(failed ? 1 : 0);
