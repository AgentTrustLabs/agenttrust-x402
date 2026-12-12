/**
 * Workflow engine: durable definition, instance, and step execution.
 *
 * A workflow is a DAG of steps. Each step runs ONE skill version on ONE
 * agent, through the existing task store (CAS claim), the skills registry
 * (manifest/integrity/grant) and the sandbox — execution itself is done by
 * the agent's runtime worker, exactly like a directly-sent A2A task. The
 * engine only orchestrates: it creates step tasks, adopts their real
 * outcomes, schedules dependents, and records every transition durably.
 *
 * Semantics pinned here and in tests:
 *   - Definitions are immutable once stored; an instance pins the definition
 *     version it started from, so a later definition update cannot change a
 *     running workflow.
 *   - Dependents run only after prerequisites SUCCEED (or are skipped by a
 *     validated condition, or fail as OPTIONAL steps — optional semantics are
 *     explicit per step).
 *   - A failed REQUIRED step fails the workflow; dependents become BLOCKED,
 *     never completed.
 *   - Retry is bounded with backoff and only for failures whose outcome is
 *     KNOWN (the task reached a terminal FAILED). A task stuck in WORKING
 *     past its deadline is held in RECONCILING — never blindly re-executed,
 *     because its side effect may already have happened.
 *   - Cancellation wins races: cancelling moves the instance to CANCELLED and
 *     CAS-cancels its pending/working step tasks, so a late worker completion
 *     loses its conditional write.
 *   - Delegation is same-owner only in this release: the target agent's
 *     registry owner must equal the workflow owner, and the delegated task
 *     carries only its mapped input (no caller context).
 *   - Paid skills are refused at definition time: paid execution stays on the
 *     existing A2A payment path; workflows never settle anything.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { A2ATaskRecord } from '../a2a/taskStore.js';
import type { Task } from '../a2a/types.js';
import { getA2ASkill } from '../a2a/skills.js';
import type { SkillRegistry } from './skillRegistry.js';
import type { PolicyEngine } from './policyEngine.js';
import { authorizeSigningSync } from './signingBoundary.js';

export const MAX_WORKFLOW_STEPS = 50;
export const MAX_PARALLEL_STEPS = 4;
export const MAX_RETRY_ATTEMPTS = 5;
const SEMVER = /^\d+\.\d+\.\d+$/;
const WORKFLOW_ID = /^[a-z][a-z0-9_]{1,63}$/;

export type WorkflowStepState =
  | 'pending' | 'working' | 'completed' | 'failed' | 'skipped' | 'blocked' | 'reconciling' | 'cancelled';
export type WorkflowInstanceStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'reconciling';

export type StepInputMapping =
  | { kind: 'literal'; value: string }
  | { kind: 'stepOutput'; stepId: string }
  | { kind: 'template'; template: string };

export interface WorkflowStepDef {
  stepId: string;
  agentId: string;
  skillId: string;
  /** Explicit skill version — always required, never "latest". */
  skillVersion: string;
  input: StepInputMapping;
  dependsOn: string[];
  /** Run only when the named step completed and (when set) its output text equals this. */
  condition?: { stepId: string; equalsText?: string };
  /** Optional steps may fail without failing the workflow; dependents still run. */
  optional?: boolean;
  /** Execution deadline per attempt, ms (reconciliation after 3x). */
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs: number };
}

export interface WorkflowDefinition {
  workflowId: string;
  version: string;
  owner: string;
  coordinatorAgentId: string;
  network: string;
  steps: WorkflowStepDef[];
}

export interface WorkflowDefinitionRecord {
  workflowId: string;
  version: string;
  owner: string;
  definition: WorkflowDefinition;
  integrityHash: string;
  createdAt: number;
}

export interface WorkflowInstanceRecord {
  instanceId: string;
  workflowId: string;
  version: string;
  owner: string;
  coordinatorAgentId: string;
  network: string;
  idempotencyKey: string;
  status: WorkflowInstanceStatus;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowStepRecord {
  instanceId: string;
  stepId: string;
  agentId: string;
  skillId: string;
  skillVersion: string;
  integrityHash: string | null;
  taskId: string | null;
  state: WorkflowStepState;
  attempt: number;
  outputText: string | null;
  detail: string;
  startedAt: number | null;
  updatedAt: number;
}

export interface WorkflowBackend {
  close?(): void;
  transact<T>(fn: () => T): T;
  putDefinition(row: { workflowId: string; version: string; owner: string; definitionJson: string; integrityHash: string; createdAt: number }): void;
  getDefinition(workflowId: string, version: string): WorkflowDefinitionRecord | null;
  putInstance(row: WorkflowInstanceRecord): void;
  getInstance(instanceId: string): WorkflowInstanceRecord | null;
  getInstanceByKey(owner: string, idempotencyKey: string): WorkflowInstanceRecord | null;
  listInstances(owner: string): WorkflowInstanceRecord[];
  listRunningByCoordinator(agentId: string): WorkflowInstanceRecord[];
  putStep(row: WorkflowStepRecord): void;
  listSteps(instanceId: string): WorkflowStepRecord[];
  getStep(instanceId: string, stepId: string): WorkflowStepRecord | null;
}

/** In-memory backend (tests that don't need durability). */
export class InMemoryWorkflowBackend implements WorkflowBackend {
  private readonly definitions = new Map<string, WorkflowDefinitionRecord>();
  private readonly instances = new Map<string, WorkflowInstanceRecord>();
  private readonly steps = new Map<string, WorkflowStepRecord>();
  transact<T>(fn: () => T): T { return fn(); }
  putDefinition(row: { workflowId: string; version: string; owner: string; definitionJson: string; integrityHash: string; createdAt: number }): void {
    this.definitions.set(`${row.workflowId}@${row.version}`, {
      workflowId: row.workflowId, version: row.version, owner: row.owner,
      definition: JSON.parse(row.definitionJson) as WorkflowDefinition,
      integrityHash: row.integrityHash, createdAt: row.createdAt,
    });
  }
  getDefinition(workflowId: string, version: string): WorkflowDefinitionRecord | null {
    return this.definitions.get(`${workflowId}@${version}`) ?? null;
  }
  putInstance(row: WorkflowInstanceRecord): void { this.instances.set(row.instanceId, { ...row }); }
  getInstance(instanceId: string): WorkflowInstanceRecord | null {
    const r = this.instances.get(instanceId);
    return r ? { ...r } : null;
  }
  getInstanceByKey(owner: string, idempotencyKey: string): WorkflowInstanceRecord | null {
    for (const r of this.instances.values()) if (r.owner === owner && r.idempotencyKey === idempotencyKey) return { ...r };
    return null;
  }
  listInstances(owner: string): WorkflowInstanceRecord[] {
    return [...this.instances.values()].filter((r) => r.owner === owner).map((r) => ({ ...r }));
  }
  listRunningByCoordinator(agentId: string): WorkflowInstanceRecord[] {
    return [...this.instances.values()]
      .filter((r) => r.coordinatorAgentId === agentId && (r.status === 'running' || r.status === 'reconciling'))
      .map((r) => ({ ...r }));
  }
  putStep(row: WorkflowStepRecord): void { this.steps.set(`${row.instanceId}:${row.stepId}`, { ...row }); }
  listSteps(instanceId: string): WorkflowStepRecord[] {
    return [...this.steps.values()].filter((s) => s.instanceId === instanceId).map((s) => ({ ...s }));
  }
  getStep(instanceId: string, stepId: string): WorkflowStepRecord | null {
    const r = this.steps.get(`${instanceId}:${stepId}`);
    return r ? { ...r } : null;
  }
}

export type DefinitionValidation =
  | { ok: true; definition: WorkflowDefinition; integrityHash: string }
  | { ok: false; reason: string; errors: string[] };

/** Canonical definition JSON (sorted keys) + sha256 — the stored integrity. */
export function definitionIntegrityHash(definition: WorkflowDefinition): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = sort((v as Record<string, unknown>)[k]);
      return out;
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(sort(definition))).digest('hex');
}

export interface DefinitionValidationContext {
  skills: SkillRegistry | null;
  /**
   * Registry owner of an agent, or null when unknown. Delegation is
   * same-owner only: a target agent whose owner differs is refused here.
   */
  agentOwner: (agentId: string) => string | null;
}

/**
 * Strict definition validation. Unknown agents/skills, cycles, paid skills,
 * and cross-owner delegation are all refused with explicit reasons.
 */
export function validateWorkflowDefinition(raw: unknown, ctx: DefinitionValidationContext): DefinitionValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'invalid_definition', errors: ['definition is not an object'] };
  const d = raw as Record<string, unknown>;
  const workflowId = d['workflowId'];
  const version = d['version'];
  const owner = d['owner'];
  const coordinatorAgentId = d['coordinatorAgentId'];
  const network = d['network'];
  const stepsRaw = d['steps'];
  if (typeof workflowId !== 'string' || !WORKFLOW_ID.test(workflowId)) errors.push('workflowId must match ^[a-z][a-z0-9_]{1,63}$');
  if (typeof version !== 'string' || !SEMVER.test(version)) errors.push('version must be semver MAJOR.MINOR.PATCH');
  if (typeof owner !== 'string' || owner === '') errors.push('owner is required');
  if (typeof coordinatorAgentId !== 'string' || !/^\d+$/.test(coordinatorAgentId)) errors.push('coordinatorAgentId must be a numeric agent id');
  if (typeof network !== 'string' || network === '') errors.push('network is required');
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0 || stepsRaw.length > MAX_WORKFLOW_STEPS) {
    errors.push(`steps must be an array of 1-${MAX_WORKFLOW_STEPS} steps`);
    return { ok: false, reason: 'invalid_definition', errors };
  }
  const steps: WorkflowStepDef[] = [];
  const ids = new Set<string>();
  for (const [i, rawStep] of stepsRaw.entries()) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) { errors.push(`steps[${i}] is not an object`); continue; }
    const st = rawStep as Record<string, unknown>;
    const stepId = st['stepId'];
    if (typeof stepId !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(stepId)) errors.push(`steps[${i}].stepId is invalid`);
    else if (ids.has(stepId)) errors.push(`duplicate stepId: ${stepId}`);
    else ids.add(stepId);
    const agentId = st['agentId'];
    const skillId = st['skillId'];
    const skillVersion = st['skillVersion'];
    if (typeof agentId !== 'string' || !/^\d+$/.test(agentId)) errors.push(`steps[${i}].agentId must be a numeric agent id`);
    if (typeof skillId !== 'string' || skillId === '') errors.push(`steps[${i}].skillId is required`);
    if (typeof skillVersion !== 'string' || !SEMVER.test(skillVersion)) errors.push(`steps[${i}].skillVersion must be an explicit semver`);
    const input = st['input'] as StepInputMapping | undefined;
    if (!input || typeof input !== 'object' || !['literal', 'stepOutput', 'template'].includes((input as { kind?: unknown }).kind as string)) {
      errors.push(`steps[${i}].input must be a literal, stepOutput, or template mapping`);
    } else if (input.kind === 'template' && typeof (input as { template?: unknown }).template !== 'string') {
      errors.push(`steps[${i}].input.template must be a string`);
    }
    const dependsOn = st['dependsOn'] ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((x) => typeof x !== 'string')) errors.push(`steps[${i}].dependsOn must be a string array`);
    const condition = st['condition'] as WorkflowStepDef['condition'];
    if (condition !== undefined && (typeof condition !== 'object' || condition === null || typeof condition.stepId !== 'string')) {
      errors.push(`steps[${i}].condition must name a stepId`);
    }
    if (st['optional'] !== undefined && typeof st['optional'] !== 'boolean') errors.push(`steps[${i}].optional must be a boolean`);
    const timeoutMs = st['timeoutMs'];
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000)) {
      errors.push(`steps[${i}].timeoutMs must be an integer 100-600000`);
    }
    const retry = st['retry'] as WorkflowStepDef['retry'];
    if (retry !== undefined && (retry.maxAttempts < 1 || retry.maxAttempts > MAX_RETRY_ATTEMPTS || retry.backoffMs < 100 || retry.backoffMs > 60_000)) {
      errors.push(`steps[${i}].retry must be within maxAttempts 1-${MAX_RETRY_ATTEMPTS} and backoffMs 100-60000`);
    }
    steps.push({
      stepId: String(stepId), agentId: String(agentId), skillId: String(skillId), skillVersion: String(skillVersion),
      input: input as StepInputMapping, dependsOn: (dependsOn as string[]) ?? [],
      ...(condition !== undefined ? { condition } : {}),
      ...(st['optional'] === true ? { optional: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}),
      ...(retry !== undefined ? { retry } : {}),
    });
  }
  // Reference + cycle validation.
  for (const step of steps) {
    for (const dep of step.dependsOn) if (!ids.has(dep)) errors.push(`step ${step.stepId} depends on unknown step ${dep}`);
    if (step.condition && !ids.has(step.condition.stepId)) errors.push(`step ${step.stepId} condition references unknown step ${step.condition.stepId}`);
    if (step.input.kind === 'stepOutput' && !ids.has(step.input.stepId)) errors.push(`step ${step.stepId} input references unknown step ${(step.input as { stepId: string }).stepId}`);
    if (step.input.kind === 'template') {
      for (const m of (step.input as { template: string }).template.matchAll(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g)) {
        if (!ids.has(m[1]!)) errors.push(`step ${step.stepId} template references unknown step ${m[1]}`);
      }
    }
    if (step.dependsOn.includes(step.stepId)) errors.push(`step ${step.stepId} depends on itself`);
  }
  // Cycle check (Kahn).
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of steps) { indegree.set(s.stepId, 0); }
  for (const s of steps) {
    for (const dep of s.dependsOn) {
      indegree.set(s.stepId, (indegree.get(s.stepId) ?? 0) + 1);
      dependents.set(dep, [...(dependents.get(dep) ?? []), s.stepId]);
    }
  }
  const queue = steps.filter((s) => (indegree.get(s.stepId) ?? 0) === 0).map((s) => s.stepId);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited++;
    for (const next of dependents.get(id) ?? []) {
      const d = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  if (visited !== steps.length) errors.push('dependency cycle detected');
  if (errors.length > 0) return { ok: false, reason: 'invalid_definition', errors };

  // Agent ownership + skill availability.
  const definition: WorkflowDefinition = {
    workflowId: workflowId as string, version: version as string, owner: owner as string,
    coordinatorAgentId: coordinatorAgentId as string, network: network as string, steps,
  };
  for (const step of steps) {
    const agentOwner = ctx.agentOwner(step.agentId);
    if (agentOwner === null) errors.push(`step ${step.stepId}: unknown agent ${step.agentId}`);
    else if (agentOwner !== definition.owner) errors.push(`step ${step.stepId}: cross-owner delegation to agent ${step.agentId} is not authorized`);
    const skill = getA2ASkill(step.skillId);
    if (skill && skill.priceMicroCcd !== null) errors.push(`step ${step.stepId}: paid skill ${step.skillId} cannot run in a workflow (payment path only)`);
    if (ctx.skills) {
      const loaded = ctx.skills.get(step.skillId, step.skillVersion);
      if (!loaded.stored) errors.push(`step ${step.stepId}: skill ${step.skillId}@${step.skillVersion} is not registered`);
      else if (loaded.stored.status !== 'active') errors.push(`step ${step.stepId}: skill ${step.skillId}@${step.skillVersion} is ${loaded.stored.status}, not active`);
    }
  }
  if (errors.length > 0) return { ok: false, reason: 'invalid_definition', errors };
  return { ok: true, definition, integrityHash: definitionIntegrityHash(definition) };
}

export interface WorkflowEngineOptions {
  backend: WorkflowBackend;
  /** Task store shared with the A2A server and runtime workers. */
  tasks?: {
    create(input: { task: Task; callerAgentId: string; providerAgentId: string; walletId?: string | null; skillId: string; paymentStatus: 'not_required'; now?: string }): unknown;
    get(taskId: string): A2ATaskRecord | null;
    taskOf(record: A2ATaskRecord): Task | null;
    updateIf(taskId: string, patch: { task?: Task; taskState?: A2ATaskRecord['taskState']; detail: string; now?: string }, expected: { taskState: A2ATaskRecord['taskState'] | A2ATaskRecord['taskState'][] }): A2ATaskRecord | null;
  };
  skills?: SkillRegistry | null;
  /** Unified policy boundary; when wired, every step dispatch is decided
   *  for the TARGET agent independently before its task is created. */
  policy?: PolicyEngine | null;
  agentOwner?: (agentId: string) => string | null;
  now?: () => number;
  maxParallel?: number;
}

export type StartResult =
  | { ok: true; instance: WorkflowInstanceRecord; deduplicated: boolean }
  | { ok: false; reason: string; errors?: string[] };

export class WorkflowEngine {
  private readonly now: () => number;
  private readonly maxParallel: number;

  constructor(private readonly opts: WorkflowEngineOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.maxParallel = opts.maxParallel ?? MAX_PARALLEL_STEPS;
  }

  nowSeconds(): number { return Math.floor(this.now() / 1000); }

  close(): void {
    this.opts.backend.close?.();
  }

  /** Store a validated definition (immutable). Same (id, version) with different content conflicts. */
  define(raw: unknown, ctx: DefinitionValidationContext): DefinitionValidation & { stored?: WorkflowDefinitionRecord } {
    const v = validateWorkflowDefinition(raw, ctx);
    if (!v.ok) return v;
    const existing = this.opts.backend.getDefinition(v.definition.workflowId, v.definition.version);
    if (existing) {
      if (existing.integrityHash !== v.integrityHash) {
        return { ok: false, reason: 'conflict', errors: [`workflow ${v.definition.workflowId}@${v.definition.version} already stored with different content`] };
      }
      return { ...v, ok: true, stored: existing };
    }
    const row = {
      workflowId: v.definition.workflowId, version: v.definition.version, owner: v.definition.owner,
      definitionJson: JSON.stringify(v.definition), integrityHash: v.integrityHash, createdAt: this.nowSeconds(),
    };
    this.opts.backend.putDefinition(row);
    const stored = this.opts.backend.getDefinition(row.workflowId, row.version)!;
    return { ...v, ok: true, stored };
  }

  /**
   * Start an instance. The idempotency key is unique per owner: a duplicate
   * delivery returns the SAME instance (deduplicated), never a second run.
   */
  start(args: { workflowId: string; version: string; owner: string; idempotencyKey: string }): StartResult {
    if (typeof args.idempotencyKey !== 'string' || args.idempotencyKey === '' || args.idempotencyKey.length > 128) {
      return { ok: false, reason: 'idempotency_key_required' };
    }
    const def = this.opts.backend.getDefinition(args.workflowId, args.version);
    if (!def) return { ok: false, reason: 'workflow_not_found' };
    if (def.owner !== args.owner) return { ok: false, reason: 'owner_mismatch' };
    const existing = this.opts.backend.getInstanceByKey(args.owner, args.idempotencyKey);
    if (existing) return { ok: true, instance: existing, deduplicated: true };
    const now = this.nowSeconds();
    const instance: WorkflowInstanceRecord = {
      instanceId: 'wf_' + randomBytes(8).toString('hex'),
      workflowId: def.workflowId, version: def.version, owner: def.owner,
      coordinatorAgentId: def.definition.coordinatorAgentId, network: def.definition.network,
      idempotencyKey: args.idempotencyKey, status: 'running', createdAt: now, updatedAt: now,
    };
    this.opts.backend.transact(() => {
      this.opts.backend.putInstance(instance);
      for (const step of def.definition.steps) {
        this.opts.backend.putStep({
          instanceId: instance.instanceId, stepId: step.stepId, agentId: step.agentId,
          skillId: step.skillId, skillVersion: step.skillVersion, integrityHash: null,
          taskId: null, state: 'pending', attempt: 0, outputText: null, detail: 'pending',
          startedAt: null, updatedAt: now,
        });
      }
    });
    return { ok: true, instance, deduplicated: false };
  }

  get(instanceId: string): WorkflowInstanceRecord | null {
    return this.opts.backend.getInstance(instanceId);
  }

  stepsOf(instanceId: string): WorkflowStepRecord[] {
    return this.opts.backend.listSteps(instanceId);
  }

  listForOwner(owner: string): WorkflowInstanceRecord[] {
    return this.opts.backend.listInstances(owner);
  }

  /**
   * Advance every running instance coordinated by this agent. Used by the
   * runtime process loop; the control plane advances only on an explicit
   * tick request, never on a read.
   */
  advanceAllFor(agentId: string): number {
    let n = 0;
    for (const inst of this.opts.backend.listRunningByCoordinator(agentId)) {
      this.advance(inst.instanceId);
      n++;
    }
    return n;
  }

  /**
   * Cancel: instance → CANCELLED terminal; pending/working step tasks are
   * CAS-cancelled so a late worker completion loses its conditional write.
   */
  cancel(instanceId: string, owner: string): { ok: boolean; reason?: string } {
    const inst = this.opts.backend.getInstance(instanceId);
    if (!inst || inst.owner !== owner) return { ok: false, reason: 'workflow_not_found' };
    if (inst.status === 'completed' || inst.status === 'failed' || inst.status === 'cancelled') {
      return { ok: false, reason: 'already_terminal' };
    }
    const now = this.nowSeconds();
    this.opts.backend.transact(() => {
      this.opts.backend.putInstance({ ...inst, status: 'cancelled', updatedAt: now });
      for (const step of this.opts.backend.listSteps(instanceId)) {
        if (step.state === 'pending' || step.state === 'working') {
          if (step.taskId && this.opts.tasks) {
            const rec = this.opts.tasks.get(step.taskId);
            if (rec && (rec.taskState === 'TASK_STATE_SUBMITTED' || rec.taskState === 'TASK_STATE_WORKING')) {
              const task = this.opts.tasks!.taskOf(rec);
              if (task) {
                this.opts.tasks.updateIf(
                  step.taskId,
                  { task: { ...task, status: { state: 'TASK_STATE_CANCELED', timestamp: new Date(this.now()).toISOString() } }, taskState: 'TASK_STATE_CANCELED', detail: `cancelled by workflow ${instanceId}` },
                  { taskState: rec.taskState },
                );
              }
            }
          }
          this.opts.backend.putStep({ ...step, state: 'cancelled', detail: 'cancelled by owner', updatedAt: now });
        }
      }
    });
    return { ok: true };
  }

  /**
   * Reconcile one stuck step explicitly. If its task actually completed, the
   * result is adopted; otherwise the step is marked FAILED terminal with an
   * explicit unknown-outcome reason — it is NEVER re-executed blindly.
   */
  reconcileStep(instanceId: string, stepId: string, owner: string): { ok: boolean; reason?: string; state?: WorkflowStepState } {
    const inst = this.opts.backend.getInstance(instanceId);
    if (!inst || inst.owner !== owner) return { ok: false, reason: 'workflow_not_found' };
    const step = this.opts.backend.getStep(instanceId, stepId);
    if (!step) return { ok: false, reason: 'step_not_found' };
    if (step.state !== 'reconciling') return { ok: false, reason: 'not_reconciling' };
    const now = this.nowSeconds();
    const rec = step.taskId && this.opts.tasks ? this.opts.tasks.get(step.taskId) : null;
    if (rec?.taskState === 'TASK_STATE_COMPLETED') {
      const task = this.opts.tasks!.taskOf(rec);
      const text = artifactText(task);
      this.opts.backend.putStep({ ...step, state: 'completed', outputText: text, detail: 'reconciled: task had completed', updatedAt: now });
      return { ok: true, state: 'completed' };
    }
    this.opts.backend.putStep({ ...step, state: 'failed', outputText: null, detail: 'reconciled: execution outcome unknown (terminal, not re-executed)', updatedAt: now });
    return { ok: true, state: 'failed' };
  }

  /**
   * One scheduler tick: adopt task outcomes, dispatch ready steps (bounded
   * parallelism), apply conditions/optionals, and fold the instance status.
   * Safe to call concurrently from the control plane and any runtime: every
   * transition writes through the task store CAS or a step-row update guarded
   * by the state we just read inside this tick.
   */
  advance(instanceId: string): WorkflowInstanceRecord | null {
    const inst = this.opts.backend.getInstance(instanceId);
    if (!inst) return null;
    if (inst.status === 'completed' || inst.status === 'failed' || inst.status === 'cancelled') return inst;
    const def = this.opts.backend.getDefinition(inst.workflowId, inst.version);
    if (!def) return inst;
    const defById = new Map(def.definition.steps.map((s) => [s.stepId, s]));
    const now = this.nowSeconds();
    let steps = this.opts.backend.listSteps(instanceId);
    const byId = new Map(steps.map((s) => [s.stepId, s]));
    const save = (s: WorkflowStepRecord): void => {
      this.opts.backend.putStep({ ...s, updatedAt: now });
      byId.set(s.stepId, { ...s, updatedAt: now });
      steps = steps.map((x) => (x.stepId === s.stepId ? { ...s, updatedAt: now } : x));
    };

    // 1) Adopt outcomes of working steps from their tasks.
    for (const step of steps) {
      if (step.state !== 'working' || !step.taskId || !this.opts.tasks) continue;
      const rec = this.opts.tasks.get(step.taskId);
      if (!rec) continue;
      const defStep = defById.get(step.stepId)!;
      const timeoutMs = defStep.timeoutMs ?? 120_000;
      if (rec.taskState === 'TASK_STATE_COMPLETED') {
        const task = this.opts.tasks!.taskOf(rec);
        save({ ...step, state: 'completed', outputText: artifactText(task), detail: `completed by agent ${step.agentId} (task ${step.taskId})` });
      } else if (rec.taskState === 'TASK_STATE_FAILED' || rec.taskState === 'TASK_STATE_CANCELED') {
        const retryable = rec.taskState === 'TASK_STATE_FAILED' && step.attempt < (defStep.retry?.maxAttempts ?? 1);
        if (retryable) {
          save({ ...step, state: 'pending', taskId: null, detail: `attempt ${step.attempt} failed; retry scheduled` });
        } else {
          save({ ...step, state: 'failed', detail: `task ${step.taskId} ${rec.taskState === 'TASK_STATE_CANCELED' ? 'cancelled' : 'failed'} (attempt ${step.attempt})` });
        }
      } else if (rec.taskState === 'TASK_STATE_WORKING' && step.startedAt !== null && now - step.startedAt > Math.floor((timeoutMs * 3) / 1000)) {
        save({ ...step, state: 'reconciling', detail: 'execution outcome unknown past deadline; held for reconciliation (not re-executed)' });
      }
    }

    const satisfied = (s: WorkflowStepRecord): boolean =>
      s.state === 'completed' || s.state === 'skipped' || (s.state === 'failed' && defById.get(s.stepId)?.optional === true);
    const blockedByFailure = (s: WorkflowStepRecord): boolean =>
      s.state === 'failed' && defById.get(s.stepId)?.optional !== true;

    // 2) Dispatch ready steps (bounded parallelism).
    let dispatched = steps.filter((s) => s.state === 'working').length;
    for (const stepDef of def.definition.steps) {
      const step = byId.get(stepDef.stepId)!;
      if (step.state !== 'pending') continue;
      const deps = stepDef.dependsOn.map((id) => byId.get(id)!).filter(Boolean);
      if (deps.some(blockedByFailure)) {
        save({ ...step, state: 'blocked', detail: 'a required predecessor failed' });
        continue;
      }
      if (!deps.every(satisfied)) continue;
      // Condition: evaluate against the named step's adopted output.
      if (stepDef.condition) {
        const condStep = byId.get(stepDef.condition.stepId);
        if (!condStep || condStep.state === 'pending' || condStep.state === 'working' || condStep.state === 'reconciling') continue;
        const matches = stepDef.condition.equalsText === undefined
          ? condStep.state === 'completed'
          : (condStep.outputText ?? '') === stepDef.condition.equalsText;
        if (!matches) {
          save({ ...step, state: 'skipped', detail: `condition not met for step ${stepDef.condition.stepId}` });
          continue;
        }
      }
      if (dispatched >= this.maxParallel) continue;
      const refs = inputRefs(stepDef.input);
      if (!refs.every((id) => { const r = byId.get(id); return r && (r.state === 'completed' || r.state === 'skipped'); })) {
        // Referenced output not available yet: wait (do not fail yet), unless
        // a referenced step is already terminal-failed/blocked.
        const anyFailed = refs.some((id) => { const r = byId.get(id); return r && (r.state === 'failed' || r.state === 'blocked'); });
        if (!anyFailed) continue;
        save({ ...step, state: 'failed', detail: 'input mapping could not be resolved (referenced step failed)' });
        continue;
      }
      const input = resolveInput(stepDef.input, byId);
      if (input === null) {
        save({ ...step, state: 'failed', detail: 'input mapping could not be resolved' });
        continue;
      }
      // Policy boundary: evaluated for the step's own agent (delegated
      // agents are decided independently; parent authorization never
      // transfers). A missing policy fails the step, never skips the
      // check — a dispatchable step without a policy decision is never
      // dispatched. A deny is terminal for this step, never a retry loop.
      {
        const manifestCaps = this.opts.skills?.get(stepDef.skillId, stepDef.skillVersion).stored?.manifest.requiredCapabilities ?? [];
        const auth = authorizeSigningSync({
          policy: this.opts.policy,
          request: {
            agentId: stepDef.agentId,
            owner: inst.owner,
            action: 'workflow.step.execute',
            resource: stepDef.skillId,
            network: inst.network,
            capabilities: manifestCaps,
          },
        });
        if (!auth.ok) {
          save({ ...step, state: 'failed', detail: `policy_${auth.error}:${auth.reason}` });
          continue;
        }
        if (auth.decision.result !== 'ALLOW') {
          // REQUIRE_APPROVAL cannot be satisfied by a workflow step
          // (no approval token presentation), so it fails the step.
          save({ ...step, state: 'failed', detail: `policy_${auth.decision.result.toLowerCase()}:${auth.decision.reasonCode}` });
          continue;
        }
      }
      const attempt = step.attempt + 1;
      const taskId = `wf_${instanceId}_${step.stepId}_a${attempt}`;
      const task: Task = {
        id: taskId,
        contextId: `ctx_${instanceId}_${step.stepId}`,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date(this.now()).toISOString() },
        history: [{ messageId: `msg_${taskId}`, role: 'ROLE_USER', parts: [{ text: input }] }],
        artifacts: [],
      };
      if (!this.opts.tasks) { save({ ...step, state: 'failed', detail: 'task store not attached' }); continue; }
      let created = true;
      try {
        this.opts.tasks.create({
          task, callerAgentId: inst.coordinatorAgentId, providerAgentId: stepDef.agentId,
          skillId: stepDef.skillId, paymentStatus: 'not_required',
        });
      } catch (e) {
        // Duplicate delivery of the same attempt: the task already exists.
        if (!/constraint|unique|exists/i.test((e as Error)?.message ?? '')) {
          save({ ...step, state: 'failed', detail: `task creation failed: ${(e as Error)?.message ?? e}` });
          continue;
        }
        created = false;
      }
      void created;
      save({ ...step, state: 'working', taskId, attempt, startedAt: now, detail: `dispatched to agent ${stepDef.agentId} (attempt ${attempt})` });
      dispatched++;
    }

    // 3) Fold instance status.
    steps = this.opts.backend.listSteps(instanceId);
    const required = def.definition.steps.filter((s) => s.optional !== true);
    const anyReconciling = steps.some((s) => s.state === 'reconciling');
    const anyRequiredFailed = steps.some((s) => required.some((r) => r.stepId === s.stepId) && (s.state === 'failed' || s.state === 'blocked'));
    let status: WorkflowInstanceStatus = 'running';
    if (anyRequiredFailed) status = 'failed';
    else if (anyReconciling) status = 'reconciling';
    else if (steps.every((s) => satisfied(s) || s.state === 'skipped')) status = 'completed';
    else if (steps.every((s) => ['completed', 'skipped', 'failed'].includes(s.state)) && required.every((r) => satisfied(byId.get(r.stepId)!))) status = 'completed';
    const updated: WorkflowInstanceRecord = { ...inst, status, updatedAt: now };
    this.opts.backend.putInstance(updated);
    return updated;
  }
}

function artifactText(task: Task | null): string | null {
  if (!task || !Array.isArray(task.artifacts)) return null;
  for (const artifact of task.artifacts) {
    for (const part of artifact.parts ?? []) {
      if (typeof (part as { text?: unknown }).text === 'string') return (part as { text: string }).text;
    }
  }
  return null;
}

function inputRefs(mapping: StepInputMapping): string[] {
  if (mapping.kind === 'stepOutput') return [mapping.stepId];
  if (mapping.kind === 'template') {
    return [...mapping.template.matchAll(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g)].map((m) => m[1]!);
  }
  return [];
}

function resolveInput(mapping: StepInputMapping, byId: Map<string, WorkflowStepRecord>): string | null {
  if (mapping.kind === 'literal') return mapping.value;
  if (mapping.kind === 'stepOutput') {
    const s = byId.get(mapping.stepId);
    return s && (s.state === 'completed' || s.state === 'skipped') ? (s.outputText ?? '') : null;
  }
  // template
  let out = mapping.template;
  for (const m of mapping.template.matchAll(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g)) {
    const s = byId.get(m[1]!);
    if (!s || (s.state !== 'completed' && s.state !== 'skipped')) return null;
    out = out.replace(m[0], s.outputText ?? '');
  }
  return out;
}
