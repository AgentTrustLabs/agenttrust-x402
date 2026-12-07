/**
 * Runtime task execution (independent worker).
 *
 * The runtime process claims A2A tasks addressed to ITS agent from the
 * durable task store and executes them through the same skill implementations
 * the A2A server uses. Execution is independent of the website and the
 * browser: the worker only needs the state DB and its own runtime identity.
 *
 * Boundaries:
 *   - Claiming is a compare-and-swap (SUBMITTED → WORKING) inside one writer
 *     transaction, so two runtime instances (or a runtime and the A2A server)
 *     can never execute the same task twice.
 *   - Only FREE skills (paymentStatus 'not_required') are executed here. A
 *     paid task stays with the A2A payment path, which owns x402
 *     verify/settle, the independent chain check and the wallet signing
 *     boundary; the worker never marks a payment settled or finalized.
 *   - The executed task is written COMPLETED with the same task JSON shape
 *     the A2A server produces (artifact with text + JSON data part), so
 *     clients see one consistent record regardless of who executed it.
 *   - The worker holds no wallet key and never signs. Its identity
 *     (runtimeId/agentId) is recorded on the task event detail only.
 */
import type { A2ATaskRecord } from '../a2a/taskStore.js';
import { getA2ASkill } from '../a2a/skills.js';
import { a2aTimestamp, type Artifact, type Task } from '../a2a/types.js';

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
}

export type ExecutedTask = {
  taskId: string;
  skillId: string;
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
   * entry per task that was considered; a task another process claimed is
   * reported `skipped` (never silently dropped).
   */
  runOnce(max = 5): ExecutedTask[] {
    const pending = this.opts.tasks.list({
      providerAgentId: this.opts.agentId,
      taskState: 'TASK_STATE_SUBMITTED',
      limit: max,
    }).records;
    const out: ExecutedTask[] = [];
    for (const record of pending) {
      // Only free tasks: a paid task belongs to the payment path.
      if (record.paymentStatus !== 'not_required') {
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: 'skipped', reason: 'payment_required_task_left_to_payment_path' });
        continue;
      }
      const stored = this.opts.tasks.get(record.taskId);
      if (!stored) continue;
      let task: Task;
      try {
        task = JSON.parse(stored.taskJson) as Task;
      } catch {
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: 'unreadable_task_record' });
        continue;
      }
      const skill = getA2ASkill(record.skillId);
      if (!skill) {
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: 'skill_not_found' });
        continue;
      }
      // Claim: only the writer that moves SUBMITTED → WORKING executes.
      const claimed = this.opts.tasks.updateIf(
        record.taskId,
        {
          task: { ...task, status: { state: 'TASK_STATE_WORKING', timestamp: a2aTimestamp(this.now()) } },
          taskState: 'TASK_STATE_WORKING',
          detail: `claimed by runtime ${this.opts.runtimeId} for agent ${this.opts.agentId}`,
        },
        { taskState: 'TASK_STATE_SUBMITTED' },
      );
      if (claimed === null) {
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: 'skipped', reason: 'claimed_by_another_executor' });
        continue;
      }
      let completed: Task | null = null;
      let failure: string | null = null;
      try {
        const result = skill.execute(inputTextOf(task));
        const artifact: Artifact = {
          artifactId: `art_${record.taskId}_${this.opts.runtimeId}`,
          parts: [{ text: result.text }, { data: result.data, mediaType: 'application/json' }],
          name: skill.name,
          description: skill.description,
        };
        completed = {
          ...task,
          status: { state: 'TASK_STATE_COMPLETED', timestamp: a2aTimestamp(this.now()) },
          artifacts: [artifact],
        };
      } catch (e) {
        failure = (e as Error)?.message ?? 'skill_threw';
      }
      if (completed !== null) {
        // Conditional completion: a cancel that landed while the skill ran wins.
        const written = this.opts.tasks.updateIf(
          record.taskId,
          { task: completed, taskState: 'TASK_STATE_COMPLETED', detail: `skill ${record.skillId} completed by runtime ${this.opts.runtimeId} (free)` },
          { taskState: 'TASK_STATE_WORKING' },
        );
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: written !== null ? 'completed' : 'skipped', ...(written === null ? { reason: 'state_changed_while_executing' } : {}) });
      } else {
        const failedTask: Task = {
          ...task,
          status: { state: 'TASK_STATE_FAILED', timestamp: a2aTimestamp(this.now()) },
        };
        this.opts.tasks.updateIf(
          record.taskId,
          { task: failedTask, taskState: 'TASK_STATE_FAILED', detail: `skill ${record.skillId} failed in runtime ${this.opts.runtimeId}: ${failure ?? 'unknown'}` },
          { taskState: 'TASK_STATE_WORKING' },
        );
        out.push({ taskId: record.taskId, skillId: record.skillId, outcome: 'failed', reason: failure ?? 'skill_threw' });
      }
    }
    return out;
  }
}
