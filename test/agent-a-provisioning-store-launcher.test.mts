/**
 * Agent A provisioning store — real-launcher wiring (Workstream B).
 *
 * Proves the launcher (`scripts/pairing-server.mts`) opens a DURABLE
 * `ProvisioningStore` (`<stateDir>/provisioning.db` — the same file the
 * deploy script uses for its `--state-dir`) and hands it to the wallet
 * manager, so provisioning attempts survive a process restart and the
 * website reads the same durable state the deploy script wrote.
 *
 * Coverage:
 *  - `provisioningDbPath` is the deploy script's file (launcher derivation
 *    == deploy-script derivation).
 *  - The manager joins the wallet record with the attempt ONLY when the
 *    store is wired; without it the same wallet reports `not_started`.
 *  - Submitted / unknown attempts are never re-broadcast during
 *    reconciliation (`confirmStep1Attempt` is pure/read-only: its chain
 *    client type has no submit method).
 *  - The real launcher creates `provisioning.db` at startup.
 *  - A prepared attempt written through the deploy-script path (a second
 *    `ProvisioningStore` connection on the launcher's file) is visible via
 *    `GET /api/wallets` and `GET /api/wallet` as `provisioning.state:
 *    'prepared'` with `accountAddress: null`.
 *  - `submitted` and `unknown` states survive a launcher stop + restart
 *    with the same attempt ids and tx hash.
 *  - A duplicate allocation is rejected (partial unique index) and the
 *    consumed identity pair is skipped by the allocator.
 *  - The launcher fails closed (exit 1, never listens) when the
 *    provisioning store is unavailable.
 *  - The website route serves and the API state matches a direct store
 *    read.
 *
 * Fixture discipline: the expected account address in these tests is
 * derived from a CANNED credential id (`EXPECTED_ADDRESS`). It is only a
 * test identifier — it is never asserted as an on-chain account and never
 * surfaces as `accountAddress` (the API reports `null` until a genuine
 * chain confirmation). All assertions are on durable record state.
 *
 * The live launcher runs as the `ubuntu` OS user (the signing service
 * refuses uid 0 by design). When this suite runs as root it spawns the
 * launcher via `sudo -u ubuntu --preserve-env=...` — sudo's `env_reset`
 * strips a plain `spawn` env, so the launcher variables must be preserved
 * explicitly; the signing secret travels in the environment, never argv.
 * When the `ubuntu` user is unavailable the live tests skip (exit 3) and
 * the unit tests still run.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { eq, ok, throws } from './helpers.mjs';
import { TransactionExpiry, AccountAddress, getAccountAddress } from '@concordium/web-sdk';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  type AgentCredentialDeploymentInput,
} from '../src/pairing/agentCredentialDeployment.js';
import {
  ProvisioningStore,
  provisioningDbPath,
  allocateAgentIdentityPair,
  prepareStep1Attempt,
  submitStep1Attempt,
  confirmStep1Attempt,
  deserializeStep1Build,
  type ProvisioningAttempt,
  type Step1ChainClient,
  type PrepareStep1Args,
} from '../src/pairing/agentProvisioning.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { createPersistentStores, STATE_DB_ENV } from '../src/pairing/persistentStores.js';
import { AgenticWalletManager } from '../src/pairing/agenticWallet.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAIP2 = TESTNET_CAIP2;
const GENESIS = TESTNET_GENESIS_HASH;

const NOW = 1_782_720_000; // fixed epoch seconds
const AGENT_KEY = '11'.repeat(32);
const RECOVERY_KEY = '22'.repeat(32);
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const CRED_ID = 'aa'.repeat(48);
// Fixture-only expected address (canned credential id). Never an on-chain
// claim; the tests assert it is never reported as `accountAddress`.
const EXPECTED_ADDRESS = AccountAddress.toBase58(getAccountAddress(CRED_ID));
const TX_HASH = 'aa'.repeat(32);
const TX_HASH_C = 'bb'.repeat(32);

const W1 = `w_${'a1'.repeat(12)}`;
const W2 = `w_${'b2'.repeat(12)}`;
const W3 = `w_${'c3'.repeat(12)}`;
const AGENT_1004 = '1004';
const AGENT_1005 = '1005';
const AGENT_1006 = '1006';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);
const skipped: string[] = [];
const IS_ROOT = (process.getuid?.() ?? 0) === 0;
let liveSkipped = false;

class TestSkipped extends Error {}

// ── canned step-1 build fixture (offline; same shape as agent-provisioning.test.mts) ──

const fakeIdentity = {
  identityProvider: { ipInfo: { ipIdentity: 0, ipDescription: 'test', ipVerifyKey: 'aa'.repeat(32) }, arsInfos: {} },
  identityObject: {},
  prfKey: '44'.repeat(32),
  idCredSecret: '55'.repeat(32),
  randomness: '66'.repeat(16),
};

const fakeCryptoParams = {
  onChainCommitmentKey: 'aa'.repeat(48),
  bulletproofGenerators: 'bb'.repeat(10),
  genesisString: GENESIS,
};

const CANNED_CDI = {
  credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: AGENT_KEY } }, threshold: 1 },
  credId: CRED_ID,
  ipIdentity: 0,
  revocationThreshold: 1,
  arData: {},
  policy: { validTo: '203001', createdAt: '202501', revealedAttributes: {} },
  proofs: {
    sig: 'bb'.repeat(64),
    commitments: 'cc'.repeat(64),
    challenge: 'dd'.repeat(32),
    proofIdCredPub: {},
    proofIpSig: 'ee'.repeat(64),
    proofRegId: 'ff'.repeat(64),
    credCounterLessThanMaxAccounts: 'ab'.repeat(32),
  },
};

function step1Input(over: Partial<AgentCredentialDeploymentInput> = {}): AgentCredentialDeploymentInput {
  return {
    identity: fakeIdentity,
    cryptographicParameters: fakeCryptoParams,
    agentPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: RECOVERY_KEY,
    credentialIndex: 0,
    expiryEpochSeconds: NOW + 3600,
    network: CAIP2,
    genesisHash: GENESIS,
    maxEnergyNRG: 1000n,
    now: () => NOW * 1000,
    ...over,
  };
}

function cannedPayload(expiryEpochSeconds: number) {
  return {
    unsignedCdi: CANNED_CDI,
    randomness: 'aa'.repeat(32),
    expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds),
  };
}

function prepareArgs(over: { walletId: string; agentId: string; credentialIndex: number; nowSec?: number }): PrepareStep1Args {
  const nowSec = over.nowSec ?? NOW;
  const buildInput = step1Input({
    credentialIndex: over.credentialIndex,
    expiryEpochSeconds: nowSec + 3600,
    now: () => nowSec * 1000,
  });
  return {
    walletId: over.walletId,
    agentId: over.agentId,
    ownerWalletAddress: OWNER,
    network: CAIP2,
    buildInput,
    buildDeps: { createPayload: () => cannedPayload(buildInput.expiryEpochSeconds) },
    now: () => nowSec * 1000,
  };
}

function makeWalletRecord(walletId: string, agentId: string): WalletRecord {
  return {
    walletId,
    agentId,
    ownerWalletAddress: OWNER,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: null,
    signingPublicKeyHex: AGENT_KEY,
    status: 'awaiting_funding',
    fundingStatus: 'unknown',
    balanceMicroCcd: null,
    createdAt: NOW,
    updatedAt: NOW,
    deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed',
    credentialIndex: null,
    threshold: null,
    recoveryPublicKeyHex: RECOVERY_KEY,
    pendingSigningPublicKeyHex: null,
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryIdentityCredentialIndex: null,
  };
}

// ── temp dirs / ports ────────────────────────────────────────────────────────

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o777);
  return dir;
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  return port;
}

// ── live launcher harness ────────────────────────────────────────────────────

/** The launcher needs a non-root uid (the signing service refuses uid 0). */
function canRunLive(): boolean {
  if (!IS_ROOT) return true;
  const id = spawnSync('id', ['ubuntu'], { encoding: 'utf8' });
  if (id.status !== 0) return false;
  const sudo = spawnSync('sudo', ['-n', '-u', 'ubuntu', 'true'], { encoding: 'utf8' });
  return sudo.status === 0;
}

function skipLiveIfUnavailable(name: string): void {
  if (!canRunLive()) {
    liveSkipped = true;
    skipped.push(name);
    throw new TestSkipped('live launcher needs the ubuntu OS user (sudo -u ubuntu); unavailable in this environment');
  }
}

/**
 * Launcher environment. The egress proxy / CA vars are passed through when
 * present (the sandbox's gRPC client needs them to reach the Testnet node);
 * the signing secret is ephemeral and test-only, and travels in the
 * environment — never argv, never a log line.
 */
function launcherEnv(dir: string, port: number): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/ubuntu',
    [STATE_DB_ENV]: join(dir, 'pairing-permissions.db'),
    AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
    AGENTTRUST_PAIRING_PORT: String(port),
    AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:9',
    AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
    AGENT_SIGNING_SECRET: randomBytes(32).toString('hex'),
    AGENTTRUST_X402_MOCK_CHAIN: '1',
    AGENTTRUST_X402_ALLOW_MOCK: '1',
  };
  for (const name of [
    'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY',
    'no_proxy', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
    'SSL_CERT_FILE', 'AWS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
  ]) {
    const v = process.env[name];
    if (v !== undefined && v !== '') env[name] = v;
  }
  return env;
}

interface LauncherHandle {
  child: ChildProcess;
  port: number;
  stdoutText: () => string;
  stderrText: () => string;
}

async function startLauncher(dir: string, port: number): Promise<LauncherHandle> {
  const env = launcherEnv(dir, port);
  let child: ChildProcess;
  if (IS_ROOT) {
    // sudo's env_reset strips a plain spawn env, so the launcher variables
    // are preserved explicitly. The secret stays in the environment.
    const names = Object.keys(env).join(',');
    child = spawn('sudo', ['-u', 'ubuntu', `--preserve-env=${names}`, process.execPath, 'node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { err += String(d); });
  const ready = await new Promise<boolean>((resolveReady) => {
    const timer = setTimeout(() => resolveReady(false), 90000);
    const iv = setInterval(() => {
      if (out.includes('Ctrl-C to stop.')) {
        clearTimeout(timer);
        clearInterval(iv);
        resolveReady(true);
      }
    }, 200);
    child.on('exit', () => {
      clearTimeout(timer);
      clearInterval(iv);
      resolveReady(false);
    });
  });
  if (!ready) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
    throw new Error(
      `launcher did not become ready on port ${port} within 90s (exit ${child.exitCode ?? 'n/a'}).\nstdout: ${out.slice(-1500)}\nstderr: ${err.slice(-1500)}`,
    );
  }
  return { child, port, stdoutText: () => out, stderrText: () => err };
}

async function stopLauncher(handle: LauncherHandle): Promise<number | null> {
  const { child } = handle;
  if (child.exitCode !== null) return child.exitCode;
  const exited = new Promise<number | null>((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already dead */
      }
      resolveExit(null);
    }, 10000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
  child.kill('SIGTERM');
  return exited;
}

/** Spawn the launcher expecting it to FAIL (fail-closed test). */
async function runLauncherExpectExit(dir: string, port: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env = launcherEnv(dir, port);
  let child: ChildProcess;
  if (IS_ROOT) {
    const names = Object.keys(env).join(',');
    child = spawn('sudo', ['-u', 'ubuntu', `--preserve-env=${names}`, process.execPath, 'node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { err += String(d); });
  const code = await new Promise<number | null>((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already dead */
      }
      resolveExit(null);
    }, 30000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolveExit(c);
    });
  });
  return { code, stdout: out, stderr: err };
}

/**
 * Seed a live dir as the current user: state DB + owner session + three
 * wallet records. When running as root the seeded files are handed to the
 * ubuntu launcher user (chown + wide perms); root can still read/write
 * them afterwards for direct store verification.
 */
function seedLiveDir(dir: string): { token: string } {
  const s = createPersistentStores(dir);
  const { token } = s.sessions.createSession({
    walletAddress: OWNER,
    agentId: AGENT_1004,
    network: CAIP2,
    pairingId: 'provisioning-launcher-test',
  });
  const wallets = new WalletStore({ path: join(dir, 'wallets.db') });
  wallets.save(makeWalletRecord(W1, AGENT_1004), 'wallet_created', 'fixture agent 1004');
  wallets.save(makeWalletRecord(W2, AGENT_1005), 'wallet_created', 'fixture agent 1005');
  wallets.save(makeWalletRecord(W3, AGENT_1006), 'wallet_created', 'fixture agent 1006');
  wallets.close();
  s.close();
  if (IS_ROOT) {
    execSync(`chown -R ubuntu:authclients ${dir} && chmod -R a+rwX ${dir}`);
  }
  return { token };
}

async function apiGet(port: number, path: string, token: string): Promise<{ status: number; json: any }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, json: await r.json() as any };
}

// Shared live rig: one temp state dir, one launcher, restarted by test 06.
const rig: { dir: string | null; token: string | null; handle: LauncherHandle | null } = {
  dir: null,
  token: null,
  handle: null,
};

async function ensureLiveRig(): Promise<{ dir: string; token: string; handle: LauncherHandle }> {
  skipLiveIfUnavailable('live launcher rig');
  if (rig.handle !== null && rig.dir !== null && rig.token !== null) {
    return { dir: rig.dir, token: rig.token, handle: rig.handle };
  }
  const dir = tmpDir('agent-provisioning-launcher-');
  const { token } = seedLiveDir(dir);
  const port = await freePort();
  const handle = await startLauncher(dir, port);
  rig.dir = dir;
  rig.token = token;
  rig.handle = handle;
  return { dir, token, handle };
}

async function restartLiveRig(): Promise<{ dir: string; token: string; handle: LauncherHandle }> {
  if (rig.handle === null || rig.dir === null || rig.token === null) throw new Error('rig not started');
  const code = await stopLauncher(rig.handle);
  eq(code, 0, 'launcher exits 0 on SIGTERM');
  const port = await freePort();
  const handle = await startLauncher(rig.dir, port);
  rig.handle = handle;
  return { dir: rig.dir, token: rig.token, handle };
}

async function stopLiveRig(): Promise<void> {
  if (rig.handle !== null) {
    await stopLauncher(rig.handle);
    rig.handle = null;
  }
  if (rig.dir !== null) {
    cleanup(rig.dir);
    rig.dir = null;
    rig.token = null;
  }
}

// ── 1. path consistency ──────────────────────────────────────────────────────

test('01. provisioningDbPath is the deploy script file (launcher derivation == deploy-script derivation)', () => {
  eq(provisioningDbPath('/x/state'), '/x/state/provisioning.db', 'state dir -> provisioning.db');
  eq(provisioningDbPath('/x/state/'), '/x/state/provisioning.db', 'trailing slash normalized');
  // The launcher derives it as provisioningDbPath(dirname(stateDbPath));
  // the deploy script opens provisioningDbPath(--state-dir). Same file.
  const fromLauncher = provisioningDbPath(dirname('/x/state/pairing-permissions.db'));
  const fromDeployScript = provisioningDbPath('/x/state');
  eq(fromLauncher, fromDeployScript, 'launcher and deploy script open the same file');
  eq(provisioningDbPath(resolve('/x/state')), '/x/state/provisioning.db', 'absolute path');
});

// ── 2. manager join ──────────────────────────────────────────────────────────

test('02. manager joins the attempt only when the store is wired', () => {
  const dir = tmpDir('agent-provisioning-join-');
  try {
    const s = createPersistentStores(dir);
    const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
    const keyStore = new FileWalletKeyStore(join(dir, 'agent-keys'));
    const provStore = new ProvisioningStore({ path: provisioningDbPath(dir) });
    walletStore.save(makeWalletRecord(W1, AGENT_1004), 'wallet_created', 'fixture');
    const prepared = prepareStep1Attempt(provStore, prepareArgs({ walletId: W1, agentId: AGENT_1004, credentialIndex: 0 }));
    eq(prepared.ok, true, 'prepare succeeds');
    if (!prepared.ok) throw new Error('prepare failed in fixture');

    const wired = new AgenticWalletManager({
      store: walletStore,
      keyStore,
      permissions: s.permissions,
      pairingStore: s.store,
      provisioningStore: provStore,
      incidentStore: new RecoveryIncidentStore({ memory: true }),
    });
    const withStore = wired.getProvisioningState(W1);
    eq(withStore.state, 'prepared', 'wired manager reports the attempt state');
    eq(withStore.accountAddress, null, 'no account address before confirmation');
    ok(withStore.detail.includes('0'), 'detail names the identity credential number');

    const unwired = new AgenticWalletManager({
      store: walletStore,
      keyStore,
      permissions: s.permissions,
      pairingStore: s.store,
      incidentStore: new RecoveryIncidentStore({ memory: true }),
    });
    const withoutStore = unwired.getProvisioningState(W1);
    eq(withoutStore.state, 'not_started', 'without the store the same wallet reports not_started');
    eq(withoutStore.accountAddress, null, 'no address without the store either');
    provStore.close();
    walletStore.close();
    s.close();
  } finally {
    cleanup(dir);
  }
});

// ── 3. no re-broadcast on reconciliation ────────────────────────────────────

test('03. submitted and unknown attempts are never re-broadcast on reconciliation', async () => {
  const store = new ProvisioningStore({ path: ':memory:' });
  try {
    const preparedA = prepareStep1Attempt(store, prepareArgs({ walletId: W1, agentId: AGENT_1004, credentialIndex: 0 }));
    const preparedB = prepareStep1Attempt(store, prepareArgs({ walletId: W2, agentId: AGENT_1005, credentialIndex: 2 }));
    eq(preparedA.ok, true, 'prepare A');
    eq(preparedB.ok, true, 'prepare B');
    if (!preparedA.ok || !preparedB.ok) throw new Error('prepare failed in fixture');
    const submitted = submitStep1Attempt(store, preparedA.attempt.attemptId, TX_HASH);
    eq(submitted.ok, true, 'submit A');
    if (!submitted.ok) throw new Error('submit failed in fixture');
    const unknown = store.transition(preparedB.attempt.attemptId, 'unknown', { detail: 'submit outcome unknown (node unreachable)', nowSec: NOW });
    eq(unknown.state, 'unknown', 'B is unknown');

    // Recording stub: the Step1ChainClient type has ONLY read methods.
    const callsA: string[] = [];
    const clientA: Step1ChainClient = {
      getBlockItemStatus: async (_txHash: string) => {
        callsA.push('getBlockItemStatus');
        return { status: 'received' };
      },
      getAccountInfo: async (_address: string) => {
        callsA.push('getAccountInfo');
        throw new Error('node unreachable');
      },
    };
    eq(Object.keys(clientA).sort().join(','), 'getAccountInfo,getBlockItemStatus', 'reconciliation client has no submit/broadcast method');

    const outcomeA = await confirmStep1Attempt(clientA, submitted.attempt);
    eq(outcomeA.outcome, 'pending', 'received tx stays pending');
    eq(callsA.join(','), 'getBlockItemStatus', 'only a read happened for the submitted attempt');

    const callsB: string[] = [];
    const clientB: Step1ChainClient = {
      getBlockItemStatus: async (_txHash: string) => {
        callsB.push('getBlockItemStatus');
        throw new Error('node unreachable');
      },
      getAccountInfo: async (_address: string) => {
        callsB.push('getAccountInfo');
        throw new Error('node unreachable');
      },
    };
    const outcomeB = await confirmStep1Attempt(clientB, unknown);
    eq(outcomeB.outcome, 'unknown', 'unknown attempt with no tx hash stays unknown');
    eq(callsB.join(','), '', 'nothing is even attempted for an attempt with no tx hash — there is nothing to reconcile');

    // A submitted attempt whose node is unreachable: also 'unknown', and
    // only the single read is attempted — never a re-broadcast.
    const preparedC = prepareStep1Attempt(store, prepareArgs({ walletId: W3, agentId: AGENT_1006, credentialIndex: 4 }));
    eq(preparedC.ok, true, 'prepare C');
    if (!preparedC.ok) throw new Error('prepare C failed');
    const submittedC = submitStep1Attempt(store, preparedC.attempt.attemptId, TX_HASH_C);
    eq(submittedC.ok, true, 'submit C');
    if (!submittedC.ok) throw new Error('submit C failed');
    const callsC: string[] = [];
    const clientC: Step1ChainClient = {
      getBlockItemStatus: async (_txHash: string) => {
        callsC.push('getBlockItemStatus');
        throw new Error('node unreachable');
      },
      getAccountInfo: async (_address: string) => {
        callsC.push('getAccountInfo');
        throw new Error('node unreachable');
      },
    };
    const outcomeC = await confirmStep1Attempt(clientC, submittedC.attempt);
    eq(outcomeC.outcome, 'unknown', 'unreachable node stays unknown');
    eq(callsC.join(','), 'getBlockItemStatus', 'only a read was attempted for the unreachable submitted attempt');

    // The records are unchanged: reconciliation is pure, it never mutates.
    const afterA = store.getAttempt(submitted.attempt.attemptId);
    eq(afterA?.state, 'submitted', 'submitted attempt unchanged by reconciliation');
    eq(afterA?.txHash, TX_HASH, 'tx hash unchanged');
    eq(afterA?.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address unchanged');
    const afterB = store.getAttempt(unknown.attemptId);
    eq(afterB?.state, 'unknown', 'unknown attempt unchanged by reconciliation');
    const afterC = store.getAttempt(submittedC.attempt.attemptId);
    eq(afterC?.state, 'submitted', 'unreachable submitted attempt unchanged by reconciliation');
    eq(afterC?.txHash, TX_HASH_C, 'unreachable tx hash unchanged');

    // A new prepare is refused while an active submission / unknown exists.
    const retryA = prepareStep1Attempt(store, prepareArgs({ walletId: W1, agentId: AGENT_1004, credentialIndex: 0 }));
    eq(retryA.ok, false, 're-prepare refused while submitted');
    eq((retryA as { reason: string }).reason, 'active_submission_exists', 'reason');
    const retryB = prepareStep1Attempt(store, prepareArgs({ walletId: W2, agentId: AGENT_1005, credentialIndex: 2 }));
    eq(retryB.ok, false, 're-prepare refused while unknown');
    eq((retryB as { reason: string }).reason, 'active_unknown_attempt_exists', 'reason');
    const retryC = prepareStep1Attempt(store, prepareArgs({ walletId: W3, agentId: AGENT_1006, credentialIndex: 4 }));
    eq(retryC.ok, false, 're-prepare refused while submitted (unreachable)');
    eq((retryC as { reason: string }).reason, 'active_submission_exists', 'reason');
  } finally {
    store.close();
  }
});

// ── 4. real launcher creates the store ───────────────────────────────────────

test('04. real launcher creates provisioning.db at startup', async () => {
  const { dir, token, handle } = await ensureLiveRig();
  const provPath = join(dir, 'provisioning.db');
  ok(existsSync(provPath), 'launcher created provisioning.db in the state dir');
  const check = new DatabaseSync(provPath);
  try {
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='provisioning_attempts'").all() as Array<Record<string, unknown>>;
    eq(tables.length, 1, 'provisioning_attempts table exists');
  } finally {
    check.close();
  }
  const r = await apiGet(handle.port, `/api/wallets?owner=${OWNER}`, token);
  eq(r.status, 200, 'GET /api/wallets 200');
  eq(r.json.ok, true, 'GET /api/wallets ok');
  eq(r.json.wallets.length, 3, 'three fixture wallets listed');
  for (const w of r.json.wallets as Array<{ provisioning: { state: string; accountAddress: string | null } }>) {
    eq(w.provisioning.state, 'not_started', 'no attempt yet -> not_started');
    eq(w.provisioning.accountAddress, null, 'no address before any attempt');
  }
});

// ── 5. prepared attempt visible to launcher + website ───────────────────────

test('05. prepared attempt written through the deploy-script path is visible to the launcher and the website', async () => {
  const { dir, token, handle } = await ensureLiveRig();
  // The deploy script writes through its own ProvisioningStore connection
  // on the same file while the launcher runs.
  const writer = new ProvisioningStore({ path: provisioningDbPath(dir) });
  try {
    const prepared = prepareStep1Attempt(writer, prepareArgs({ walletId: W1, agentId: AGENT_1004, credentialIndex: 0 }));
    eq(prepared.ok, true, 'prepare succeeds against the launcher database');
    if (!prepared.ok) throw new Error('prepare failed in fixture');
    eq(prepared.attempt.state, 'prepared', 'attempt is prepared');
    eq(prepared.attempt.expectedAccountAddress, EXPECTED_ADDRESS, 'expected address recorded (fixture only)');
  } finally {
    writer.close();
  }
  const r = await apiGet(handle.port, `/api/wallets?owner=${OWNER}`, token);
  eq(r.status, 200, 'GET /api/wallets 200');
  const w1 = (r.json.wallets as Array<any>).find((w) => w.walletId === W1);
  ok(w1 !== undefined, 'wallet 1004 listed');
  eq(w1.provisioning.state, 'prepared', 'API reports prepared');
  eq(w1.provisioning.accountAddress, null, 'API reports no account address before confirmation');
  eq(w1.accountAddress, null, 'wallet record has no account address');
  ok(w1.provisioning.accountAddress !== EXPECTED_ADDRESS, 'fixture expected address is never surfaced as an account');
  const detail = await apiGet(handle.port, `/api/wallet?walletId=${W1}`, token);
  eq(detail.status, 200, 'GET /api/wallet 200');
  eq(detail.json.wallet.provisioning.state, 'prepared', 'single-wallet endpoint agrees');
  eq(detail.json.wallet.provisioning.accountAddress, null, 'single-wallet endpoint reports no address');
  const site = await fetch(`http://127.0.0.1:${handle.port}/website/`);
  eq(site.status, 200, 'GET /website/ 200');
});

// ── 6. submitted + unknown survive restart ───────────────────────────────────

test('06. submitted and unknown states survive a launcher restart', async () => {
  const first = await ensureLiveRig();
  const writer = new ProvisioningStore({ path: provisioningDbPath(first.dir) });
  let submittedId = '';
  let unknownId = '';
  try {
    const prepared2 = prepareStep1Attempt(writer, prepareArgs({ walletId: W2, agentId: AGENT_1005, credentialIndex: 2 }));
    eq(prepared2.ok, true, 'prepare W2');
    if (!prepared2.ok) throw new Error('prepare W2 failed');
    const submitted = submitStep1Attempt(writer, prepared2.attempt.attemptId, TX_HASH);
    eq(submitted.ok, true, 'submit W2');
    if (!submitted.ok) throw new Error('submit W2 failed');
    submittedId = submitted.attempt.attemptId;
    const prepared3 = prepareStep1Attempt(writer, prepareArgs({ walletId: W3, agentId: AGENT_1006, credentialIndex: 4 }));
    eq(prepared3.ok, true, 'prepare W3');
    if (!prepared3.ok) throw new Error('prepare W3 failed');
    const unknown = writer.transition(prepared3.attempt.attemptId, 'unknown', { detail: 'submit outcome unknown (node unreachable)', nowSec: NOW });
    eq(unknown.state, 'unknown', 'W3 is unknown');
    unknownId = unknown.attemptId;
  } finally {
    writer.close();
  }
  // Pre-restart: the launcher already sees both states.
  const before = await apiGet(first.handle.port, `/api/wallets?owner=${OWNER}`, first.token);
  const byIdBefore = new Map((before.json.wallets as Array<any>).map((w) => [w.walletId, w.provisioning.state]));
  eq(byIdBefore.get(W2), 'submitted', 'submitted visible before restart');
  eq(byIdBefore.get(W3), 'unknown', 'unknown visible before restart');

  const second = await restartLiveRig();
  const after = await apiGet(second.handle.port, `/api/wallets?owner=${OWNER}`, second.token);
  eq(after.status, 200, 'GET /api/wallets 200 after restart');
  const wallets = after.json.wallets as Array<any>;
  const byId = new Map(wallets.map((w) => [w.walletId, w]));
  eq(byId.get(W1)?.provisioning.state, 'prepared', 'prepared survives restart');
  eq(byId.get(W2)?.provisioning.state, 'submitted', 'submitted survives restart');
  eq(byId.get(W3)?.provisioning.state, 'unknown', 'unknown survives restart');
  for (const w of wallets) {
    eq(w.provisioning.accountAddress, null, `no address for ${w.walletId} after restart`);
    eq(w.accountAddress, null, `no record address for ${w.walletId} after restart`);
    eq(w.paymentReady, false, `not payment-ready for ${w.walletId}`);
  }
  // Direct store read: same attempt ids, same tx hash, no rows gained/lost.
  const reader = new ProvisioningStore({ path: provisioningDbPath(second.dir) });
  try {
    const all: ProvisioningAttempt[] = [
      ...reader.listAttempts(W1),
      ...reader.listAttempts(W2),
      ...reader.listAttempts(W3),
    ];
    eq(all.length, 3, 'exactly three attempts after restart (none created or lost)');
    const ids = new Set(all.map((a) => a.attemptId));
    ok(ids.has(submittedId), 'submitted attempt id unchanged across restart');
    ok(ids.has(unknownId), 'unknown attempt id unchanged across restart');
    const sub = all.find((a) => a.attemptId === submittedId);
    eq(sub?.txHash, TX_HASH, 'submitted tx hash unchanged across restart');
    eq(sub?.state, 'submitted', 'submitted state unchanged in the store');
  } finally {
    reader.close();
  }
});

// ── 7. duplicate allocation rejected ─────────────────────────────────────────

test('07. duplicate allocation is rejected against the launcher store', async () => {
  const { dir } = await ensureLiveRig();
  const store = new ProvisioningStore({ path: provisioningDbPath(dir) });
  try {
    const active = store.getActiveAttempt(W1);
    ok(active !== null && active.state === 'prepared', 'W1 has an active prepared attempt');
    const build = deserializeStep1Build(active!.buildJson);
    throws(
      () =>
        store.createPreparedAttempt({
          walletId: W1,
          agentId: AGENT_1004,
          ownerWalletAddress: OWNER,
          network: CAIP2,
          identityCredentialIndex: 0,
          agentPublicKeyHex: AGENT_KEY,
          recoveryPublicKeyHex: RECOVERY_KEY,
          build,
          nowSec: NOW,
        }),
      'UNIQUE constraint failed',
      'second prepared attempt for the same wallet hits the partial unique index',
    );
    const used = store.usedIdentityNumbers(OWNER, CAIP2);
    eq(JSON.stringify(used), JSON.stringify([0, 1, 2, 3, 4, 5]), 'consumed pairs are 0/1, 2/3, 4/5');
    const next = allocateAgentIdentityPair(used);
    eq(next.ok, true, 'a free pair remains');
    if (next.ok) {
      eq(next.pair.agentIdentityNumber, 6, 'allocator skips the consumed pairs');
      eq(next.pair.recoveryIdentityNumber, 7, 'recovery is agent + 1');
    }
  } finally {
    store.close();
  }
});

// ── 8. fail closed ───────────────────────────────────────────────────────────

test('08. launcher fails closed when the provisioning store is unavailable', async () => {
  skipLiveIfUnavailable('fail-closed launcher');
  const dir = tmpDir('agent-provisioning-failclosed-');
  try {
    mkdirSync(join(dir, 'provisioning.db')); // a directory, not a file
    const port = await freePort();
    const { code, stdout, stderr } = await runLauncherExpectExit(dir, port);
    ok(code !== null, 'launcher exited (did not hang)');
    eq(code, 1, 'exit code 1');
    ok(stderr.includes('pairing server failed to start'), 'startup-failure line on stderr');
    ok(!stdout.includes('AgentTrust pairing server on http'), 'server never started listening');
    ok(!existsSync(join(dir, 'wallets.db')), 'no wallet database created on the failed start');
    let refused = false;
    try {
      await fetch(`http://127.0.0.1:${port}/api/session/health`);
    } catch {
      refused = true;
    }
    ok(refused, 'port never listens');
  } finally {
    cleanup(dir);
  }
});

// ── 9. website reads the same durable state ──────────────────────────────────

test('09. website reads the same durable provisioning state', async () => {
  const { dir, token, handle } = await ensureLiveRig();
  const site = await fetch(`http://127.0.0.1:${handle.port}/website/`);
  eq(site.status, 200, 'GET /website/ 200');
  const siteIndex = await fetch(`http://127.0.0.1:${handle.port}/website/index.html`);
  eq(siteIndex.status, 200, 'GET /website/index.html 200');
  const r = await apiGet(handle.port, `/api/wallets?owner=${OWNER}`, token);
  eq(r.status, 200, 'GET /api/wallets 200');
  const apiStates = new Map((r.json.wallets as Array<any>).map((w) => [w.walletId, w.provisioning.state]));
  const reader = new ProvisioningStore({ path: provisioningDbPath(dir) });
  try {
    for (const walletId of [W1, W2, W3]) {
      const active = reader.getActiveAttempt(walletId);
      ok(active !== null, `store has an active attempt for ${walletId}`);
      eq(apiStates.get(walletId), active!.state, `API state matches the store for ${walletId}`);
      const w = (r.json.wallets as Array<any>).find((x) => x.walletId === walletId);
      eq(w.provisioning.accountAddress, null, `API reports no address for ${walletId}`);
    }
  } finally {
    reader.close();
  }
});

// ── 10. clean stop + cleanup ─────────────────────────────────────────────────

test('10. launcher stops cleanly and temp state is removed', async () => {
  skipLiveIfUnavailable('launcher stop');
  const { dir } = await ensureLiveRig();
  const code = await stopLauncher(rig.handle!);
  eq(code, 0, 'launcher exits 0 on SIGTERM');
  rig.handle = null;
  cleanup(dir);
  rig.dir = null;
  rig.token = null;
  ok(!existsSync(dir), 'temp state dir removed');
});

// ── runner ───────────────────────────────────────────────────────────────────

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    if (e instanceof TestSkipped) {
      console.log(`SKIP ${name} — ${e.message}`);
      continue;
    }
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
// Never leave a launcher running behind the suite.
await stopLiveRig();
console.log(
  `\nagent-a-provisioning-store-launcher: ${tests.length - failed - skipped.length}/${tests.length} passed, ${failed} failed, ${skipped.length} skipped${liveSkipped ? ' (LIVE TESTS SKIPPED — ubuntu user unavailable)' : ''}`,
);
if (failed > 0) process.exit(1);
if (liveSkipped) process.exit(3);
process.exit(0);
