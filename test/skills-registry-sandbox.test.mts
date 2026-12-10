/**
 * Skills registry, authorization and execution sandbox.
 *
 * Registry/authorization: pure unit tests over the real SkillRegistry with an
 * in-memory backend. Sandbox: REAL PROCESS tests over the actual sandbox
 * (child process, permission model, network namespace where the host allows)
 * plus runtime integration through the real SQLite task store.
 * No chain, no wallet, no secrets.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SkillRegistry,
  InMemorySkillRegistryBackend,
  validateSkillManifest,
  manifestIntegrityHash,
  canonicalManifestJson,
  BUILTIN_SKILL_MANIFESTS,
  ensureBuiltinSkills,
  type SkillManifest,
} from '../src/pairing/skillRegistry.js';
import { SqliteSkillRegistryBackend } from '../src/pairing/skillSqlite.js';
import { SkillSandbox, detectSandbox } from '../src/pairing/skillSandbox.js';
import { RuntimeWorker } from '../src/pairing/runtimeWorker.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import type { Task } from '../src/a2a/types.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const PUBLISHER = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_A = '1004';
const AGENT_B = '9002';

function manifest(over: Partial<SkillManifest> = {}): SkillManifest {
  return {
    skillId: 'demo_skill',
    name: 'Demo skill',
    description: 'A deterministic demo skill',
    version: '1.0.0',
    compatibility: '>=1.0.0 <2.0.0',
    inputSchema: { kind: 'text' },
    outputSchema: { kind: 'text-json' },
    requiredCapabilities: [],
    requiredPermissions: [],
    executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false },
    resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 },
    risk: 'low',
    publisher: PUBLISHER,
    status: 'active',
    ...over,
  };
}

function registry(): SkillRegistry {
  return new SkillRegistry(new InMemorySkillRegistryBackend());
}

test('01. a valid manifest registers and is discoverable when active', () => {
  const r = registry();
  const out = r.register(manifest());
  ok(out.ok, 'registered');
  const stored = r.get('demo_skill', '1.0.0').stored;
  ok(stored !== null, 'stored');
  eq(stored!.integrityHash, manifestIntegrityHash(manifest()), 'integrity hash is sha256 of canonical json');
  eq(r.discover().length, 1, 'discovered');
  eq(r.discover()[0].executable, true, 'active is executable');
});

test('02. malformed manifests are rejected (including unknown fields)', () => {
  const r = registry();
  for (const [label, bad] of [
    ['unknown top-level field', { ...manifest(), requirdCapabilities: ['x'] }],
    ['unknown constraint', { ...manifest(), executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false, hostAccess: true } }],
    ['bad version', { ...manifest(), version: '1.0' }],
    ['bad skill id', { ...manifest(), skillId: 'Demo-Skill' }],
    ['negative timeout', { ...manifest(), resourceLimits: { timeoutMs: -1, maxOutputBytes: 1, maxConcurrency: 1, maxMemoryKb: 1024 } }],
    ['bad risk', { ...manifest(), risk: 'critical' }],
    ['bad status', { ...manifest(), status: 'live' }],
    ['missing publisher', { ...manifest(), publisher: '' }],
  ] as Array<[string, unknown]>) {
    const out = r.register(bad);
    eq(out.ok, false, label);
    if (!out.ok) eq(out.reason, 'invalid_manifest', label + ' reason');
  }
  eq(r.discover().length, 0, 'nothing registered');
});

test('03. duplicate identity: same manifest is idempotent, a different one conflicts', () => {
  const r = registry();
  ok(r.register(manifest()).ok, 'first');
  ok(r.register(manifest()).ok, 'same manifest again is idempotent');
  const conflict = r.register(manifest({ description: 'changed under the same version' }));
  eq(conflict.ok, false, 'different manifest conflicts');
  if (!conflict.ok) eq(conflict.reason, 'conflict', 'conflict reason');
});

test('04. version selection is explicit and deterministic; no latest drift', () => {
  const r = registry();
  ok(r.register(manifest({ version: '1.0.0' })).ok, 'v1');
  ok(r.register(manifest({ version: '1.2.0', description: 'newer' })).ok, 'v1.2');
  ok(r.register(manifest({ version: '1.10.0', description: 'much newer' })).ok, 'v1.10');
  eq(r.activeVersions('demo_skill').join(','), '1.10.0,1.2.0,1.0.0', 'semver order, highest first (not lexicographic)');
  eq(r.discover({ version: '1.2.0' }).length, 1, 'explicit version filter');
  eq(r.discover({ version: '1.2.0' })[0].version, '1.2.0', 'exact version returned');
});

test('05. a tampered stored manifest fails integrity on read and authorization', () => {
  const backend = new InMemorySkillRegistryBackend();
  const r = new SkillRegistry(backend);
  ok(r.register(manifest()).ok, 'registered');
  const row = backend.getSkill('demo_skill', '1.0.0')!;
  backend.putSkill({ ...row, manifestJson: JSON.stringify({ ...manifest(), description: 'tampered' }) });
  const loaded = r.get('demo_skill', '1.0.0');
  eq(loaded.stored, null, 'tampered row not served');
  if (loaded.stored === null) eq(loaded.reason, 'integrity_mismatch', 'integrity reason');
});

test('06. lifecycle: only active is executable; revoked is terminal', () => {
  const r = registry();
  ok(r.register(manifest({ status: 'validated' })).ok, 'registered as validated');
  ok(r.grant({ agentId: AGENT_A, skillId: 'demo_skill', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0').ok, false, 'validated is not executable');
  ok(r.setStatus('demo_skill', '1.0.0', 'active').ok, 'activated');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0').ok, true, 'active executes');
  ok(r.setStatus('demo_skill', '1.0.0', 'disabled').ok, 'disabled');
  const auth = r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0');
  eq(auth.ok, false, 'disabled does not execute');
  if (!auth.ok) eq(auth.reason, 'skill_not_executable', 'lifecycle reason');
  ok(r.setStatus('demo_skill', '1.0.0', 'revoked').ok, 'revoked');
  const back = r.setStatus('demo_skill', '1.0.0', 'active');
  eq(back.ok, false, 'revoked is terminal');
  eq(r.discover({ status: 'revoked' }).length, 1, 'revoked visible only under an explicit status filter');
  eq(r.discover().length, 0, 'revoked never offered as executable');
});

test('07. discovery filters by capability, permission and status', () => {
  const r = registry();
  ok(r.register(manifest({ skillId: 'alpha_skill', requiredCapabilities: ['read_files'], requiredPermissions: ['wallet_read'] })).ok, 'alpha');
  ok(r.register(manifest({ skillId: 'beta_skill', status: 'validated' })).ok, 'beta');
  eq(r.discover().map((s) => s.skillId).join(','), 'alpha_skill', 'only active by default');
  eq(r.discover({ capability: 'read_files' }).length, 1, 'capability filter');
  eq(r.discover({ capability: 'nonexistent' }).length, 0, 'unknown capability matches nothing');
  eq(r.discover({ permission: 'wallet_read' })[0].skillId, 'alpha_skill', 'permission filter');
  eq(r.discover({ status: 'validated' })[0].skillId, 'beta_skill', 'explicit status filter');
});

test('08. an agent without a grant is refused; a revoked grant applies immediately', () => {
  const r = registry();
  ok(r.register(manifest()).ok, 'registered');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0').ok, false, 'no grant');
  ok(r.grant({ agentId: AGENT_A, skillId: 'demo_skill', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0').ok, true, 'granted agent runs');
  eq(r.authorizeExecution(AGENT_B, 'demo_skill', '1.0.0').ok, false, 'cross-agent refused');
  ok(r.revokeGrant({ agentId: AGENT_A, skillId: 'demo_skill', version: '1.0.0' }).ok, 'revoked');
  const after = r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0');
  eq(after.ok, false, 'revoked grant refused on the next execution');
  if (!after.ok) eq(after.reason, 'grant_revoked', 'grant revoked reason');
  eq(r.listGrants(AGENT_A)[0].status, 'revoked', 'grant row kept for audit');
});

test('09. a skill cannot use an undeclared capability', () => {
  const r = registry();
  ok(r.register(manifest({ requiredCapabilities: ['read_files'] })).ok, 'registered');
  ok(r.grant({ agentId: AGENT_A, skillId: 'demo_skill', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0', []).ok, false, 'capability not provided → refused');
  eq(r.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0', ['read_files']).ok, true, 'declared + provided → allowed');
});

test('10. persistence: manifests and grants survive a backend reopen (SQLite)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-reg-'));
  try {
    const db = join(dir, 'state.db');
    const b1 = new SqliteSkillRegistryBackend(db);
    const r1 = new SkillRegistry(b1);
    ok(r1.register(manifest()).ok, 'registered');
    ok(r1.setStatus('demo_skill', '1.0.0', 'active').ok, 'active');
    ok(r1.grant({ agentId: AGENT_A, skillId: 'demo_skill', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
    b1.close();
    const b2 = new SqliteSkillRegistryBackend(db);
    const r2 = new SkillRegistry(b2);
    eq(r2.get('demo_skill', '1.0.0').stored?.status, 'active', 'status persisted');
    eq(r2.authorizeExecution(AGENT_A, 'demo_skill', '1.0.0').ok, true, 'grant persisted');
    b2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('11. builtins: shipped manifests validate and seed idempotently', () => {
  const r = registry();
  for (const m of BUILTIN_SKILL_MANIFESTS) {
    const v = validateSkillManifest(m);
    ok(v.ok, 'builtin valid: ' + m.skillId);
  }
  eq(ensureBuiltinSkills(r), BUILTIN_SKILL_MANIFESTS.length, 'first seed adds all');
  eq(ensureBuiltinSkills(r), 0, 'second seed adds none');
});

// ── sandbox: REAL PROCESS ────────────────────────────────────────────────

function sandbox(): SkillSandbox {
  return new SkillSandbox({ allowTestProbes: true });
}

const LIMITS = { timeoutMs: 8000, maxOutputBytes: 65536, maxConcurrency: 1, network: false };

test('12. sandbox runs a skill in a separate process with no network and a scrubbed env', async () => {
  const probe = detectSandbox();
  ok(probe.prefix.length > 0, 'host permits a network namespace: ' + probe.prefix.join(' '));
  process.env['AGENTTRUST_SANDBOX_TEST_SECRET'] = 'must-not-leak';
  try {
    const sb = sandbox();
    const r = await sb.run('test_env_probe', { skillId: 'test_env_probe', input: null, limits: LIMITS });
    ok(r.ok, 'probe ran: ' + JSON.stringify(r).slice(0, 200));
    if (r.ok) {
      const d = (r.output as { data: Record<string, unknown> }).data;
      const envKeys = d['envKeys'] as string[];
      ok(!envKeys.includes('AGENTTRUST_SANDBOX_TEST_SECRET'), 'parent secret env not inherited');
      eq(d['secretPresent'], false, 'secret absent in child');
      eq(d['vaultishEnvPresent'], false, 'no vault/password/seed/token env keys');
      eq(d['fsReadEtcHostname'], false, 'host filesystem not readable');
      eq(d['networkOk'], false, 'network denied');
      ok(String(d['cwd']).includes('skill-sandbox-'), 'runs in the throwaway work dir');
      ok(!envKeys.includes('AGENTTRUST_RUNTIME_ENROLMENT'), 'runtime credentials not inherited');
    }
    const echo = await sb.run('echo', { skillId: 'echo', input: 'sandboxed hello', limits: LIMITS });
    ok(echo.ok, 'echo ran');
    if (echo.ok) eq((echo.output as { text: string }).text, 'sandboxed hello', 'real skill output');
  } finally {
    delete process.env['AGENTTRUST_SANDBOX_TEST_SECRET'];
  }
});

test('13. sandbox timeout kills the child; oversized output is cut off', async () => {
  const sb = sandbox();
  const slow = await sb.run('test_slow', { skillId: 'test_slow', input: null, limits: { ...LIMITS, timeoutMs: 700 } });
  eq(slow.ok, false, 'slow skill stopped');
  if (!slow.ok) eq(slow.reason, 'timeout', 'timeout reason');
  const big = await sb.run('test_big_output', { skillId: 'test_big_output', input: null, limits: { ...LIMITS, maxOutputBytes: 4096 } });
  eq(big.ok, false, 'big output stopped');
  if (!big.ok) eq(big.reason, 'output_limit', 'output limit reason');
});

test('14. sandbox concurrency cap is enforced', async () => {
  const sb = sandbox();
  const first = sb.run('echo', { skillId: 'echo', input: 'a', limits: LIMITS });
  const second = await sb.run('echo', { skillId: 'echo', input: 'b', limits: LIMITS });
  eq(second.ok, false, 'second concurrent run refused');
  if (!second.ok) eq(second.reason, 'concurrency_limit', 'concurrency reason');
  ok((await first).ok, 'first still completes');
});

test('15. a network-requiring skill is refused under the network-less sandbox', async () => {
  const sb = sandbox();
  const r = await sb.run('echo', { skillId: 'echo', input: 'x', limits: { ...LIMITS, network: true } });
  eq(r.ok, false, 'refused');
  if (!r.ok) eq(r.reason, 'sandbox_unavailable', 'never weakened for a network skill');
});

// ── runtime integration: registry + sandbox in the worker ───────────────

function freeTask(id: string, text: string): Task {
  return {
    id, contextId: 'ctx_' + id,
    status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
    history: [{ messageId: 'm_' + id, role: 'ROLE_USER', parts: [{ text }] }],
    artifacts: [],
  } as Task;
}

test('16. runtime executes a registered+authorized skill through the sandbox and records version+hash', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const r = registry();
    ok(r.register(manifest({ skillId: 'echo', name: 'Echo' })).ok, 'echo manifest');
    ok(r.setStatus('echo', '1.0.0', 'active').ok, 'active');
    ok(r.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
    tasks.create({ task: freeTask('t1', 'hello registry'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_x', tasks, skills: r, sandbox: sandbox() });
    const done = await worker.runOnce();
    eq(done[0].outcome, 'completed', 'completed: ' + JSON.stringify(done));
    eq(done[0].skillVersion, '1.0.0', 'version recorded');
    eq(done[0].skillIntegrityHash, manifestIntegrityHash(manifest({ skillId: 'echo', name: 'Echo' })), 'integrity hash recorded');
    const rec = tasks.get('t1')!;
    ok(rec.taskJson.includes('hello registry'), 'artifact from sandbox output');
    ok(rec.taskJson.includes('1.0.0'), 'task JSON names the version');
  } finally { tasks.close(); }
});

test('17. runtime refuses a revoked skill and an ungranted agent; task fails honestly', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const r = registry();
    ok(r.register(manifest({ skillId: 'echo', name: 'Echo' })).ok, 'echo manifest');
    ok(r.setStatus('echo', '1.0.0', 'active').ok, 'active');
    tasks.create({ task: freeTask('t2', 'no grant'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_x', tasks, skills: r, sandbox: sandbox() });
    const ungranted = await worker.runOnce();
    eq(ungranted[0].outcome, 'failed', 'ungranted refused');
    eq(ungranted[0].reason, 'unauthorized:not_granted', 'explicit reason');
    eq(tasks.get('t2')!.taskState, 'TASK_STATE_SUBMITTED', 'refused task is not executed or completed');
    ok(r.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
    ok(r.setStatus('echo', '1.0.0', 'revoked').ok, 'revoked');
    const revoked = await worker.runOnce();
    eq(revoked[0].outcome, 'failed', 'revoked refused');
    eq(tasks.get('t2')!.taskState, 'TASK_STATE_SUBMITTED', 'revoked task never executed');
  } finally { tasks.close(); }
});

test('18. sandbox failure never becomes task success', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const r = registry();
    ok(r.register(manifest({ skillId: 'test_slow', name: 'Slow', resourceLimits: { timeoutMs: 600, maxOutputBytes: 1024, maxConcurrency: 1, maxMemoryKb: 65536 } })).ok, 'slow manifest');
    ok(r.setStatus('test_slow', '1.0.0', 'active').ok, 'active');
    ok(r.grant({ agentId: AGENT_A, skillId: 'test_slow', version: '1.0.0', grantedBy: PUBLISHER }).ok, 'granted');
    tasks.create({ task: freeTask('t3', 'hang'), callerAgentId: '2002', providerAgentId: AGENT_A, skillId: 'test_slow', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_x', tasks, skills: r, sandbox: sandbox() });
    const done = await worker.runOnce();
    eq(done[0].outcome, 'failed', 'timeout is a failure');
    ok(String(done[0].reason).startsWith('sandbox_timeout'), 'sandbox reason recorded: ' + done[0].reason);
    eq(tasks.get('t3')!.taskState, 'TASK_STATE_FAILED', 'task failed, never completed');
  } finally { tasks.close(); }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`skills-registry-sandbox: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
