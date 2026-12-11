/**
 * Control-plane HTTP routes over the real pairing handler: policy,
 * workflows, skills, and runtime status.
 *
 * Every route group here requires a bearer session, so the harness
 * wires a SessionManager and sends the token on each call; a missing
 * token is 401 on every group. Backends are in-memory (SQLite only
 * for the runtime registry, which has no in-memory backend).
 * Includes the read-must-not-advance regression: two reads of a
 * workflow instance are byte-identical with steps still pending,
 * while an explicit tick still dispatches.
 * No chain, no wallet signing, no secrets.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PolicyEngine, InMemoryPolicyBackend, POLICY_SCHEMA } from '../src/pairing/policyEngine.js';
import { SkillRegistry, InMemorySkillRegistryBackend, type SkillManifest } from '../src/pairing/skillRegistry.js';
import { WorkflowEngine, InMemoryWorkflowBackend, type WorkflowDefinition } from '../src/pairing/workflowEngine.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { RuntimeRegistry } from '../src/pairing/runtimeRegistry.js';
import { SqliteRuntimeBackend } from '../src/pairing/runtimeSqlite.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const NETWORK = 'ccd:testnet';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const AGENT_A = '1004';
const AGENT_B = '9002';

// Allow-everything policy double for step dispatch: the fail-closed
// boundary itself is covered elsewhere; here the route must reach it.
let allowSeq = 0;
class AllowPolicy {
  isAvailable() { return true; }
  decide(req: Record<string, unknown>): Record<string, unknown> {
    allowSeq += 1;
    return {
      decisionId: `dec_allow_${allowSeq}`, result: 'ALLOW', policyId: null,
      policyVersion: null, agentId: req.agentId as string, runtimeId: (req.runtimeId as string) ?? null,
      action: req.action as string, resource: req.resource as string, network: req.network as string,
      amountMicroCcd: (req.amountMicroCcd as string) ?? null, recipient: (req.recipient as string) ?? null,
      reasonCode: 'allowed', approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
  }
}

function policyDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: POLICY_SCHEMA,
    policyId: 'pol.echo.a',
    version: '1.0.0',
    owner: OWNER,
    agentId: AGENT_A,
    action: 'skill.invoke',
    resource: 'echo',
    requiredCapabilities: [],
    requiredPermissions: [],
    network: NETWORK,
    spending: null,
    approval: 'never',
    validFrom: null,
    validUntil: null,
    status: 'active',
    effect: 'allow',
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    audit: { createdBy: OWNER, reason: 'test' },
    ...over,
  };
}

function skillManifest(over: Partial<SkillManifest> = {}): SkillManifest {
  return {
    skillId: 'echo', name: 'Echo', description: 'Echo the input', version: '1.0.0',
    compatibility: '>=1.0.0 <2.0.0', inputSchema: { kind: 'text' }, outputSchema: { kind: 'text-json' },
    requiredCapabilities: [], requiredPermissions: [],
    executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false },
    resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 },
    risk: 'low', publisher: OWNER, status: 'active', ...over,
  };
}

function seededSkills(): SkillRegistry {
  const r = new SkillRegistry(new InMemorySkillRegistryBackend());
  ok(r.register(skillManifest()).ok, 'echo registered');
  ok(r.register(skillManifest({ skillId: 'reverse_text', name: 'Reverse' })).ok, 'reverse registered');
  ok(r.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'echo granted to A');
  return r;
}

function workflowDef(over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK,
    steps: [
      { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'hello' }, dependsOn: [] },
      { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'template', template: 'got {{a}}' }, dependsOn: ['a'] },
    ],
    ...over,
  };
}

interface Ctl {
  port: number;
  token: string;
  policy: PolicyEngine;
  close: () => Promise<void>;
}

async function buildControlPlane(): Promise<Ctl> {
  const dir = mkdtempSync(join(tmpdir(), 'control-plane-'));
  const sessions = new SessionManager();
  const token = sessions.createSession({ walletAddress: OWNER, agentId: AGENT_A, network: CAIP2, pairingId: 'p-ctl' }).token;
  const policy = new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => 1_700_000_000_000 });
  const skills = seededSkills();
  const tasks = new A2ATaskStore({ path: ':memory:' });
  const workflows = new WorkflowEngine({
    policy: new AllowPolicy() as never,
    backend: new InMemoryWorkflowBackend(),
    tasks, skills,
    agentOwner: (id: string) => (id === AGENT_A || id === AGENT_B ? OWNER : null),
  });
  const registry = new RuntimeRegistry(new SqliteRuntimeBackend(join(dir, 'runtime.db')), { now: () => Date.now(), leaseSeconds: 30 });
  const perms = new PermissionManager({});
  const handler = createPairingHandler({
    store: new PairingStore({}),
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: perms,
    policy,
    workflows,
    workflowsAgentOwner: (id: string) => (id === AGENT_A || id === AGENT_B ? OWNER : null),
    skillsRegistry: skills,
    runtimeRegistry: registry,
    resolveAgentOwner: async (agentId: string) =>
      agentId === AGENT_A
        ? ({ ok: true as const, ownerAccount: OWNER, agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null })
        : ({ ok: false as const, reason: 'agent_not_found' }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port, token, policy,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close();
      perms.close();
      tasks.close();
      policy.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Json = Record<string, any>;

async function callJson(c: Ctl, method: string, path: string, body: unknown, token: string | null): Promise<{ status: number; body: Json }> {
  const res = await fetch(`http://127.0.0.1:${c.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

const getJson = (c: Ctl, path: string, token: string | null = c.token) => callJson(c, 'GET', path, undefined, token);
const postJson = (c: Ctl, path: string, body: unknown, token: string | null = c.token) => callJson(c, 'POST', path, body, token);

// ── policy ──────────────────────────────────────────────────────────────

test('01. define accepts a valid policy and effective lists it', async () => {
  const c = await buildControlPlane();
  try {
    const d = await postJson(c, '/api/policy/define', policyDoc());
    eq(d.status, 200, 'define 200');
    eq(d.body.ok, true, 'ok');
    eq(d.body.policyId, 'pol.echo.a', 'policy id');
    eq(d.body.version, '1.0.0', 'version');
    ok(typeof d.body.integrityHash === 'string' && d.body.integrityHash.length > 0, 'integrity hash');
    const eff = await getJson(c, '/api/policy/effective?agentId=1004');
    eq(eff.status, 200, 'effective 200');
    eq(eff.body.agentId, '1004', 'agent');
    eq(eff.body.permission, null, 'no permission set');
    const listed = (eff.body.policies as Array<Record<string, unknown>>).find((p) => p.policyId === 'pol.echo.a');
    ok(listed !== undefined, 'defined policy listed');
    eq(listed!.status, 'active', 'active');
  } finally { await c.close(); }
});

test('02. effective answers 404 for an agent outside the session scope', async () => {
  const c = await buildControlPlane();
  try {
    const eff = await getJson(c, '/api/policy/effective?agentId=7007');
    eq(eff.status, 404, 'unknown agent 404');
    eq(eff.body.error, 'agent_not_found', 'names the error');
  } finally { await c.close(); }
});

test('03. decisions records a decision and lists it with a limit', async () => {
  const c = await buildControlPlane();
  try {
    const d = await postJson(c, '/api/policy/define', policyDoc());
    eq(d.status, 200, 'define 200');
    const decided = c.policy.decide({ agentId: AGENT_A, owner: OWNER, action: 'skill.invoke', resource: 'echo', network: NETWORK } as never);
    eq(decided.result, 'ALLOW', 'seeded policy allows');
    const list = await getJson(c, '/api/policy/decisions');
    eq(list.status, 200, 'decisions 200');
    eq(Array.isArray(list.body.items), true, 'items array');
    eq(list.body.items.length, 1, 'one decision recorded');
    eq(list.body.items[0].agentId, AGENT_A, 'decision agent');
    const filtered = await getJson(c, '/api/policy/decisions?agentId=9002');
    eq(filtered.body.items.length, 0, 'agent filter applies');
    const limited = await getJson(c, '/api/policy/decisions?limit=1');
    eq(limited.body.items.length, 1, 'limit applies');
  } finally { await c.close(); }
});

test('04. approvals lists an empty set for the session agent', async () => {
  const c = await buildControlPlane();
  try {
    const a = await getJson(c, '/api/policy/approvals');
    eq(a.status, 200, 'approvals 200');
    eq(Array.isArray(a.body.items), true, 'items array');
    eq(a.body.items.length, 0, 'no approvals');
  } finally { await c.close(); }
});

test('05. revoke supersedes a defined policy with a bumped version', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/policy/define', policyDoc())).status, 200, 'define 200');
    const r = await postJson(c, '/api/policy/revoke', { policyId: 'pol.echo.a', version: '1.0.0', reason: 'superseded' });
    eq(r.status, 200, 'revoke 200');
    eq(r.body.status, 'revoked', 'revoked');
    eq(r.body.version, '1.0.1', 'version bumped');
    const eff = await getJson(c, '/api/policy/effective?agentId=1004');
    const revoked = (eff.body.policies as Array<Record<string, unknown>>).find((p) => p.version === '1.0.1');
    ok(revoked !== undefined, 'revoked version listed');
    eq(revoked!.status, 'revoked', 'revoked status listed');
    const missing = await postJson(c, '/api/policy/revoke', { policyId: 'pol.nope', version: '1.0.0' });
    eq(missing.status, 404, 'unknown policy 404');
    eq(missing.body.error, 'policy_not_found', 'names the error');
  } finally { await c.close(); }
});

test('06. policy routes answer 401 without a bearer session', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/policy/define', policyDoc(), null)).status, 401, 'define 401');
    eq((await getJson(c, '/api/policy/effective', null)).status, 401, 'effective 401');
    eq((await getJson(c, '/api/policy/decisions', null)).status, 401, 'decisions 401');
    eq((await getJson(c, '/api/policy/approvals', null)).status, 401, 'approvals 401');
    eq((await postJson(c, '/api/policy/revoke', { policyId: 'pol.echo.a', version: '1.0.0' }, null)).status, 401, 'revoke 401');
  } finally { await c.close(); }
});

// ── workflows ───────────────────────────────────────────────────────────

test('07. validate accepts a valid definition and rejects a bad version', async () => {
  const c = await buildControlPlane();
  try {
    const v = await postJson(c, '/api/workflows/validate', workflowDef());
    eq(v.status, 200, 'validate 200');
    eq(v.body.workflowId, 'demo_flow', 'workflow id');
    eq(v.body.stepCount, 2, 'two steps');
    ok(typeof v.body.integrityHash === 'string', 'integrity hash');
    const bad = await postJson(c, '/api/workflows/validate', workflowDef({ version: '1.0' }));
    eq(bad.status, 400, 'bad version 400');
    eq(bad.body.error, 'invalid_definition', 'names the error');
  } finally { await c.close(); }
});

test('08. define stores a definition; start creates an instance and dedupes on the idempotency key', async () => {
  const c = await buildControlPlane();
  try {
    const d = await postJson(c, '/api/workflows/define', workflowDef());
    eq(d.status, 200, 'define 200');
    eq(d.body.workflowId, 'demo_flow', 'workflow id');
    ok(typeof d.body.integrityHash === 'string', 'integrity hash');
    const s1 = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    eq(s1.status, 201, 'first start 201');
    eq(s1.body.ok, true, 'ok');
    ok(typeof s1.body.instanceId === 'string', 'instance id');
    eq(s1.body.status, 'running', 'running');
    eq(s1.body.deduplicated, false, 'not deduplicated');
    const s2 = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    eq(s2.status, 200, 'repeat start 200');
    eq(s2.body.deduplicated, true, 'deduplicated');
    eq(s2.body.instanceId, s1.body.instanceId, 'same instance');
    const bad = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '9.9.9', idempotencyKey: 'key-2' });
    eq(bad.status, 400, 'unknown version 400');
  } finally { await c.close(); }
});

test('09. list returns started instances', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/workflows/define', workflowDef())).status, 200, 'define 200');
    const s = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    const list = await getJson(c, '/api/workflows');
    eq(list.status, 200, 'list 200');
    const found = (list.body.items as Array<Record<string, unknown>>).find((i) => i.instanceId === s.body.instanceId);
    ok(found !== undefined, 'started instance listed');
    eq(found!.status, 'running', 'running');
  } finally { await c.close(); }
});

test('10. reading an instance never advances it; tick still does', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/workflows/define', workflowDef())).status, 200, 'define 200');
    const s = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    const id = s.body.instanceId as string;
    const first = await getJson(c, `/api/workflows/${id}`);
    eq(first.status, 200, 'first read 200');
    const second = await getJson(c, `/api/workflows/${id}`);
    eq(second.status, 200, 'second read 200');
    eq(JSON.stringify(first.body), JSON.stringify(second.body), 'two reads are byte-identical');
    const steps = first.body.steps as Array<Record<string, unknown>>;
    eq(steps.length, 2, 'two steps');
    eq(steps[0]!.state, 'pending', 'first step still pending after reads');
    eq(steps[1]!.state, 'pending', 'second step still pending after reads');
    eq(first.body.instance.status, 'running', 'instance still running');
    const tick = await postJson(c, `/api/workflows/${id}/tick`, {});
    eq(tick.status, 200, 'tick 200');
    eq(tick.body.status, 'running', 'still running after tick');
    const after = await getJson(c, `/api/workflows/${id}`);
    const stepsAfter = after.body.steps as Array<Record<string, unknown>>;
    eq(stepsAfter[0]!.state, 'working', 'tick dispatched the first step');
    ok(typeof stepsAfter[0]!.taskId === 'string' && (stepsAfter[0]!.taskId as string).length > 0, 'dispatched step has a task');
    eq(stepsAfter[1]!.state, 'pending', 'dependent step still pending');
  } finally { await c.close(); }
});

test('11. cancel cancels a running instance', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/workflows/define', workflowDef())).status, 200, 'define 200');
    const s = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    const id = s.body.instanceId as string;
    const x = await postJson(c, `/api/workflows/${id}/cancel`, {});
    eq(x.status, 200, 'cancel 200');
    eq(x.body.status, 'cancelled', 'cancelled');
    const g = await getJson(c, `/api/workflows/${id}`);
    eq(g.body.instance.status, 'cancelled', 'read shows cancelled');
  } finally { await c.close(); }
});

test('12. reconcile refuses a step that is not reconciling', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/workflows/define', workflowDef())).status, 200, 'define 200');
    const s = await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'key-1' });
    const id = s.body.instanceId as string;
    const r = await postJson(c, `/api/workflows/${id}/reconcile`, { stepId: 'a' });
    eq(r.status, 400, 'pending step cannot reconcile');
    eq(r.body.error, 'not_reconciling', 'names the error');
    const missing = await postJson(c, `/api/workflows/${id}/reconcile`, { stepId: 'zzz' });
    eq(missing.status, 400, 'unknown step 400');
    eq(missing.body.error, 'step_not_found', 'names the error');
  } finally { await c.close(); }
});

test('13. unknown instances answer 404', async () => {
  const c = await buildControlPlane();
  try {
    const g = await getJson(c, '/api/workflows/nope');
    eq(g.status, 404, 'unknown get 404');
    eq(g.body.error, 'workflow_not_found', 'names the error');
    const t = await postJson(c, '/api/workflows/nope/tick', {});
    eq(t.status, 404, 'unknown tick 404');
  } finally { await c.close(); }
});

test('14. workflow routes answer 401 without a bearer session', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/workflows/validate', workflowDef(), null)).status, 401, 'validate 401');
    eq((await postJson(c, '/api/workflows/define', workflowDef(), null)).status, 401, 'define 401');
    eq((await postJson(c, '/api/workflows/start', { workflowId: 'demo_flow', version: '1.0.0', idempotencyKey: 'k' }, null)).status, 401, 'start 401');
    eq((await getJson(c, '/api/workflows', null)).status, 401, 'list 401');
    eq((await getJson(c, '/api/workflows/x', null)).status, 401, 'get 401');
    eq((await postJson(c, '/api/workflows/x/tick', {}, null)).status, 401, 'tick 401');
    eq((await postJson(c, '/api/workflows/x/cancel', {}, null)).status, 401, 'cancel 401');
    eq((await postJson(c, '/api/workflows/x/reconcile', { stepId: 'a' }, null)).status, 401, 'reconcile 401');
  } finally { await c.close(); }
});

// ── skills ──────────────────────────────────────────────────────────────

test('15. register stores a manifest stamped with the session publisher', async () => {
  const c = await buildControlPlane();
  try {
    const r = await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) });
    eq(r.status, 200, 'register 200');
    eq(r.body.skillId, 'shout', 'skill id');
    eq(r.body.version, '1.0.0', 'version');
    eq(r.body.status, 'validated', 'lands validated');
    ok(typeof r.body.integrityHash === 'string', 'integrity hash');
    const dup = await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) });
    eq(dup.status, 200, 'identical re-register is idempotent');
    const conflict = await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Louder' }) });
    eq(conflict.status, 409, 'different manifest at the same id and version conflicts');
    eq(conflict.body.error, 'conflict', 'names the error');
  } finally { await c.close(); }
});

test('16. list shows active skills only; a status filter shows validated ones', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) })).status, 200, 'register 200');
    const active = await getJson(c, '/api/skills');
    eq(active.status, 200, 'list 200');
    const activeIds = (active.body.skills as Array<Record<string, unknown>>).map((s) => s.skillId);
    ok(activeIds.includes('echo'), 'seeded active skill listed');
    ok(!activeIds.includes('shout'), 'validated skill not in the active listing');
    const validated = await getJson(c, '/api/skills?status=validated');
    const validatedIds = (validated.body.skills as Array<Record<string, unknown>>).map((s) => s.skillId);
    ok(validatedIds.includes('shout'), 'status filter finds it');
    eq((await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' })).status, 200, 'activate 200');
    const after = await getJson(c, '/api/skills');
    ok(((after.body.skills as Array<Record<string, unknown>>).map((s) => s.skillId)).includes('shout'), 'active skill listed after activation');
  } finally { await c.close(); }
});

test('17. activate moves a validated skill to active; unknown skills answer 404', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) })).status, 200, 'register 200');
    const a = await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' });
    eq(a.status, 200, 'activate 200');
    eq(a.body.status, 'active', 'active');
    const missing = await postJson(c, '/api/skills/activate', { skillId: 'nope', version: '1.0.0' });
    eq(missing.status, 404, 'unknown skill 404');
    eq(missing.body.error, 'skill_not_found', 'names the error');
  } finally { await c.close(); }
});

test('18. disable moves an active skill to disabled', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) })).status, 200, 'register 200');
    eq((await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' })).status, 200, 'activate 200');
    const d = await postJson(c, '/api/skills/disable', { skillId: 'shout', version: '1.0.0' });
    eq(d.status, 200, 'disable 200');
    eq(d.body.status, 'disabled', 'disabled');
    const list = await getJson(c, '/api/skills');
    ok(!((list.body.skills as Array<Record<string, unknown>>).map((s) => s.skillId)).includes('shout'), 'disabled skill leaves the active listing');
  } finally { await c.close(); }
});

test('19. revoke is terminal', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) })).status, 200, 'register 200');
    eq((await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' })).status, 200, 'activate 200');
    const r = await postJson(c, '/api/skills/revoke', { skillId: 'shout', version: '1.0.0' });
    eq(r.status, 200, 'revoke 200');
    eq(r.body.status, 'revoked', 'revoked');
    const again = await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' });
    eq(again.status, 400, 'revoked skill cannot reactivate');
    eq(again.body.error, 'revoked_is_terminal', 'names the error');
  } finally { await c.close(); }
});

test('20. grant and grant-revoke manage the session agent grant', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout', name: 'Shout' }) })).status, 200, 'register 200');
    eq((await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' })).status, 200, 'activate 200');
    const g = await postJson(c, '/api/skills/grant', { skillId: 'shout', version: '1.0.0' });
    eq(g.status, 200, 'grant 200');
    eq(g.body.agentId, AGENT_A, 'grant for the session agent');
    const r = await postJson(c, '/api/skills/grant/revoke', { skillId: 'shout', version: '1.0.0' });
    eq(r.status, 200, 'grant revoke 200');
    eq(r.body.status, 'revoked', 'revoked');
    const missing = await postJson(c, '/api/skills/grant/revoke', { skillId: 'reverse_text', version: '1.0.0' });
    eq(missing.status, 404, 'no grant 404');
    eq(missing.body.error, 'grant_not_found', 'names the error');
    const unknown = await postJson(c, '/api/skills/grant', { skillId: 'nope', version: '1.0.0' });
    eq(unknown.status, 404, 'unknown skill 404');
    eq(unknown.body.error, 'skill_not_found', 'names the error');
  } finally { await c.close(); }
});

test('21. skills routes answer 401 without a bearer session', async () => {
  const c = await buildControlPlane();
  try {
    eq((await postJson(c, '/api/skills/register', { manifest: skillManifest({ skillId: 'shout' }) }, null)).status, 401, 'register 401');
    eq((await getJson(c, '/api/skills', null)).status, 401, 'list 401');
    eq((await postJson(c, '/api/skills/activate', { skillId: 'shout', version: '1.0.0' }, null)).status, 401, 'activate 401');
    eq((await postJson(c, '/api/skills/grant', { skillId: 'shout', version: '1.0.0' }, null)).status, 401, 'grant 401');
  } finally { await c.close(); }
});

// ── runtime status ──────────────────────────────────────────────────────

test('22. status reports the session agent with no registered runtimes', async () => {
  const c = await buildControlPlane();
  try {
    const s = await getJson(c, '/api/runtime/status');
    eq(s.status, 200, 'status 200');
    eq(s.body.ok, true, 'ok');
    eq(s.body.agentId, AGENT_A, 'session agent');
    eq(s.body.status, 'UNKNOWN', 'no runtimes registered');
    eq(Array.isArray(s.body.instances), true, 'instances array');
    eq(s.body.instances.length, 0, 'no instances');
    eq(s.body.lastHeartbeatAt, null, 'no heartbeat');
  } finally { await c.close(); }
});

test('23. status answers 403 for another agent and 401 without a session', async () => {
  const c = await buildControlPlane();
  try {
    const other = await getJson(c, '/api/runtime/status?agentId=9002');
    eq(other.status, 403, 'other agent 403');
    eq(other.body.error, 'agent_mismatch', 'names the error');
    const anon = await getJson(c, '/api/runtime/status', null);
    eq(anon.status, 401, 'no token 401');
  } finally { await c.close(); }
});

// ── runner ──────────────────────────────────────────────────────────────

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`control-plane-http-routes: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
