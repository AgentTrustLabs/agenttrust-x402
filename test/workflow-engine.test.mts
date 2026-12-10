/**
 * Workflow engine, delegation, recovery and idempotency.
 *
 * UNIT      definition validation, scheduler, conditions, optionals, limits.
 * INTEGRATION  real SQLite workflow backend + real A2A task store + real
 *              skills registry + real sandbox in the runtime worker.
 * SECURITY  unauthorized/revoked skills, cross-owner isolation, no vault/key
 *           access, payment gate.
 * No chain, no wallet signing, no secrets.
 */

import { eq, ok } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WorkflowEngine, InMemoryWorkflowBackend, validateWorkflowDefinition, definitionIntegrityHash,
  MAX_PARALLEL_STEPS, type WorkflowDefinition,
} from '../src/pairing/workflowEngine.js';
import { SqliteWorkflowBackend } from '../src/pairing/workflowSqlite.js';
import { A2ATaskStore } from '../src/a2a/taskStore.js';
import { SkillRegistry, InMemorySkillRegistryBackend, type SkillManifest } from '../src/pairing/skillRegistry.js';
import { SkillSandbox } from '../src/pairing/skillSandbox.js';
import { RuntimeWorker } from '../src/pairing/runtimeWorker.js';
import type { Task } from '../src/a2a/types.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

// Policy double for workflow-behavior tests: allows every step dispatch
// (the fail-closed boundary is covered in runtime-sign-policy-fail-closed).
// decide() builds an ALLOW echoing the live request and records the call.
let workflowPolicySeq = 0;
class WorkflowPolicyDouble {
  decideCalls: Array<Record<string, unknown>> = [];
  isAvailable() { return true; }
  decide(req: Record<string, unknown>): Record<string, unknown> {
    this.decideCalls.push(req);
    workflowPolicySeq += 1;
    return {
      decisionId: `dec_test_${workflowPolicySeq}`, result: 'ALLOW', policyId: null,
      policyVersion: null, agentId: req.agentId as string, runtimeId: (req.runtimeId as string) ?? null,
      action: req.action as string, resource: req.resource as string, network: req.network as string,
      amountMicroCcd: (req.amountMicroCcd as string) ?? null, recipient: (req.recipient as string) ?? null,
      reasonCode: 'allowed', approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    };
  }
}
const workflowPolicy = new WorkflowPolicyDouble();

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OTHER_OWNER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const AGENT_A = '1004';
const AGENT_B = '9002';
const NETWORK = 'ccd:testnet';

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
  ok(r.grant({ agentId: AGENT_B, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'echo granted to B');
  return r;
}

const owners: Record<string, string> = { [AGENT_A]: OWNER, [AGENT_B]: OWNER, '7007': OTHER_OWNER };
const agentOwner = (id: string): string | null => owners[id] ?? null;
const ctx = (skills: SkillRegistry | null = seededSkills()) => ({ skills, agentOwner });

function def(over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, coordinatorAgentId: AGENT_A, network: NETWORK,
    steps: [
      { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'hello' }, dependsOn: [] },
      { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'template', template: 'got {{a}}' }, dependsOn: ['a'] },
    ],
    ...over,
  };
}

// ── Workflow definition ─────────────────────────────────────────────────

test('01. valid workflow definition accepted and stored with integrity hash', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const out = e.define(def(), ctx());
  ok(out.ok, 'valid definition accepted');
  if (out.ok) {
    ok(out.stored !== undefined, 'stored');
    eq(out.stored!.integrityHash, definitionIntegrityHash(def()), 'integrity hash is canonical sha256');
  }
});

test('02. invalid definition rejected (shape, unknown field, bad semver)', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  for (const [label, bad] of [
    ['not an object', 'nope'],
    ['missing steps', { ...def(), steps: [] }],
    ['bad version', { ...def(), version: '1.0' }],
    ['bad workflow id', { ...def(), workflowId: 'Demo Flow' }],
    ['bad step skill version', { ...def(), steps: [{ ...def().steps[0]!, skillVersion: 'latest' }] }],
    ['unknown dependency', { ...def(), steps: [{ ...def().steps[0]!, dependsOn: ['zzz'] }] }],
    ['duplicate step', { ...def(), steps: [def().steps[0]!, def().steps[0]!] }],
  ] as Array<[string, unknown]>) {
    const out = e.define(bad, ctx());
    eq(out.ok, false, label);
    if (!out.ok) eq(out.reason, 'invalid_definition', label + ' reason');
  }
});

test('03. dependency cycle rejected', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const cyclic = def({
    steps: [
      { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: ['b'] },
      { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'y' }, dependsOn: ['a'] },
    ],
  });
  const out = e.define(cyclic, ctx());
  eq(out.ok, false, 'cycle rejected');
  if (!out.ok) ok(out.errors.some((x) => x.includes('cycle')), 'cycle named');
});

test('04. unknown agent and unknown skill rejected', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const unknownAgent = e.define(def({ steps: [{ ...def().steps[0]!, agentId: '424242' }] }), ctx());
  eq(unknownAgent.ok, false, 'unknown agent rejected');
  const unknownSkill = e.define(def({ steps: [{ ...def().steps[0]!, skillId: 'no_such_skill' }] }), ctx());
  eq(unknownSkill.ok, false, 'unknown skill rejected');
  const unknownVersion = e.define(def({ steps: [{ ...def().steps[0]!, skillVersion: '9.9.9' }] }), ctx());
  eq(unknownVersion.ok, false, 'unknown skill version rejected');
});

test('05. explicit skill version preserved through storage and instance', () => {
  const backend = new InMemoryWorkflowBackend();
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend });
  ok(e.define(def(), ctx()).ok, 'defined');
  const started = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k1' });
  ok(started.ok, 'started');
  if (started.ok) {
    const steps = e.stepsOf(started.instance.instanceId);
    eq(steps.find((s) => s.stepId === 'a')!.skillVersion, '1.0.0', 'explicit version kept on the step');
  }
});

test('06. conditional branch validated and only runs when the condition holds', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const withCond = def({
    steps: [
      { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'go' }, dependsOn: [] },
      { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [], condition: { stepId: 'a', equalsText: 'different' } },
    ],
  });
  ok(e.define(withCond, ctx()).ok, 'condition accepted');
  const bad = e.define(def({ steps: [{ ...def().steps[0]!, condition: { stepId: 'nope' } }] }), ctx());
  eq(bad.ok, false, 'condition to unknown step rejected');
});

test('07. definition update does not change a running workflow', () => {
  const backend = new InMemoryWorkflowBackend();
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend });
  ok(e.define(def(), ctx()).ok, 'v1 defined');
  const started = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k1' });
  ok(started.ok, 'started on v1');
  const v2 = def({ version: '2.0.0', steps: def().steps.slice(0, 1) });
  ok(e.define(v2, ctx()).ok, 'v2 defined (fewer steps)');
  if (started.ok) {
    e.advance(started.instance.instanceId);
    eq(e.stepsOf(started.instance.instanceId).length, 2, 'running instance keeps v1 steps');
    eq(e.get(started.instance.instanceId)!.version, '1.0.0', 'instance pins v1');
  }
});

// ── Scheduler ──────────────────────────────────────────────────────────

test('08. sequential execution follows dependencies', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    ok(e.define(def(), ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'seq' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    let steps = e.stepsOf(id);
    eq(steps.find((x) => x.stepId === 'a')!.state, 'working', 'a dispatched first');
    eq(steps.find((x) => x.stepId === 'b')!.state, 'pending', 'b waits for a');
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    await worker.runOnce();
    e.advance(id);
    steps = e.stepsOf(id);
    eq(steps.find((x) => x.stepId === 'a')!.state, 'completed', 'a completed from its task');
    eq(steps.find((x) => x.stepId === 'b')!.state, 'working', 'then b dispatched');
    eq(steps.find((x) => x.stepId === 'b')!.outputText, null, 'b not complete yet');
  } finally { tasks.close(); }
});

test('09. parallel independent steps run together', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    const par = def({
      steps: [
        { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: '1' }, dependsOn: [] },
        { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: '2' }, dependsOn: [] },
        { stepId: 'c', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: '3' }, dependsOn: [] },
      ],
    });
    ok(e.define(par, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'par' });
    ok(s.ok, 'started');
    e.advance(s.instance.instanceId);
    const working = e.stepsOf(s.instance.instanceId).filter((x) => x.state === 'working');
    eq(working.length, 3, 'all three independent steps dispatched in one tick');
  } finally { tasks.close(); }
});

test('10. dependent task waits for prerequisite success', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    ok(e.define(def(), ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'dep' });
    ok(s.ok, 'started');
    e.advance(s.instance.instanceId);
    eq(e.stepsOf(s.instance.instanceId).find((x) => x.stepId === 'b')!.state, 'pending', 'waits');
  } finally { tasks.close(); }
});

test('11. failed required step blocks dependents and fails the workflow', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    ok(e.define(def(), ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'fail' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id).find((x) => x.stepId === 'a')!;
    // The agent-side task failed (e.g. worker refused it).
    const rec = tasks.get(stepA.taskId!)!;
    const task = tasks.taskOf(rec)!;
    tasks.updateIf(stepA.taskId!, { task: { ...task, status: { state: 'TASK_STATE_FAILED', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_FAILED', detail: 'failed' }, { taskState: 'TASK_STATE_SUBMITTED' });
    const after = e.advance(id);
    const steps = e.stepsOf(id);
    eq(steps.find((x) => x.stepId === 'a')!.state, 'failed', 'a failed');
    eq(steps.find((x) => x.stepId === 'b')!.state, 'blocked', 'dependent blocked, never completed');
    eq(after!.status, 'failed', 'workflow failed');
  } finally { tasks.close(); }
});

test('12. optional step follows explicit semantics', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    const opt = def({
      steps: [
        { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [], optional: true },
        { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'y' }, dependsOn: ['a'] },
      ],
    });
    ok(e.define(opt, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'opt' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id).find((x) => x.stepId === 'a')!;
    const rec = tasks.get(stepA.taskId!)!;
    tasks.updateIf(stepA.taskId!, { task: { ...tasks.taskOf(rec)!, status: { state: 'TASK_STATE_FAILED', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_FAILED', detail: 'failed' }, { taskState: 'TASK_STATE_SUBMITTED' });
    const after = e.advance(id);
    const steps = e.stepsOf(id);
    eq(steps.find((x) => x.stepId === 'a')!.state, 'failed', 'optional failed');
    eq(steps.find((x) => x.stepId === 'b')!.state, 'working', 'dependent of optional still runs');
    eq(after!.status, 'running', 'workflow continues');
  } finally { tasks.close(); }
});

test('13. parallelism limit enforced', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner, maxParallel: 2 });
    const many = def({ steps: [1, 2, 3, 4].map((i) => ({ stepId: 'step' + i, agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal' as const, value: String(i) }, dependsOn: [] })) });
    ok(e.define(many, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'limit' });
    ok(s.ok, 'started');
    e.advance(s.instance.instanceId);
    eq(e.stepsOf(s.instance.instanceId).filter((x) => x.state === 'working').length, 2, 'at most 2 in flight (cap 2)');
    ok(MAX_PARALLEL_STEPS >= 2, 'default cap is bounded');
  } finally { tasks.close(); }
});

test('14. cancellation race: cancel wins over a later worker completion', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    ok(e.define(def(), ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'race' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id).find((x) => x.stepId === 'a')!;
    // Worker claims the task, then the owner cancels before it completes.
    const rec = tasks.get(stepA.taskId!)!;
    const claimed = tasks.taskOf(rec)!;
    tasks.updateIf(stepA.taskId!, { task: { ...claimed, status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_WORKING', detail: 'working' }, { taskState: 'TASK_STATE_SUBMITTED' });
    ok(e.cancel(id, OWNER).ok, 'cancelled');
    // Late worker completion loses the conditional write.
    const late = tasks.updateIf(stepA.taskId!, { task: { ...claimed, status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_COMPLETED', detail: 'late' }, { taskState: 'TASK_STATE_WORKING' });
    eq(late, null, 'late completion rejected by CAS');
    eq(tasks.get(stepA.taskId!)!.taskState, 'TASK_STATE_CANCELED', 'task stayed cancelled');
    eq(e.get(id)!.status, 'cancelled', 'workflow cancelled');
    e.advance(id);
    eq(e.get(id)!.status, 'cancelled', 'cancelled is terminal');
  } finally { tasks.close(); }
});

// ── Delegation ─────────────────────────────────────────────────────────

test('15. multi-agent delegation: step runs on the delegated agent runtime', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    const delegated = def({
      steps: [{ stepId: 'a', agentId: AGENT_B, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'delegated work' }, dependsOn: [] }],
    });
    ok(e.define(delegated, ctx(skills)).ok, 'same-owner delegation accepted');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'deleg' });
    ok(s.ok, 'started');
    e.advance(s.instance.instanceId);
    const taskId = e.stepsOf(s.instance.instanceId)[0]!.taskId!;
    eq(tasks.get(taskId)!.providerAgentId, AGENT_B, 'task addressed to the delegated agent');
    // Agent A's runtime must not claim it; B's does.
    const workerA = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    eq((await workerA.runOnce()).length, 0, 'A cannot execute a task delegated to B');
    const workerB = new RuntimeWorker({ agentId: AGENT_B, runtimeId: 'rt_b', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const done = await workerB.runOnce();
    eq(done[0]!.outcome, 'completed', 'B executed it');
  } finally { tasks.close(); }
});

test('16. wrong agent/runtime rejected', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const foreign: Task = {
      id: 'foreign', contextId: 'ctx',
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
      history: [{ messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'x' }] }], artifacts: [],
    };
    tasks.create({ task: foreign, callerAgentId: AGENT_A, providerAgentId: AGENT_B, skillId: 'echo', paymentStatus: 'not_required' });
    eq((await worker.runOnce()).length, 0, 'runtime for A never claims B\'s task');
  } finally { tasks.close(); }
});

test('17. cross-owner delegation unauthorized is rejected at definition', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const cross = def({ steps: [{ ...def().steps[0]!, agentId: '7007' }] });
  const out = e.define(cross, ctx());
  eq(out.ok, false, 'cross-owner delegation rejected');
  if (!out.ok) ok(out.errors.some((x) => x.includes('cross-owner')), 'explicit cross-owner error');
});

test('18. context and capability do not leak to the delegated agent', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    const mapped = def({
      steps: [
        { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'SECRET-CALLER-CONTEXT' }, dependsOn: [] },
        { stepId: 'b', agentId: AGENT_B, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'only-this' }, dependsOn: ['a'] },
      ],
    });
    ok(e.define(mapped, ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'leak' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    await new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) }).runOnce();
    e.advance(id);
    const stepB = e.stepsOf(id).find((x) => x.stepId === 'b')!;
    const taskB = tasks.taskOf(tasks.get(stepB.taskId!)!)!;
    const text = JSON.stringify(taskB);
    ok(text.includes('only-this'), 'mapped input delivered');
    ok(!text.includes('SECRET-CALLER-CONTEXT'), 'caller context not leaked');
  } finally { tasks.close(); }
});

test('19. invalid child result rejected (output mapping requires a completed prerequisite)', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    const tpl = def({
      steps: [
        { stepId: 'a', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'literal', value: 'x' }, dependsOn: [] },
        { stepId: 'b', agentId: AGENT_A, skillId: 'echo', skillVersion: '1.0.0', input: { kind: 'template', template: 'prefix {{a}}' }, dependsOn: [] },
      ],
    });
    ok(e.define(tpl, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'tpl' });
    ok(s.ok, 'started');
    e.advance(s.instance.instanceId);
    eq(e.stepsOf(s.instance.instanceId).find((x) => x.stepId === 'b')!.state, 'pending', 'dependent on unresolved output is not dispatched');
  } finally { tasks.close(); }
});

test('20. recursive delegation bounded: delegated steps are flat, no self-spawn', () => {
  const backend = new InMemoryWorkflowBackend();
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend });
  const nested = def({ steps: [{ ...def().steps[0]!, agentId: AGENT_B }] });
  ok(e.define(nested, ctx()).ok, 'delegated step accepted');
  const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'rec' });
  ok(s.ok, 'started');
  if (s.ok) {
    eq(e.stepsOf(s.instance.instanceId).length, 1, 'exactly the defined steps exist; execution never spawns a nested workflow');
    eq(e.listForOwner(OWNER).length, 1, 'no extra instance created');
  }
});

// ── Recovery & idempotency ─────────────────────────────────────────────

test('21. runtime crash BEFORE side effect: task still SUBMITTED, step stays working, retried task runs once', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    ok(e.define(def(), ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'crash1' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id).find((x) => x.stepId === 'a')!;
    // crash: nothing claimed yet. A fresh runtime claims and runs it once.
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_new', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const done = await worker.runOnce();
    eq(done.length, 1, 'executed once after restart');
    eq(done[0]!.outcome, 'completed', 'completed');
    eq(tasks.get(stepA.taskId!)!.taskState, 'TASK_STATE_COMPLETED', 'same task id, single execution');
  } finally { tasks.close(); }
});

test('22. crash AFTER side effect but before acknowledgement: held for reconciliation, never re-executed', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    let clock = 1_000_000;
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner, now: () => clock });
    const withTimeout = def({ steps: [{ ...def().steps[0]!, timeoutMs: 100 }] });
    ok(e.define(withTimeout, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'crash2' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id).find((x) => x.stepId === 'a')!;
    // The worker claimed the task and then died mid-execution: state WORKING forever.
    const rec = tasks.get(stepA.taskId!)!;
    tasks.updateIf(stepA.taskId!, { task: { ...tasks.taskOf(rec)!, status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_WORKING', detail: 'working' }, { taskState: 'TASK_STATE_SUBMITTED' });
    clock += 400_000;
    const after = e.advance(id);
    eq(e.stepsOf(id).find((x) => x.stepId === 'a')!.state, 'reconciling', 'held in reconciliation after 3x deadline');
    eq(after!.status, 'reconciling', 'workflow reports reconciling');
    eq(tasks.get(stepA.taskId!)!.taskState, 'TASK_STATE_WORKING', 'task NOT re-executed or cancelled');
    eq(e.stepsOf(id).filter((x) => x.stepId === 'a').length, 1, 'no duplicate step execution');
  } finally { tasks.close(); }
});

test('23. duplicate delivery: same idempotency key returns the same instance', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  ok(e.define(def(), ctx()).ok, 'defined');
  const first = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'dup' });
  const second = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'dup' });
  ok(first.ok && second.ok, 'both accepted');
  if (first.ok && second.ok) {
    eq(second.instance.instanceId, first.instance.instanceId, 'same instance');
    eq(second.deduplicated, true, 'second is a deduplicated delivery');
    eq(e.listForOwner(OWNER).length, 1, 'one instance exists');
  }
});

test('24. control plane restart: state is durable in SQLite and resumes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-restart-'));
  try {
    const db = join(dir, 'state.db');
    const taskDb = join(dir, 'tasks.db');
    const tasks1 = new A2ATaskStore({ path: taskDb });
    const b1 = new SqliteWorkflowBackend(db);
    const e1 = new WorkflowEngine({ policy: workflowPolicy as never, backend: b1, tasks: tasks1, skills: seededSkills(), agentOwner });
    ok(e1.define(def(), ctx()).ok, 'defined');
    const s = e1.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'restart' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e1.advance(id);
    const before = e1.stepsOf(id);
    b1.close();
    tasks1.close();
    // Restart: reopen the same files.
    const tasks2 = new A2ATaskStore({ path: taskDb });
    const b2 = new SqliteWorkflowBackend(db);
    const e2 = new WorkflowEngine({ policy: workflowPolicy as never, backend: b2, tasks: tasks2, skills: seededSkills(), agentOwner });
    const after = e2.stepsOf(id);
    eq(after.length, before.length, 'steps survived restart');
    eq(after.find((x) => x.stepId === 'a')!.taskId, before.find((x) => x.stepId === 'a')!.taskId, 'task identity stable across restart');
    eq(e2.get(id)!.idempotencyKey, 'restart', 'instance survived');
    const again = e2.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'restart' });
    ok(again.ok && again.deduplicated, 'post-restart duplicate delivery still deduplicated');
    b2.close();
    tasks2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('25. agent offline: bounded retry with backoff, then terminal failure', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    const retryDef = def({ steps: [{ ...def().steps[0]!, retry: { maxAttempts: 2, backoffMs: 100 } }] });
    ok(e.define(retryDef, ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'offline' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const step = e.stepsOf(id)[0]!;
      const rec = tasks.get(step.taskId!)!;
      tasks.updateIf(step.taskId!, { task: { ...tasks.taskOf(rec)!, status: { state: 'TASK_STATE_FAILED', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_FAILED', detail: 'agent offline' }, { taskState: 'TASK_STATE_SUBMITTED' });
      e.advance(id);
    }
    const finalStep = e.stepsOf(id)[0]!;
    eq(finalStep.state, 'failed', 'terminal after bounded attempts');
    eq(finalStep.attempt, 2, 'exactly maxAttempts attempts');
    eq(e.get(id)!.status, 'failed', 'workflow failed');
  } finally { tasks.close(); }
});

test('26. ambiguous side effect goes to reconciliation, not duplicate execution', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    let clock = 2_000_000;
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner, now: () => clock });
    ok(e.define(def({ steps: [{ ...def().steps[0]!, timeoutMs: 100 }] }), ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'amb' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const stepA = e.stepsOf(id)[0]!;
    const rec = tasks.get(stepA.taskId!)!;
    tasks.updateIf(stepA.taskId!, { task: { ...tasks.taskOf(rec)!, status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() } }, taskState: 'TASK_STATE_WORKING', detail: 'working' }, { taskState: 'TASK_STATE_SUBMITTED' });
    clock += 400_000;
    e.advance(id);
    eq(e.stepsOf(id)[0]!.state, 'reconciling', 'reconciling');
    // Explicit reconcile: the task never completed → terminal failed, unknown outcome, not retried.
    const out = e.reconcileStep(id, 'a', OWNER);
    ok(out.ok, 'reconcile accepted');
    eq(out.state, 'failed', 'unknown outcome is terminal failure');
    const step = e.stepsOf(id)[0]!;
    eq(step.state, 'failed', 'failed');
    ok(step.detail.includes('not re-executed'), 'explicitly not re-executed');
    eq(tasks.get(stepA.taskId!)!.taskState, 'TASK_STATE_WORKING', 'no new task created, no duplicate side effect');
    eq(e.reconcileStep(id, 'a', OWNER).ok, false, 'second reconcile refused (not reconciling)');
  } finally { tasks.close(); }
});

test('27. cancellation never turns into false completion', () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills: seededSkills(), agentOwner });
    ok(e.define(def(), ctx()).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'c27' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    ok(e.cancel(id, OWNER).ok, 'cancelled before any dispatch');
    for (let i = 0; i < 5; i++) e.advance(id);
    eq(e.get(id)!.status, 'cancelled', 'stays cancelled');
    eq(e.stepsOf(id).every((x) => x.state === 'cancelled'), true, 'no step completed after cancel');
  } finally { tasks.close(); }
});

// ── Security & integration ─────────────────────────────────────────────

test('28. unauthorized skill rejected: no grant → task fails honestly, no sandbox run', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = new SkillRegistry(new InMemorySkillRegistryBackend());
    ok(skills.register(skillManifest()).ok, 'echo registered (no grant)');
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    ok(e.define(def(), ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'nogrant' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'failed', 'ungranted refused');
    eq(done[0]!.reason, 'unauthorized:not_granted', 'explicit reason');
  } finally { tasks.close(); }
});

test('29. revoked skill rejected', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = seededSkills();
    ok(skills.grant({ agentId: AGENT_A, skillId: 'echo', version: '1.0.0', grantedBy: OWNER }).ok, 'granted');
    ok(skills.setStatus('echo', '1.0.0', 'revoked').ok, 'revoked');
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    // Definition validation refuses a revoked skill.
    const d = e.define(def(), ctx(skills));
    eq(d.ok, false, 'revoked skill cannot enter a workflow definition');
    if (!d.ok) ok(d.errors.some((x) => x.includes('revoked')), 'lifecycle reason named');
    eq(e.listForOwner(OWNER).length, 0, 'nothing started');
  } finally { tasks.close(); }
});

test('30. sandbox failure never yields workflow success', async () => {
  const tasks = new A2ATaskStore({ path: ':memory:' });
  try {
    const skills = new SkillRegistry(new InMemorySkillRegistryBackend());
    ok(skills.register(skillManifest({ skillId: 'test_slow', name: 'Slow', resourceLimits: { timeoutMs: 500, maxOutputBytes: 1024, maxConcurrency: 1, maxMemoryKb: 65536 } })).ok, 'slow registered');
    ok(skills.grant({ agentId: AGENT_A, skillId: 'test_slow', version: '1.0.0', grantedBy: OWNER }).ok, 'granted');
    const slowDef = def({ steps: [{ stepId: 'a', agentId: AGENT_A, skillId: 'test_slow', skillVersion: '1.0.0', input: { kind: 'literal', value: 'hang' }, dependsOn: [] }] });
    const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend(), tasks, skills, agentOwner });
    ok(e.define(slowDef, ctx(skills)).ok, 'defined');
    const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'sbxfail' });
    ok(s.ok, 'started');
    const id = s.instance.instanceId;
    e.advance(id);
    const worker = new RuntimeWorker({ agentId: AGENT_A, runtimeId: 'rt_a', tasks, skills, sandbox: new SkillSandbox({ allowTestProbes: true }) });
    const done = await worker.runOnce();
    eq(done[0]!.outcome, 'failed', 'sandbox timeout is a failure');
    const after = e.advance(id);
    eq(e.stepsOf(id)[0]!.state, 'failed', 'step failed');
    eq(after!.status, 'failed', 'workflow failed, never completed');
  } finally { tasks.close(); }
});

test('31. workflow engine has no wallet private key or vault access', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const surface = Object.getOwnPropertyNames(e).concat(Object.getOwnPropertyNames(WorkflowEngine.prototype)).join(' ');
  for (const forbidden of ['vault', 'privateKey', 'seed', 'mnemonic', 'sign', 'settle', 'transfer']) {
    ok(!new RegExp(forbidden, 'i').test(surface), 'no ' + forbidden + ' on the engine surface');
  }
  eq(Object.keys(e).some((k) => /vault|key|secret/i.test(k)), false, 'no key material in engine state');
});

test('32. payment gate cannot be bypassed: paid skills refused at definition', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  const paid = def({ steps: [{ ...def().steps[0]!, skillId: 'reverse_text' }] });  // a paid A2A skill
  const out = e.define(paid, ctx());
  eq(out.ok, false, 'paid skill refused');
  if (!out.ok) ok(out.errors.some((x) => x.includes('paid skill')), 'explicit paid-skill error');
});

test('33. cross-owner data access rejected: instances are owner-scoped', () => {
  const e = new WorkflowEngine({ policy: workflowPolicy as never, backend: new InMemoryWorkflowBackend() });
  ok(e.define(def(), ctx()).ok, 'defined');
  const s = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'scope' });
  ok(s.ok, 'started');
  if (s.ok) {
    eq(e.listForOwner(OTHER_OWNER).length, 0, 'other owner sees nothing');
    eq(e.cancel(s.instance.instanceId, OTHER_OWNER).ok, false, 'other owner cannot cancel');
    eq(e.reconcileStep(s.instance.instanceId, 'a', OTHER_OWNER).ok, false, 'other owner cannot reconcile');
    eq(e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OTHER_OWNER, idempotencyKey: 'x' }).ok, false, 'other owner cannot start this definition');
  }
});

test('34. regression: skills registry and sandbox still behave (registry/sandbox contract)', async () => {
  const r = seededSkills();
  ok(r.get('echo', '1.0.0').stored !== null, 'registry intact');
  const sb = new SkillSandbox({ allowTestProbes: true });
  const out = await sb.run('echo', { skillId: 'echo', input: 'regression', limits: { timeoutMs: 8000, maxOutputBytes: 65536, maxConcurrency: 1, network: false } });
  ok(out.ok, 'sandbox intact');
  if (out.ok) eq((out.output as { text: string }).text, 'regression', 'sandbox output intact');
});

test('R-01.18a workflow advance without a policy dispatches nothing', () => {
  const backend = new InMemoryWorkflowBackend();
  const tasks = new A2ATaskStore({ path: ':memory:' });
  const e = new WorkflowEngine({ backend, tasks, skills: seededSkills(), agentOwner });
  ok(e.define(def(), ctx()).ok, 'defined');
  const started = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k-r0118a' });
  ok(started.ok, 'started');
  if (!started.ok) return;
  const after = e.advance(started.instance.instanceId);
  ok(after !== null, 'advance returns an instance');
  const stepA = e.stepsOf(started.instance.instanceId).find((s) => s.stepId === 'a')!;
  eq(stepA.state, 'failed', 'step failed without policy');
  ok(stepA.detail?.startsWith('policy_policy_unavailable'), 'policy reason: ' + stepA.detail);
  tasks.close();
});

test('R-01.18b workflow advance with a DENY policy dispatches nothing', () => {
  const backend = new InMemoryWorkflowBackend();
  const tasks = new A2ATaskStore({ path: ':memory:' });
  const denyPolicy = {
    isAvailable: () => true,
    decide: (req: Record<string, unknown>) => ({
      decisionId: 'dec_deny_1', result: 'DENY', policyId: null, policyVersion: null,
      agentId: req.agentId as string, runtimeId: null, action: req.action as string,
      resource: req.resource as string, network: req.network as string,
      amountMicroCcd: null, recipient: null, reasonCode: 'policy_not_found',
      approvalId: null, decidedAt: 1700000000, digest: 'dd'.repeat(32),
    }),
  };
  const e = new WorkflowEngine({ backend, tasks, skills: seededSkills(), agentOwner, policy: denyPolicy as never });
  ok(e.define(def(), ctx()).ok, 'defined');
  const started = e.start({ workflowId: 'demo_flow', version: '1.0.0', owner: OWNER, idempotencyKey: 'k-r0118b' });
  ok(started.ok, 'started');
  if (!started.ok) return;
  e.advance(started.instance.instanceId);
  const stepA = e.stepsOf(started.instance.instanceId).find((s) => s.stepId === 'a')!;
  eq(stepA.state, 'failed', 'step failed on DENY');
  ok(stepA.detail?.startsWith('policy_policy_denied'), 'policy reason: ' + stepA.detail);
  tasks.close();
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`workflow-engine: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
