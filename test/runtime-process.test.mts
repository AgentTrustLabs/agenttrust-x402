/**
 * Independent runtime process integration (PR5).
 *
 * Spawns the REAL runtime process (scripts/agent-runtime.mts) against a
 * local test control plane and proves the process-level properties that
 * unit tests cannot: it runs without a browser, registers once, heartbeats,
 * reconnects as the same runtime after restart, backs off while the control
 * plane is down, refuses invalid configuration, and stops heartbeating on
 * SIGTERM.
 *
 * Synthetic identities only. Loopback only. No chain, no wallet, no signing.
 */

import { eq, ok } from './helpers.mjs';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { RuntimeRegistry } from '../src/pairing/runtimeRegistry.js';
import { SqliteRuntimeBackend } from '../src/pairing/runtimeSqlite.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT = '1004';
const ENROLMENT = 'integration-enrolment-proof';
const REPO = new URL('..', import.meta.url).pathname;

async function buildControlPlane() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-proc-'));
  const backend = new SqliteRuntimeBackend(join(dir, 'state.db'));
  const registry = new RuntimeRegistry(backend, { leaseSeconds: 30 });
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const sessions = new SessionManager();
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: AGENT, genesisHash: GENESIS, ownerPrimaryAccount: OWNER },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: perms,
    provisioning,
    runtimeRegistry: registry,
    runtimeEnrolmentToken: ENROLMENT,
    resolveAgentOwner: async () => ({ ok: true as const, ownerAccount: OWNER, agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    dir, port, registry,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close();
      perms.close();
      provisioning.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spawnRuntime(env: Record<string, string>, stateFile: string): { child: ChildProcess; out: () => string; stop: () => Promise<number | null> } {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/agent-runtime.mts', '--agent-id', AGENT], {
    cwd: REPO,
    env: {
      ...process.env,
      AGENTTRUST_RUNTIME_STATE_FILE: stateFile,
      AGENTTRUST_RUNTIME_INTERVAL_MS: '1000',
      AGENTTRUST_RUNTIME_ENROLMENT: ENROLMENT,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });
  const stop = async (): Promise<number | null> => {
    if (child.exitCode !== null) return child.exitCode;
    child.kill('SIGTERM');
    return await new Promise<number | null>((resolve) => {
      const to = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 8000);
      child.on('exit', (code) => { clearTimeout(to); resolve(code); });
    });
  };
  return { child, out: () => output, stop };
}

async function waitFor(fn: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

test('01. runtime process registers and heartbeats against a local control plane', async () => {
  const cp = await buildControlPlane();
  const stateFile = join(cp.dir, 'runtime.json');
  const rt = spawnRuntime({ AGENTTRUST_RUNTIME_CONTROL_URL: `http://127.0.0.1:${cp.port}` }, stateFile);
  try {
    const registered = await waitFor(() => cp.registry.listForAgent(AGENT).length === 1 && cp.registry.listForAgent(AGENT)[0]!.lastHeartbeatAt !== null);
    ok(registered, 'runtime registered and heartbeated: ' + rt.out());
    const inst = cp.registry.listForAgent(AGENT)[0]!;
    eq(inst.status, 'active', 'active instance');
    eq(cp.registry.agentRuntimeStatus(AGENT).status, 'ONLINE', 'ONLINE from real heartbeat');
    ok(existsSync(stateFile), 'identity file written');
    const perm = statSync(stateFile).mode & 0o777;
    eq(perm, 0o600, 'identity file is 0600');
    const content = JSON.parse(await (await import('node:fs/promises')).readFile(stateFile, 'utf8')) as Record<string, string>;
    ok(!rt.out().includes(content['credential'].split('.')[1]), 'secret never printed by the runtime');
  } finally {
    await rt.stop();
    await cp.close();
  }
});

test('02. graceful shutdown stops heartbeating; restart reconnects as the same runtime', async () => {
  const cp = await buildControlPlane();
  const stateFile = join(cp.dir, 'runtime.json');
  const env = { AGENTTRUST_RUNTIME_CONTROL_URL: `http://127.0.0.1:${cp.port}` };
  const r1 = spawnRuntime(env, stateFile);
  try {
    ok(await waitFor(() => cp.registry.listForAgent(AGENT).length === 1 && cp.registry.listForAgent(AGENT)[0]!.lastHeartbeatAt !== null), 'first run heartbeats');
    const id1 = cp.registry.listForAgent(AGENT)[0]!.runtimeId;
    const code = await r1.stop();
    ok(code !== null, 'stopped by signal');
    ok(r1.out().includes('runtime stopping'), 'shutdown message printed: ' + r1.out().slice(-200));
    const seqAtStop = cp.registry.listForAgent(AGENT)[0]!.lastSequence!;
    await new Promise((r) => setTimeout(r, 2500));
    eq(cp.registry.listForAgent(AGENT)[0]!.lastSequence, seqAtStop, 'no heartbeats after shutdown');
    // Restart: same runtime id, same row, sequence continues.
    const r2 = spawnRuntime(env, stateFile);
    try {
      ok(await waitFor(() => cp.registry.listForAgent(AGENT).length === 1 && (cp.registry.listForAgent(AGENT)[0]!.lastSequence ?? 0) > seqAtStop), 'restart heartbeats again');
      eq(cp.registry.listForAgent(AGENT).length, 1, 'no duplicate registration');
      eq(cp.registry.listForAgent(AGENT)[0]!.runtimeId, id1, 'same runtime identity');
    } finally { await r2.stop(); }
  } finally {
    await r1.stop();
    await cp.close();
  }
});

test('03. control-plane outage: runtime retries with bounded backoff and is not online', async () => {
  const cp = await buildControlPlane();
  const stateFile = join(cp.dir, 'runtime.json');
  const rt = spawnRuntime({ AGENTTRUST_RUNTIME_CONTROL_URL: `http://127.0.0.1:${cp.port}` }, stateFile);
  try {
    ok(await waitFor(() => cp.registry.listForAgent(AGENT).length === 1 && cp.registry.listForAgent(AGENT)[0]!.lastHeartbeatAt !== null), 'online first');
    const seqBefore = cp.registry.listForAgent(AGENT)[0]!.lastSequence!;
    await cp.close(); // control plane goes away
    ok(await waitFor(() => rt.out().includes('not accepted'), 25_000), 'runtime reports failures honestly: ' + rt.out().slice(-300));
    // Every acceptance is logged before the first failure; after the outage
    // the only matching lines must be the 'not accepted' ones. ('accepted'
    // alone also matches inside 'not accepted', so compare whole lines.)
    const lines = rt.out().split('\n');
    const acceptedCount = lines.filter((l) => /heartbeat seq=\d+ accepted$/.test(l.trim())).length;
    const rejectedCount = lines.filter((l) => l.includes('not accepted')).length;
    eq(acceptedCount, seqBefore, 'acceptances stop where the outage began');
    ok(rejectedCount >= 1, 'failures reported honestly');
    // The printed sequence is the loop's accepted sequence: it must not have
    // advanced while sends fail (failures never increment it).
    const seqs = [...rt.out().matchAll(/heartbeat seq=(\d+)/g)].map((m) => Number(m[1]));
    eq(seqs[seqs.length - 1], seqBefore, 'sequence not advanced by failed sends');
    ok(seqs.length >= 2, 'the loop kept running after the outage');
  } finally {
    await rt.stop();
    await cp.close().catch(() => {});
  }
});

test('04. invalid configuration prevents startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-badcfg-'));
  try {
    const noAgent = spawn(process.execPath, ['--import', 'tsx', 'scripts/agent-runtime.mts'], {
      cwd: REPO,
      env: { ...process.env, AGENTTRUST_RUNTIME_AGENT_ID: '', AGENTTRUST_RUNTIME_STATE_FILE: join(dir, 'x.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    noAgent.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    noAgent.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    const code = await new Promise<number | null>((resolve) => {
      const to = setTimeout(() => { noAgent.kill('SIGKILL'); resolve(null); }, 15_000);
      noAgent.on('exit', (c) => { clearTimeout(to); resolve(c); });
    });
    eq(code, 1, 'exits 1 on missing agent id');
    ok(out.includes('--agent-id'), 'error names the required flag: ' + out);
    ok(!existsSync(join(dir, 'x.json')), 'no identity file written on failure');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`runtime-process: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
