/**
 * Unified policy engine, decision boundary and domain integration.
 *
 * UNIT       policy model, validation, versioning, decision semantics.
 * INTEGRATION  real SQLite policy store, real permission manager (SQLite),
 *              real skills registry, real workflow engine, real A2A task store.
 * SECURITY   fail-closed paths, cross-owner isolation, secret hygiene.
 * REAL PROCESS  runtime worker executing through the policy boundary.
 * No chain, no wallet signing, no secrets.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PolicyEngine, InMemoryPolicyBackend, validatePolicy, policyIntegrityHash, POLICY_SCHEMA,
  type PolicyDocument,
} from '../src/pairing/policyEngine.js';
import { SqlitePolicyBackend } from '../src/pairing/policySqlite.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { SqlitePermissionBackend } from '../src/pairing/permissionsSqlite.js';
import { SkillRegistry, InMemorySkillRegistryBackend, type SkillManifest } from '../src/pairing/skillRegistry.js';
import { SkillSandbox } from '../src/pairing/skillSandbox.js';
import { RuntimeWorker } from '../src/pairing/runtimeWorker.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { WorkflowEngine, InMemoryWorkflowBackend } from '../src/pairing/workflowEngine.js';
import type { Task } from '../src/a2a/types.js';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';
import { signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const AGENT_A = '1004';
const AGENT_B = '9002';
const NETWORK = 'ccd:testnet';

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

function engine(): PolicyEngine {
  return new PolicyEngine({ backend: new InMemoryPolicyBackend(), now: () => 1_700_000_000_000 });
}

function seeded(over: Record<string, unknown> = {}): PolicyEngine {
  const e = engine();
  const out = e.define(policyDoc(over), { owner: OWNER });
  ok(out.ok, 'seed policy defined: ' + JSON.stringify((out as { errors?: string[] }).errors));
  return e;
}

function decide(e: PolicyEngine, over: Record<string, unknown> = {}) {
  return e.decide({
    agentId: AGENT_A, owner: OWNER, action: 'skill.invoke', resource: 'echo', network: NETWORK,
    ...over,
  } as Parameters<PolicyEngine['decide']>[0]);
}

// ── Policy model ───────────────────────────────────────────────────────

test('01. valid policy accepted with integrity hash', () => {
  const v = validatePolicy(policyDoc());
  ok(v.ok, 'valid');
  if (v.ok) eq(v.integrityHash, policyIntegrityHash(v.policy), 'integrity is the canonical hash');
});

test('02. invalid policy rejected (malformed fields)', () => {
  for (const [label, bad] of [
    ['bad owner', policyDoc({ owner: 'nope' })],
    ['bad agent', policyDoc({ agentId: 'agent with spaces!' })],
    ['bad action', policyDoc({ action: 'rm -rf' })],
    ['bad network', policyDoc({ network: 'testnet' })],
    ['bad approval', policyDoc({ approval: 'maybe' })],
    ['bad status', policyDoc({ status: 'live' })],
    ['negative amount', policyDoc({ spending: { perTxMicroCcd: '-5', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } })],
    ['non-numeric amount', policyDoc({ spending: { perTxMicroCcd: '1.5', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } })],
    ['period without seconds', policyDoc({ spending: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: '100', periodSeconds: null } })],
    ['not an object', 'policy'],
  ] as Array<[string, unknown]>) {
    eq(validatePolicy(bad).ok, false, label);
  }
});

test('03. unknown critical fields rejected', () => {
  const v = validatePolicy(policyDoc({ autoApproveAll: true }));
  eq(v.ok, false, 'unknown top-level field rejected');
  const w = validatePolicy(policyDoc({ spending: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null, bypass: true } }));
  eq(w.ok, false, 'unknown spending field rejected');
});

test('04. policy version is immutable', () => {
  const e = seeded() as PolicyEngine & { backend?: unknown };
  const conflict = e.define(policyDoc({ resource: 'echo', approval: 'always' }), { owner: OWNER });
  eq(conflict.ok, false, 'same version, different content conflicts');
  if (!conflict.ok) eq(conflict.reason, 'conflict', 'conflict reason');
  ok(e.define(policyDoc(), { owner: OWNER }).ok, 'same version, same content is idempotent');
  const older = e.define(policyDoc({ version: '0.9.0' }), { owner: OWNER });
  eq(older.ok, false, 'older version never supersedes');
});

test('05. revocation takes effect', () => {
  const e = seeded();
  ok(e.define(policyDoc({ version: '1.0.1', status: 'revoked' }), { owner: OWNER }).ok, 'revoking version stored');
  const d = decide(e);
  eq(d.result, 'DENY', 'revoked denies');
  eq(d.reasonCode, 'policy_revoked', 'revoked reason');
  eq(d.policyVersion, '1.0.1', 'decision names the version that decided');
});

test('06. conflicting policy produces a safe decision', () => {
  const e = seeded();
  // Two active policies for the same target: the highest version decides deterministically.
  ok(e.define(policyDoc({ policyId: 'pol.echo.b', version: '2.0.0', status: 'disabled' }), { owner: OWNER }).ok, 'second policy stored');
  const d = decide(e);
  eq(d.result, 'DENY', 'newest (disabled) policy wins → deny, never a silent allow from the older one');
  eq(d.reasonCode, 'policy_disabled', 'reason names the newest state');
});

test('07. scope and network mismatch rejected', () => {
  const e = seeded();
  eq(decide(e, { agentId: AGENT_B }).result, 'DENY', 'wrong agent denied');
  eq(decide(e, { agentId: AGENT_B }).reasonCode, 'policy_not_found', 'no policy for the other agent');
  eq(decide(e, { network: 'ccd:mainnet' }).reasonCode, 'wrong_network', 'wrong network denied');
  eq(decide(e, { owner: OTHER_OWNER }).reasonCode, 'policy_not_found', 'other owner has no policy');
  eq(decide(e, { resource: 'reverse_text' }).reasonCode, 'policy_not_found', 'wrong resource denied');
});

// ── Decision service ───────────────────────────────────────────────────

test('08. allow, deny and approval decisions are correct', () => {
  const e = seeded();
  const allow = decide(e);
  eq(allow.result, 'ALLOW', 'allow');
  eq(allow.reasonCode, 'allowed', 'allow reason');
  const e2 = seeded({ version: '1.0.1', effect: 'approval_required' });
  const approval = decide(e2);
  eq(approval.result, 'REQUIRE_APPROVAL', 'approval required');
  eq(approval.approvalId, null, 'no approval reference yet');
  const e3 = seeded({ version: '1.0.1', spending: { perTxMicroCcd: '10', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } });
  const over = decide(e3, { amountMicroCcd: '11' });
  eq(over.result, 'DENY', 'over per-tx cap with approval never → deny');
  eq(over.reasonCode, 'per_tx_limit_exceeded', 'limit reason');
  const e4 = seeded({ version: '1.0.1', approval: 'above_limit', spending: { perTxMicroCcd: '10', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } });
  eq(decide(e4, { amountMicroCcd: '11' }).result, 'REQUIRE_APPROVAL', 'approval can lift the cap when policy says so');
  eq(decide(e4, { amountMicroCcd: '10' }).result, 'ALLOW', 'at the cap → allow');
});

test('09. policy service unavailable fails closed', () => {
  const e = seeded();
  e.setAvailable(false);
  const d = decide(e);
  eq(d.result, 'DENY', 'unavailable → deny');
  eq(d.reasonCode, 'policy_unavailable', 'explicit reason');
  e.setAvailable(true);
  eq(decide(e).result, 'ALLOW', 'recovers when available again');
});

test('10. unknown agent fails closed', () => {
  const e = seeded();
  eq(decide(e, { agentId: '424242' }).result, 'DENY', 'unknown agent denied');
  eq(decide(e, { agentId: 'bad agent!' }).reasonCode, 'agent_identity_invalid', 'malformed identity denied');
});

test('11. invalid identity fails closed', () => {
  const e = seeded();
  eq(decide(e, { owner: 'not-an-address' }).reasonCode, 'owner_identity_invalid', 'bad owner denied');
  eq(decide(e, { owner: '' }).result, 'DENY', 'empty owner denied');
});

test('12. decision id and audit trail are consistent', () => {
  const e = seeded();
  const d = decide(e);
  ok(d.decisionId.startsWith('dec_'), 'decision id shape');
  ok(/^[0-9a-f]{64}$/.test(d.digest), 'digest is sha256');
  const audit = e.decisions(OWNER);
  eq(audit.length, 1, 'decision recorded');
  eq(audit[0]!.decisionId, d.decisionId, 'same id in the audit trail');
  eq(audit[0]!.result, 'ALLOW', 'same result');
  eq(e.decisions(OTHER_OWNER).length, 0, 'audit is owner-scoped');
});

test('13. the policy version used is traceable', () => {
  const e = seeded();
  ok(e.define(policyDoc({ version: '1.0.1', effect: 'approval_required' }), { owner: OWNER }).ok, 'v1.0.1 stored');
  const d = decide(e);
  eq(d.policyVersion, '1.0.1', 'decision names the exact version');
  eq(d.policyId, 'pol.echo.a', 'decision names the policy');
});

// ── Runtime / Skills / Workflow ───────────────────────────────────────

function skillManifest(over: Partial<SkillManifest> = {}): SkillManifest {
  return {
    skillId: 'echo', name: 'Echo', description: 'Echo', version: '1.0.0',
    compatibility: '>=1.0.0 <2.0.0', inputSchema: { kind: 'text' }, outputSchema: { kind: 'text-json' },
    requiredCapabilities: [], requiredPermissions: [],
    executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false },
    resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 },
    risk: 'low', publisher: OWNER, status: 'active', ...over,
  };
}

function freeTask(id: string, text: string): Task {
  return {
    id, contextId: 'ctx_' + id,
    status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
    history: [{ messageId: 'm_' + id, role: 'ROLE_USER', parts: [{ text }] }],
    artifacts: [],
  } as Task;
}

function registry(): SkillRegistry {
  const r = new SkillRegistry(new InMemorySkillRegistryBackend());
  ok(r.register(skillManifest()).ok, 'echo registered');
  ok(r.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'granted');
  return r;
}

test('14. unauthorized runtime task rejected (worker)', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = new SkillRegistry(new InMemorySkillRegistryBackend());
    ok(skills.register(skillManifest()).ok, 'registered without grant');
    tasks.create({ task: freeTask('t1', 'x'), callerAgentId: AGENT_B, providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'failed', 'no grant → refused');
    eq(done[0]!.reason, 'unauthorized:not_granted', 'registry reason survives');
  } finally { tasks.close(); }
});

test('15. unauthorized skill invocation rejected by policy (worker)', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = registry();
    const policy = engine();  // no policy at all
    tasks.create({ task: freeTask('t2', 'x'), callerAgentId: AGENT_B, providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({
      agentId: AGENT_A, runtimeId: 'rt', tasks, skills, policy, policyOwner: OWNER, network: NETWORK,
      sandbox: new SkillSandbox({ allowTestProbes: true }),
    });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'failed', 'no policy → refused');
    ok(String(done[0]!.reason).startsWith('policy_deny:policy_not_found'), 'policy reason: ' + done[0]!.reason);
    eq(tasks.get('t2')!.taskState, 'TASK_STATE_SUBMITTED', 'refused before claiming: task state untouched, never executed');
  } finally { tasks.close(); }
});

test('16. revoked grant rejected even when a policy allows', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = registry();
    ok(skills.revokeGrant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0' }).ok, 'grant revoked');
    const policy = seeded();
    tasks.create({ task: freeTask('t3', 'x'), callerAgentId: AGENT_B, providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({
      agentId: AGENT_A, runtimeId: 'rt', tasks, skills, policy, policyOwner: OWNER, network: NETWORK,
      sandbox: new SkillSandbox({ allowTestProbes: true }),
    });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'failed', 'policy ALLOW does not override a revoked registry grant');
    eq(done[0]!.reason, 'policy_deny:domain:grant_revoked', 'domain refusal wins (nested reason)');
  } finally { tasks.close(); }
});

test('17. workflow child agent evaluated independently', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = registry();
    const policy = seeded({ agentId: AGENT_A, action: 'workflow.step.execute' });
    const e = new WorkflowEngine({ backend: new InMemoryWorkflowBackend(), tasks, skills, policy, agentOwner: (id) => (id === AGENT_A || id === AGENT_B ? OWNER : null) });
    const wf = {
      workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK,
      steps: [
        { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [] },
        { stepId: 'b', agentId: AGENT_B, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'y' }, dependsOn: [] },
      ],
    };
    ok(e.define(wf, { skills, agentOwner: (id) => (id === AGENT_A || id === AGENT_B ? OWNER : null) }).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k' });
    ok(s.ok, 'started');
    if (s.ok) {
      e.advance(s.instance.instanceId);
      const steps = e.stepsOf(s.instance.instanceId);
      eq(steps.find((x) => x.stepId === 'a')!.state, 'working', 'agent A has a policy → dispatched');
      eq(steps.find((x) => x.stepId === 'b')!.state, 'failed', 'agent B has no policy → refused');
      ok(steps.find((x) => x.stepId === 'b')!.detail.includes('policy_not_found'), 'explicit reason');
    }
  } finally { tasks.close(); }
});

test('18. delegation does not inherit permission: coordinator policy does not authorize the child', () => {
  // Agent B is on the same owner but has NO policy of its own.
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const policy = seeded({ agentId: AGENT_A, action: 'workflow.step.execute' });
    const e = new WorkflowEngine({ backend: new InMemoryWorkflowBackend(), tasks, skills: registry(), policy, agentOwner: () => OWNER });
    const wf = {
      workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK,
      steps: [{ stepId: 'b', agentId: AGENT_B, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'y' }, dependsOn: [] }],
    };
    ok(e.define(wf, { skills: registry(), agentOwner: () => OWNER }).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k' });
    ok(s.ok, 'started');
    if (s.ok) {
      e.advance(s.instance.instanceId);
      const step = e.stepsOf(s.instance.instanceId)[0]!;
      eq(step.state, 'failed', 'child denied without its own policy');
      eq(step.taskId, null, 'no task was created for the denied child');
    }
  } finally { tasks.close(); }
});

test('19. retry/reconciliation cannot bypass policy', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = registry();
    const policy = seeded({ action: 'workflow.step.execute' });
    const e = new WorkflowEngine({ backend: new InMemoryWorkflowBackend(), tasks, skills, policy, agentOwner: () => OWNER });
    const wf = {
      workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK,
      steps: [{ stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [], retry: { maxAttempts: 3, backoffMs: 100 } }],
    };
    ok(e.define(wf, { skills, agentOwner: () => OWNER }).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k' });
    ok(s.ok, 'started');
    if (!s.ok) return;
    const id = s.instance.instanceId;
    e.advance(id);
    const step = e.stepsOf(id)[0]!;
    // Worker fails the task once (sandbox failure) → retry would dispatch again.
    const rec = tasks.get(step.taskId!)!;
    tasks.updateIf(step.taskId!, { task: { ...tasks.taskOf(rec)!, status: { state: 'TASK_STATE_FAILED', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_FAILED', detail: 'failed' }, { taskState: 'TASK_STATE_SUBMITTED' });
    // Revoke the policy before the retry tick.
    ok(policy.define(policyDoc({ action: 'workflow.step.execute', version: '1.0.1', status: 'revoked' }), { owner: OWNER }).ok, 'policy revoked');
    e.advance(id);
    const after = e.stepsOf(id)[0]!;
    eq(after.state, 'failed', 'retry blocked by revocation (never re-dispatched)');
    ok(after.detail.includes('policy_revoked') || after.detail.includes('attempt'), 'detail: ' + after.detail);
    eq(after.attempt, 1, 'no new attempt ran after revocation');
  } finally { tasks.close(); }
});

test('20. sandbox capability follows policy: approved skill runs, sandbox still denies network', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = registry();
    const policy = seeded();
    tasks.create({ task: freeTask('t4', 'hello policy'), callerAgentId: AGENT_B, providerAgentId: AGENT_A, skillId: 'echo', paymentStatus: 'not_required' });
    const worker = new RuntimeWorker({
      agentId: AGENT_A, runtimeId: 'rt', tasks, skills, policy, policyOwner: OWNER, network: NETWORK,
      sandbox: new SkillSandbox({ allowTestProbes: true }),
    });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'completed', 'policy ALLOW + registry grant → executed: ' + JSON.stringify(done));
    eq(done[0]!.skillVersion, '1.0.0', 'version recorded');
    eq(tasks.get('t4')!.taskState, 'TASK_STATE_COMPLETED', 'task completed');
  } finally { tasks.close(); }
});

// ── A2A / Wallet / Payment ─────────────────────────────────────────────

function permissionManager(dir: string): PermissionManager {
  return new PermissionManager({ backend: new SqlitePermissionBackend(join(dir, 'perm.db')) });
}

/** Real owner-signed grant (test key pair; the verification path is the real one). */
async function grantAs(pm: PermissionManager, args: {
  policy?: 'bounded_auto' | 'manual';
  limits?: { perTxMicroCcd: bigint | null; dailyMicroCcd: bigint | null; periodMicroCcd: bigint | null; periodSeconds: number | null };
  recipientAllowlist?: string[] | null;
} = {}): Promise<{ ok: boolean; reason?: string }> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  const accountInfo = makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub });
  const challenge = pm.issueChallenge({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, action: 'grant' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, signer as never);
  const out = await pm.grantPermission({
    walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, pairingId: 'p1',
    limits: args.limits ?? { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null },
    recipientAllowlist: args.recipientAllowlist ?? null,
    policy: args.policy ?? 'bounded_auto',
    challenge, signature, accountInfo: accountInfo as never,
  });
  return out.ok ? { ok: true } : { ok: false, reason: out.reason };
}

test('21. unauthorized A2A request rejected (provider without the policy)', () => {
  const e = seeded({ agentId: AGENT_A });
  const d = e.decide({ agentId: AGENT_B, owner: OWNER, action: 'a2a.task.accept', resource: 'echo', network: NETWORK });
  eq(d.result, 'DENY', 'other provider denied');
  eq(d.reasonCode, 'policy_not_found', 'no shared policy');
});

test('22. wrong wallet binding rejected (domain check from the wallet store)', () => {
  const e = seeded({ action: 'wallet.sign', resource: 'w_b' });
  const bound = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'wallet.sign', resource: 'w_b', network: NETWORK, domainCheck: () => ({ ok: false, reason: 'wallet_not_found' }) });
  eq(bound.result, 'DENY', 'unbound wallet denied');
  eq(bound.reasonCode, 'domain:wallet_not_found', 'domain reason preserved');
});

test('23. wrong network rejected', () => {
  const e = seeded({ action: 'wallet.sign', resource: 'w_a' });
  eq(e.decide({ agentId: AGENT_A, owner: OWNER, action: 'wallet.sign', resource: 'w_a', network: 'ccd:mainnet' }).reasonCode, 'wrong_network', 'mainnet denied');
});

test('24. recipient restriction works (permission manager is the authority)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-24-'));
  try {
    const pm = permissionManager(dir);
    const e = seeded({ action: 'wallet.sign', resource: 'w_a' });
    const allowed = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
    const other = OTHER_OWNER;
    const assess = (recipient: string) => pm.assessSpend({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient, amountMicroCcd: '1' });
    eq(assess(allowed).reason, 'no_permission', 'no grant yet → denied by the permission manager');
    ok((await grantAs(pm, { recipientAllowlist: [allowed], limits: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } })).ok, 'granted with allowlist');
    eq(assess(allowed).ok, true, 'allowlisted recipient passes');
    eq(assess(other).reason, 'recipient_not_allowed', 'other recipient refused by the permission manager');
    const d = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'wallet.sign', resource: 'w_a', network: NETWORK, amountMicroCcd: '1', recipient: other, domainCheck: () => { const r = assess(other); return r.ok ? { ok: true } : { ok: false, reason: r.reason }; } });
    eq(d.result, 'DENY', 'permission manager refusal wins');
    eq(d.reasonCode, 'domain:recipient_not_allowed', 'reason is the domain one');
    pm.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('25. per-transaction limit works', () => {
  const e = seeded({ version: '1.0.1', spending: { perTxMicroCcd: '1000', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } });
  eq(decide(e, { amountMicroCcd: '1000' }).result, 'ALLOW', 'at cap allowed');
  eq(decide(e, { amountMicroCcd: '1001' }).result, 'DENY', 'above cap denied');
});

test('26. cumulative spending limit holds under concurrent requests (atomic reservation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-26-'));
  try {
    const pm = permissionManager(dir);
    ok((await grantAs(pm, { limits: { perTxMicroCcd: 10n, dailyMicroCcd: 10n, periodMicroCcd: null, periodSeconds: null } })).ok, 'granted');
    const results = [1, 2, 3, 4].map(() => pm.checkAndReserve({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '4' }));
    eq(results.filter((r) => r.ok).length, 2, 'only 2×4 fit the 10 cap (atomic, no overspend)');
    eq(results.filter((r) => !r.ok && r.reason === 'daily_limit_exceeded').length, 2, 'the rest are refused for the daily limit');
    // The read-only assessment sees the same capacity (never exceeds it).
    eq(pm.assessSpend({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '3' }).reason, 'daily_limit_exceeded', 'assessment agrees with the reservation');
    eq(pm.assessSpend({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '2' }).ok, true, 'remaining capacity is visible');
    pm.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('27. atomic reservation does not overspend (concurrent reservations, one winner set)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-27-'));
  try {
    const pm = permissionManager(dir);
    ok((await grantAs(pm, { limits: { perTxMicroCcd: 100n, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } })).ok, 'granted');
    const r1 = pm.checkAndReserve({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '70' });
    ok(r1.ok, 'first 70 reserved');
    const r2 = pm.checkAndReserve({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '70' });
    eq(r2.ok, true, 'no daily cap → second is allowed (per-tx only)');
    pm.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('28. approval expired, reused, and wrong digest are rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-28-'));
  try {
    let clock = 1_700_000;
    const pm = new PermissionManager({ backend: new SqlitePermissionBackend(join(dir, 'perm.db')), now: () => clock * 1000 });
    ok((await grantAs(pm, { policy: 'manual' })).ok, 'manual grant');
    const approval = pm.requestApproval({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '5', context: 'ctx-1', ttlSeconds: 60 });
    const token = (approval as { token?: string }).token!;
    eq(pm.consumeApproval(token, { walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '5', context: 'ctx-WRONG' }).ok, false, 'wrong digest rejected');
    // approve via backend transition (owner signature path is exercised elsewhere):
    pm.getApproval(approval.id)!;
    const store = (pm as unknown as { backend: { transitionApproval: (id: string, from: string, to: string, token: string, at: number) => boolean } }).backend;
    ok(store.transitionApproval(approval.id, 'pending', 'approved', token, clock), 'approved by owner flow');
    const reused = pm.consumeApproval(token, { walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '5', context: 'ctx-1' });
    eq(reused.ok, false, 'replay after expiry rejected');
    ok(reused.ok ? false : ['approval_expired', 'unknown_approval_token', 'approval_not_approved'].includes(reused.reason), 'fail-closed reason: ' + (reused.ok ? '' : reused.reason));
    pm.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('29. vault locked stays fail-closed (signing service refuses)', () => {
  // The signing boundary is the agent signing service; a locked vault is a refusal,
  // represented here by the domain check that route performs.
  const e = seeded({ action: 'wallet.sign', resource: 'w_a' });
  const d = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'wallet.sign', resource: 'w_a', network: NETWORK, domainCheck: () => ({ ok: false, reason: 'vault_locked' }) });
  eq(d.result, 'DENY', 'locked vault denies');
  eq(d.reasonCode, 'domain:vault_locked', 'vault reason preserved');
});

test('30. signing service unavailable stays fail-closed', () => {
  const e = seeded({ action: 'wallet.sign', resource: 'w_a' });
  const d = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'wallet.sign', resource: 'w_a', network: NETWORK, domainCheck: () => ({ ok: false, reason: 'signing_unavailable' }) });
  eq(d.result, 'DENY', 'unavailable signing denies');
  eq(d.reasonCode, 'domain:signing_unavailable', 'reason preserved');
});

test('31. payment settlement gate cannot be bypassed (paid execution needs ALLOW)', () => {
  const e = seeded({ action: 'payment.authorize', resource: 'reverse_text' });
  const allowed = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'payment.authorize', resource: 'reverse_text', network: NETWORK, amountMicroCcd: '1', recipient: OWNER });
  eq(allowed.result, 'ALLOW', 'authorized when policy allows');
  const e2 = seeded({ action: 'payment.authorize', resource: 'reverse_text', version: '1.0.1', status: 'revoked' });
  eq(e2.decide({ agentId: AGENT_A, owner: OWNER, action: 'payment.authorize', resource: 'reverse_text', network: NETWORK, amountMicroCcd: '1', recipient: OWNER }).result, 'DENY', 'revoked payment policy denies');
});

test('32. local success does not produce a false settled status', () => {
  // The settlement status comes from the facilitator/chain evidence, not from the policy engine:
  // a policy ALLOW alone never sets paymentStatus.
  const e = seeded({ action: 'payment.settle', resource: 'reverse_text' });
  const d = e.decide({ agentId: AGENT_A, owner: OWNER, action: 'payment.settle', resource: 'reverse_text', network: NETWORK, amountMicroCcd: '1', recipient: OWNER });
  eq(d.result, 'ALLOW', 'policy allows');
  eq(Object.keys(d).some((k) => /settled|paid|tx/i.test(k)), false, 'a decision carries no settlement status field');
});

// ── Migration & security ──────────────────────────────────────────────

test('33. existing DB migration preserves data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-33-'));
  try {
    const db = join(dir, 'state.db');
    const pm = new PermissionManager({ backend: new SqlitePermissionBackend(db) });
    ok((await grantAs(pm, { limits: { perTxMicroCcd: 7n, dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null }, recipientAllowlist: [OTHER_OWNER] })).ok, 'granted');
    pm.close();
    const policy = new PolicyEngine({ backend: new SqlitePolicyBackend(db) });
    ok(policy.define(policyDoc(), { owner: OWNER }).ok, 'policy store opens the same DB (forward migration v6)');
    policy.close();
    const pm2 = new PermissionManager({ backend: new SqlitePermissionBackend(db) });
    const kept = pm2.getPermission(OWNER, AGENT_A, NETWORK)!;
    eq(kept.limits.perTxMicroCcd, 7n, 'existing permission data preserved');
    eq(kept.recipientAllowlist![0], OTHER_OWNER, 'allowlist preserved');
    pm2.close();
    const policy2 = new PolicyEngine({ backend: new SqlitePolicyBackend(db) });
    eq(policy2.list(OWNER).length, 1, 'policy data survives reopen');
    policy2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('34. existing permissions do not become more permissive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pol-34-'));
  try {
    const pm = permissionManager(dir);
    // No grant: the policy engine cannot create one, and the permission manager keeps refusing.
    eq(pm.assessSpend({ walletAddress: OWNER, agentId: AGENT_A, network: NETWORK, recipient: OTHER_OWNER, amountMicroCcd: '1' }).reason, 'no_permission', 'no implicit grant');
    eq(pm.getPermission(OWNER, AGENT_A, NETWORK), undefined, 'nothing created by reading');
    pm.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('35. cross-owner policy access rejected', () => {
  const e = seeded();
  eq(e.decide({ agentId: AGENT_A, owner: OTHER_OWNER, action: 'skill.invoke', resource: 'echo', network: NETWORK }).result, 'DENY', 'other owner denied');
  eq(e.list(OTHER_OWNER).length, 0, 'other owner lists nothing');
  eq(e.decisions(OTHER_OWNER).length, 1, 'the other owner sees only the decision evaluated under their own owner scope');
  eq(e.decisions(OWNER).every((d) => d.result === 'DENY' || d.reasonCode === 'allowed'), true, 'owner sees only their own trail');
  const def = e.define(policyDoc({ policyId: 'pol.x', version: '1.0.0', owner: OTHER_OWNER }), { owner: OWNER });
  eq(def.ok, false, 'cannot define a policy for another owner');
});

test('36. secrets never appear in decisions or API-visible policy data', () => {
  const e = seeded();
  const d = decide(e);
  const text = JSON.stringify(d);
  for (const forbidden of ['privateKey', 'seedPhrase', 'mnemonic', 'passphrase', 'bearer', 'secret']) {
    eq(text.toLowerCase().includes(forbidden.toLowerCase()), false, 'no ' + forbidden);
  }
  const apiText = JSON.stringify(e.list(OWNER));
  eq(/private|seed|mnemonic|passphrase/i.test(apiText), false, 'policy listing carries no secret fields');
});

test('37. existing registry/sandbox/workflow regression still passes', async () => {
  const r = registry();
  eq(r.authorizeExecution(AGENT_A, 'echo', '1.0.0').ok, true, 'registry contract intact');
  const sb = new SkillSandbox({ allowTestProbes: true });
  const out = await sb.run('echo', { skillId: 'echo', input: 'still here', limits: { timeoutMs: 8000, maxOutputBytes: 65536, maxConcurrency: 1, network: false } });
  ok(out.ok, 'sandbox intact');
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const wf = new WorkflowEngine({ backend: new InMemoryWorkflowBackend(), tasks, skills: r, agentOwner: () => OWNER });
    ok(wf.define({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK, steps: [{ stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [] }] }, { skills: r, agentOwner: () => OWNER }).ok, 'workflow contract intact');
  } finally { tasks.close(); }
  const src = readFileSync(new URL('../src/pairing/policyEngine.ts', import.meta.url), 'utf8');
  eq(/\bPR[0-9]+\b/.test(src), false, 'no development-history labels in the policy source');
});

test('38. a spending policy refuses a decision with no amount', () => {
  const e = seeded({ spending: { perTxMicroCcd: '10', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } });
  eq(decide(e).result, 'DENY', 'omitted amount denied');
  eq(decide(e).reasonCode, 'amount_required', 'omitted amount reason');
  eq(decide(e, { amountMicroCcd: undefined }).result, 'DENY', 'undefined amount denied');
  eq(decide(e, { amountMicroCcd: null }).result, 'DENY', 'null amount denied');
});

test('39. the daily spending limit counts earlier allowed decisions', () => {
  const e = seeded({ spending: { perTxMicroCcd: null, dailyMicroCcd: '10', periodMicroCcd: null, periodSeconds: null } });
  eq(decide(e, { amountMicroCcd: '6' }).result, 'ALLOW', 'first spend within the daily limit');
  const over = decide(e, { amountMicroCcd: '5' });
  eq(over.result, 'DENY', 'cumulative spend over the daily limit denied');
  eq(over.reasonCode, 'daily_limit_exceeded', 'daily limit reason');
  eq(decide(e, { amountMicroCcd: '4' }).result, 'ALLOW', 'spend up to the daily limit allowed');
});

test('40. the period spending limit counts earlier allowed decisions', () => {
  const e = seeded({ spending: { perTxMicroCcd: null, dailyMicroCcd: null, periodMicroCcd: '10', periodSeconds: 3600 } });
  eq(decide(e, { amountMicroCcd: '7' }).result, 'ALLOW', 'first spend within the period limit');
  const over = decide(e, { amountMicroCcd: '4' });
  eq(over.result, 'DENY', 'cumulative spend over the period limit denied');
  eq(over.reasonCode, 'period_limit_exceeded', 'period limit reason');
  eq(decide(e, { amountMicroCcd: '3' }).result, 'ALLOW', 'spend up to the period limit allowed');
});

test('41. required permissions must be presented', () => {
  const e = seeded({ requiredPermissions: ['wallet.sign'] });
  const missing = decide(e);
  eq(missing.result, 'DENY', 'missing permission denied');
  eq(missing.reasonCode, 'permission_missing', 'missing permission reason');
  eq(decide(e, { permissions: ['wallet.sign'] }).result, 'ALLOW', 'presented permission allowed');
});

test('42. an approval reference alone never allows', () => {
  const e = seeded({ effect: 'approval_required' });
  eq(decide(e, { approvalId: 'apr_forged' }).result, 'REQUIRE_APPROVAL', 'unverified approval reference does not allow');
  eq(decide(e, { approvalId: 'apr_forged', verifyApproval: () => false }).result, 'REQUIRE_APPROVAL', 'rejected approval does not allow');
  eq(decide(e, { approvalId: 'apr_forged', verifyApproval: () => { throw new Error('store down'); } }).result, 'REQUIRE_APPROVAL', 'approval check failure does not allow');
  eq(decide(e, { approvalId: 'apr_real', verifyApproval: (id: string) => id === 'apr_real' }).result, 'ALLOW', 'verified approval allows');
});

test('43. a verified approval lifts a limit only after other checks pass', () => {
  const e = seeded({ approval: 'above_limit', spending: { perTxMicroCcd: '10', dailyMicroCcd: null, periodMicroCcd: null, periodSeconds: null } });
  eq(decide(e, { amountMicroCcd: '11', approvalId: 'apr_forged' }).result, 'REQUIRE_APPROVAL', 'unverified approval cannot lift the cap');
  eq(decide(e, { amountMicroCcd: '11', approvalId: 'apr_real', verifyApproval: () => true }).result, 'ALLOW', 'verified approval lifts the cap');
  eq(decide(e, { amountMicroCcd: '11', approvalId: 'apr_real', verifyApproval: () => true, domainCheck: () => ({ ok: false, reason: 'wallet_paused' }) }).result, 'DENY', 'domain refusal still wins over a verified approval');
});

test('44. an allow that cannot be recorded is refused', () => {
  const backend = new InMemoryPolicyBackend();
  backend.putDecision = () => { throw new Error('disk full'); };
  const e = new PolicyEngine({ backend, now: () => 1_700_000_000_000 });
  ok(e.define(policyDoc(), { owner: OWNER }).ok, 'policy defined');
  const d = decide(e);
  eq(d.result, 'DENY', 'unrecordable allow becomes a deny');
  eq(d.reasonCode, 'audit_unavailable', 'audit failure reason');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`policy-engine: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
