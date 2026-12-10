/**
 * Runtime task execution (independent worker).
 *
 * The runtime process claims A2A tasks addressed to ITS agent from the
 * durable task store and executes them independently of the website and the
 * browser. With a skills registry and sandbox wired (the runtime process
 * always does), the full path is:
 *
 *   1. claim the task (compare-and-swap SUBMITTED → WORKING, one writer)
 *   2. select the skill version explicitly (highest ACTIVE version, pinned)
 *   3. load + re-validate the manifest (integrity hash recomputed)
 *   4. authorize for THIS agent (live grant, capability check)
 *   5. run the skill in the sandbox (separate process, no network, limited fs)
 *   6. validate the output shape
 *   7. persist the artifact + execution metadata (skill id, version, hash)
 *   8. move the task to COMPLETED only on real success; any sandbox failure
 *      leaves FAILED with the reason.
 *
 * Boundaries:
 *   - Only FREE skills (paymentStatus 'not_required') run here. Paid tasks
 *     stay with the A2A payment path, which owns x402 verify/settle, the
 *     independent chain check and the wallet signing boundary.
 *   - The worker holds no wallet key and never signs.
 *   - Claiming is a CAS, so two runtime instances can never execute one task
 *     twice; cancel wins the completion race (conditional writes).
 */
import type { A2ATaskRecord } from '../a2a/taskStore.js';
import { getA2ASkill } from '../a2a/skills.js';
import { a2aTimestamp, type Artifact, type Task } from '../a2a/types.js';
import type { SkillRegistry } from './skillRegistry.js';
import type { SkillSandbox } from './skillSandbox.js';
import type { PolicyEngine } from './policyEngine.js';
import { authorizeSigning } from './signingBoundary.js';

/** The subset of A2ATaskStore the worker needs (structurally satisfied by it). */
export interface RuntimeTaskStore {
  list(opts: { providerAgentId?: string; taskState?: 'TASK_STATE_SUBMITTED'; limit?: number }): { records: A2ATaskRecord[] };
  updateIf(
    taskId: string,
    patch: {
      task?: Task;
      taskState?: 'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED';
      detail: string;
      now?: string;
    },
    expected: { taskState: 'TASK_STATE_SUBMITTED' | 'TASK_STATE_WORKING' },
  ): A2ATaskRecord | null;
  get(taskId: string): A2ATaskRecord | null;
}

export interface RuntimeWorkerOptions {
  agentId: string;
  runtimeId: string;
  tasks: RuntimeTaskStore;
  now?: () => number;
  /** Seconds between polls when no work is available. */
  idleSeconds?: number;
  /**
   * Skills registry + sandbox. When both are wired (the runtime process),
   * execution resolves a manifest version, checks the agent's grant,
   * re-verifies integrity, and runs the skill in the sandbox. When absent,
   * the worker falls back to in-process execution for the A2A server's
   * legacy path only.
   */
  skills?: SkillRegistry;
  sandbox?: SkillSandbox;
  /** Capabilities this runtime provides when executing sandboxed skills. */
  providedCapabilities?: string[];
  /**
   * Unified policy engine. When wired, every registered-skill execution is
   * decided by the policy boundary BEFORE the sandbox runs (the registry
   * authorization becomes the decision's domain check).
   */
  policy?: PolicyEngine;
  /**
   * Fail-closed composition switch: when true, registered-skill execution
   * without a wired policy engine is refused (never legacy in-process).
   * The runtime process always sets this; unit compositions may leave it off.
   */
  requirePolicy?: boolean;
  /** Owner account the policy decisions are scoped to (required with policy). */
  policyOwner?: string;
  /** CAIP-2 network id the decisions are evaluated against. */
  network?: string;
}

export type ExecutedTask = {
  taskId: string;
  skillId: string;
  /** Resolved manifest version (sandboxed path only). */
  skillVersion?: string;
  skillIntegrityHash?: string;
  outcome: 'completed' | 'failed' | 'skipped';
  reason?: string;
};

function inputTextOf(task: Task): string {
  const firstUser = (task.history ?? []).find((m) => m.role === 'ROLE_USER');
  if (!firstUser) return '';
  return firstUser.parts.filter((p) => typeof p.text === 'string').map((p) => p.text as string).join('');
}

export class RuntimeWorker {
  private readonly now: () => number;
  private readonly idleSeconds: number;

  constructor(private readonly opts: RuntimeWorkerOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.idleSeconds = opts.idleSeconds ?? 2;
  }

  get idleMs(): number {
    return this.idleSeconds * 1000;
  }

  /**
   * Claim and execute at most `max` free tasks for this agent. Returns one
   * entry per task considered; a task another process claimed is reported
   * `skipped` (never silently dropped).
   */
  async runOnce(max = 5): Promise<ExecutedTask[]> {
    const pending = this.opts.tasks.list({
      providerAgentId: this.opts.agentId,
      taskState: 'TASK_STATE_SUBMITTED',
      limit: max,
    }).records;
    const out: ExecutedTask[] = [];
    for (const record of pending) out.push(await this.executeOne(record));
    return out;
  }

  private async executeOne(record: A2ATaskRecord): Promise<ExecutedTask> {
    // Only free tasks: a paid task belongs to the payment path.
    if (record.paymentStatus !== 'not_required') {
      return { taskId: record.taskId, skillId: record.skillId, outcome: 'skipped', reason: 'payment_required_task_left_to_payment_path' };
    }
    const stored = this.opts.tasks.get(record.taskId);
    if (!stored) return { taskId: record.taskId, skillId: record.skillId, outcome: 'skipped', reason: 'task_gone' };
    let task: Task;
    try {
      task = JSON.parse(stored.taskJson) as Task;
    } catch {
      return { taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: 'unreadable_task_record' };
    }

    // Registry + authorization BEFORE claiming, so an unauthorized task is
    // refused without touching its state. With no registry wired, the
    // legacy in-process path applies (A2A server only).
    if (this.opts.requirePolicy && !this.opts.policy) {
      return { taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: 'policy_required' };
    }
    const registry = this.opts.skills;
    const sandbox = this.opts.sandbox;
    let version: string | undefined;
    let integrityHash: string | undefined;
    if (registry) {
      const versions = registry.activeVersions(record.skillId);
      if (versions.length === 0) {
        return { taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: 'skill_not_available' };
      }
      version = versions[0]!;
      if (this.opts.policy) {
        // Unified policy boundary: the registry authorization runs as the
        // decision's domain check, so a registry refusal still wins.
        const auth = await authorizeSigning({
          policy: this.opts.policy,
          request: {
            agentId: this.opts.agentId,
            runtimeId: this.opts.runtimeId,
            owner: this.opts.policyOwner ?? '',
            action: 'skill.invoke',
            resource: record.skillId,
            network: this.opts.network ?? '',
            capabilities: this.opts.providedCapabilities ?? [],
            domainCheck: () => {
              const r = registry.authorizeExecution(this.opts.agentId, record.skillId, version!, this.opts.providedCapabilities ?? []);
              return r.ok ? { ok: true } : { ok: false, reason: r.reason };
            },
          },
        });
        if (!auth.ok) {
          return { taskId: record.taskId, skillId: record.skillId, skillVersion: version, outcome: 'failed', reason: `policy_deny:${auth.reason}` };
        }
        if (auth.decision.result !== 'ALLOW') {
          return { taskId: record.taskId, skillId: record.skillId, skillVersion: version, outcome: 'failed', reason: `policy_deny:${auth.decision.reasonCode}` };
        }
        integrityHash = registry.get(record.skillId, version).stored?.integrityHash;
      } else {
        const auth = registry.authorizeExecution(this.opts.agentId, record.skillId, version, this.opts.providedCapabilities ?? []);
        if (!auth.ok) {
          return { taskId: record.taskId, skillId: record.skillId, skillVersion: version, outcome: 'failed', reason: `unauthorized:${auth.reason}` };
        }
        integrityHash = auth.integrityHash;
      }
    }

    // Claim: only the writer that moves SUBMITTED → WORKING executes.
    const claimed = this.opts.tasks.updateIf(
      record.taskId,
      {
        task: { ...task, status: { state: 'TASK_STATE_WORKING', timestamp: a2aTimestamp(this.now()) } },
        taskState: 'TASK_STATE_WORKING',
        detail: `claimed by runtime ${this.opts.runtimeId} for agent ${this.opts.agentId}${version ? ` skill ${record.skillId}@${version}` : ''}`,
      },
      { taskState: 'TASK_STATE_SUBMITTED' },
    );
    if (claimed === null) {
      return { taskId: record.taskId, skillId: record.skillId, outcome: 'skipped', reason: 'claimed_by_another_executor' };
    }

    let completed: Task | null = null;
    let failure: string | null = null;
    try {
      const input = inputTextOf(task);
      let result: { text: string; data: Record<string, unknown> } | null = null;
      if (registry && sandbox) {
        const loaded = registry.get(record.skillId, version!);
        if (!loaded.stored) {
          failure = `manifest_unavailable: ${loaded.reason}`;
        } else {
          const manifest = loaded.stored.manifest;
          const run = await sandbox.run(record.skillId, {
            skillId: record.skillId,
            input,
            limits: {
              timeoutMs: manifest.resourceLimits.timeoutMs,
              maxOutputBytes: manifest.resourceLimits.maxOutputBytes,
              maxConcurrency: manifest.resourceLimits.maxConcurrency,
              network: manifest.executionConstraints.network,
            },
          });
          if (!run.ok) {
            failure = `sandbox_${run.reason}: ${run.detail}`;
          } else {
            // Output validation: the artifact must carry text + an object data part.
            const out = run.output as { text?: unknown; data?: unknown } | null;
            if (!out || typeof out.text !== 'string' || !out.data || typeof out.data !== 'object' || Array.isArray(out.data)) {
              failure = 'invalid_skill_output';
            } else {
              result = { text: out.text, data: out.data as Record<string, unknown> };
            }
          }
        }
      } else {
        const skill = getA2ASkill(record.skillId);
        if (!skill) failure = 'skill_not_found';
        else result = skill.execute(input);
      }
      if (result !== null) {
        const artifact: Artifact = {
          artifactId: `art_${record.taskId}_${this.opts.runtimeId}`,
          parts: [{ text: result.text }, { data: result.data, mediaType: 'application/json' }],
          name: record.skillId,
          description: `executed by runtime ${this.opts.runtimeId}${version ? ` (skill ${record.skillId}@${version})` : ''}`,
        };
        completed = {
          ...task,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: a2aTimestamp(this.now()) },
          artifacts: [...(task.artifacts ?? []), artifact],
        };
      }
    } catch (e) {
      failure = (e as Error)?.message ?? 'skill_threw';
    }

    if (completed !== null) {
      // Conditional completion: a cancel that landed while the skill ran wins.
      const written = this.opts.tasks.updateIf(
        record.taskId,
        {
          task: completed,
          taskState: 'TASK_STATE_COMPLETED',
          detail: `skill ${record.skillId}${version ? `@${version}` : ''} completed by runtime ${this.opts.runtimeId}${integrityHash ? ` integrity=${integrityHash.slice(0, 12)}` : ''} (free)`,
        },
        { taskState: 'TASK_STATE_WORKING' },
      );
      return {
        taskId: record.taskId,
        skillId: record.skillId,
        ...(version ? { skillVersion: version } : {}),
        ...(integrityHash ? { skillIntegrityHash: integrityHash } : {}),
        outcome: written !== null ? 'completed' : 'skipped',
        ...(written === null ? { reason: 'state_changed_while_executing' } : {}),
      };
    }
    const failedTask: Task = {
      ...task,
      status: { state: 'TASK_STATE_FAILED', timestamp: a2aTimestamp(this.now()) },
    };
    this.opts.tasks.updateIf(
      record.taskId,
      { task: failedTask, taskState: 'TASK_STATE_FAILED', detail: `skill ${record.skillId} failed in runtime ${this.opts.runtimeId}: ${failure ?? 'unknown'}` },
      { taskState: 'TASK_STATE_WORKING' },
    );
    return { taskId: record.taskId, skillId: record.skillId, ...(version ? { skillVersion: version } : {}), outcome: 'failed', reason: failure ?? 'skill_threw' };
  }
}
