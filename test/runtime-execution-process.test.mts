/**
 * Independent runtime execution, process level.
 *
 * Spawns the real runtime process with task execution enabled against a
 * local control plane + shared task store, and proves the worker claims and
 * completes a free A2A task with no browser involved, respects agent
 * isolation, and that the signing client fails closed when the control
 * plane is unreachable.
 */

import { eq, ok } from './helpers.mjs';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { requestRuntimeSignature } from '../scripts/agent-runtime.mts';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import type { Task } from '../src/a2a/types.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_A = '1004';
const AGENT_B = '9002';
const ENROLMENT = 'exec-enrolment-proof';
const REPO = new URL('..', import.meta.url).pathname;

async function buildControlPlane(dir: string) {
  const backend = new SqliteRuntimeBackend(join(dir, 'state.db'));
  const registry = new RuntimeRegistry(backend, { leaseSeconds: 30 });
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions: new SessionManager(),
    config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER },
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
    port, registry,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close();
      perms.close();
      provisioning.close();
    },
  };
}

function spawnRuntime(env: Record<string, string>, stateFile: string, agentId = AGENT_A): { child: ChildProcess; out: () => string; stop: () => Promise<number | null> } {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/agent-runtime.mts', '--agent-id', agentId], {
    cwd: REPO,
    env: { ...process.env, AGENTTRUST_RUNTIME_STATE_FILE: stateFile, AGENTTRUST_RUNTIME_INTERVAL_MS: '1000', AGENTTRUST_RUNTIME_ENROLMENT: ENROLMENT, ...env },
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

function freeTask(id: string, text: string): Task {
  return {
    id, contextId: 'ctx_' + id,
    status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
    history: [{ messageId: 'm_' + id, role: 'ROLE_USER', parts: [{ text }] }],
    artifacts: [],
  } as Task;
}

async function waitFor(fn: () => boolean, timeoutMs = 20_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

test('01. runtime process executes a free task end to end; other agent untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-exec-proc-'));
  const cp = await buildControlPlane(dir);
  const taskDb = join(dir, 'state.db');
  const { SkillRegistry } = await import('../src/pairing/skillRegistry.js');
  const { SqliteSkillRegistryBackend } = await import('../src/pairing/skillSqlite.js');
  const skills = new SkillRegistry(new SqliteSkillRegistryBackend(taskDb));
  ok(skills.register({ skillId: 'echo', name: 'Echo', description: 'echo', version: '1.0.0', compatibility: '>=1.0.0 <2.0.0', inputSchema: { kind: 'text' }, outputSchema: { kind: 'text-json' }, requiredCapabilities: [], requiredPermissions: [], executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false }, resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 }, risk: 'low', publisher: OWNER, status: 'active' }).ok, 'echo registered');
  ok(skills.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'echo granted to agent A');
  skills.close();
  const tasks = new A2ATaskStore({ path: taskDb });
  tasks.create({ task: freeTask('ta', 'hello from A'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
  tasks.create({ task: freeTask('tb', 'hello from B'), callerAgentId: '2003', providerAgentId: AGENT_B, skillId: 'echo', paymentStatus: 'not_required' });
  const rt = spawnRuntime({
    AGENTTRUST_RUNTIME_CONTROL_URL: `http://127.0.0.1:${cp.port}`,
    AGENTTRUST_RUNTIME_TASK_DB: taskDb,
  }, join(dir, 'runtime.json'));
  try {
    ok(await waitFor(() => tasks.get('ta')?.taskState === 'TASK_STATE_COMPLETED'), 'A task completed by the process: ' + rt.out());
    eq(tasks.get('tb')!.taskState, 'TASK_STATE_SUBMITTED', 'B task untouched by A runtime');
    const out = rt.out();
    ok(out.includes('outcome=completed'), 'outcome logged: ' + out.split('\n').filter((l) => l.includes('task')).join(' | '));
    // Heartbeat still flows alongside execution.
    ok(await waitFor(() => cp.registry.listForAgent(AGENT_A)[0]?.lastHeartbeatAt !== null), 'heartbeat active');
  } finally {
    await rt.stop();
    tasks.close();
    await cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02. signing client fails closed when the control plane is unreachable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-sign-outage-'));
  try {
    const result = await requestRuntimeSignature(
      'http://127.0.0.1:1',
      { runtimeId: 'rt_deadbeefdeadbeef', credential: 'rt_deadbeefdeadbeef.' + 'ab'.repeat(32), agentId: AGENT_A },
      { agentId: AGENT_A, walletId: 'w_a', network: CAIP2, digestHex: 'ab'.repeat(32) },
    );
    eq(result.ok, false, 'no signature while unreachable');
    if (!result.ok) eq(result.status, 0, 'transport failure surfaced');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('03. REAL PROCESS: policy boundary decides execution in the spawned runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-policy-proc-'));
  const cp = await buildControlPlane(dir);
  const taskDb = join(dir, 'state.db');
  const { SkillRegistry } = await import('../src/pairing/skillRegistry.js');
  const { SqliteSkillRegistryBackend } = await import('../src/pairing/skillSqlite.js');
  const { PolicyEngine } = await import('../src/pairing/policyEngine.js');
  const { SqlitePolicyBackend } = await import('../src/pairing/policySqlite.js');
  const skills = new SkillRegistry(new SqliteSkillRegistryBackend(taskDb));
  ok(skills.register({ skillId: 'echo', name: 'Echo', description: 'echo', version: '1.0.0', compatibility: '>=1.0.0 <2.0.0', inputSchema: { kind: 'text' }, outputSchema: { kind: 'text-json' }, requiredCapabilities: [], requiredPermissions: [], executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false }, resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 }, risk: 'low', publisher: OWNER, status: 'active' }).ok, 'echo registered');
  ok(skills.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'grant');
  skills.close();
  const policy = new PolicyEngine({ backend: new SqlitePolicyBackend(taskDb) });
  const doc = (version: string, status: string) => ({
    schema: 'agenttrust.policy/1', policyId: 'pol.echo.a', version, owner: OWNER, agentId: AGENT_A,
    action: 'skill.invoke', resource: 'echo', requiredCapabilities: [], requiredPermissions: [],
    network: CAIP2, spending: null, approval: 'never', validFrom: null, validUntil: null,
    status, effect: 'allow', createdAt: 1_700_000_000, updatedAt: 1_700_000_000,
    audit: { createdBy: OWNER, reason: 'process test' },
  });
  ok(policy.define(doc('1.0.0', 'active'), { owner: OWNER }).ok, 'policy active');
  const tasks = new A2ATaskStore({ path: taskDb });
  tasks.create({ task: freeTask('tp1', 'via policy'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
  const rt = spawnRuntime({
    AGENTTRUST_RUNTIME_CONTROL_URL: `http://127.0.0.1:${cp.port}`,
    AGENTTRUST_RUNTIME_TASK_DB: taskDb,
    AGENTTRUST_RUNTIME_OWNER_ADDRESS: OWNER,
    AGENTTRUST_RUNTIME_NETWORK: CAIP2,
  }, join(dir, 'runtime.json'));
  try {
    ok(await waitFor(() => tasks.get('tp1')?.taskState === 'TASK_STATE_COMPLETED'), 'allowed task completed: ' + rt.out());
    const decisions = policy.decisions(OWNER);
    ok(decisions.some((d) => d.result === 'ALLOW' && d.agentId === AGENT_A && d.action === 'skill.invoke'), 'ALLOW decision audited: ' + JSON.stringify(decisions));
    // Revoke the policy; the next task must be refused by the running process.
    ok(policy.define(doc('1.0.1', 'revoked'), { owner: OWNER }).ok, 'policy revoked');
    tasks.create({ task: freeTask('tp2', 'must not run'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    ok(await waitFor(() => rt.out().includes('policy_deny:policy_revoked')), 'revoked task refused in-process: ' + rt.out().split('\n').filter((l) => l.includes('task')).join(' | '));
    eq(tasks.get('tp2')!.taskState, 'TASK_STATE_SUBMITTED', 'refused task never claimed');
    const after = policy.decisions(OWNER);
    ok(after.some((d) => d.result === 'DENY' && d.reasonCode === 'policy_revoked'), 'DENY decision audited');
  } finally {
    await rt.stop();
    policy.close();
    tasks.close();
    await cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`runtime-execution-process: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
