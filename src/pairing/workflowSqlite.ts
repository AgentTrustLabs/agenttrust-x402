/**
 * SQLite backend for workflows (shared state DB). Rows are never deleted;
 * definitions are immutable, instance/step rows carry the audit trail.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
  WorkflowBackend,
  WorkflowDefinition,
  WorkflowDefinitionRecord,
  WorkflowInstanceRecord,
  WorkflowStepRecord,
} from './workflowEngine.js';

function toInstance(row: Record<string, unknown>): WorkflowInstanceRecord {
  return {
    instanceId: String(row['instance_id']),
    workflowId: String(row['workflow_id']),
    version: String(row['version']),
    owner: String(row['owner']),
    coordinatorAgentId: String(row['coordinator_agent_id']),
    network: String(row['network']),
    idempotencyKey: String(row['idempotency_key']),
    status: row['status'] as WorkflowInstanceRecord['status'],
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
  };
}

function toStep(row: Record<string, unknown>): WorkflowStepRecord {
  return {
    instanceId: String(row['instance_id']),
    stepId: String(row['step_id']),
    agentId: String(row['agent_id']),
    skillId: String(row['skill_id']),
    skillVersion: String(row['skill_version']),
    integrityHash: row['integrity_hash'] === null ? null : String(row['integrity_hash']),
    taskId: row['task_id'] === null ? null : String(row['task_id']),
    state: row['state'] as WorkflowStepRecord['state'],
    attempt: Number(row['attempt']),
    outputText: row['output_text'] === null ? null : String(row['output_text']),
    detail: String(row['detail'] ?? ''),
    startedAt: row['started_at'] === null ? null : Number(row['started_at']),
    updatedAt: Number(row['updated_at']),
  };
}

export class SqliteWorkflowBackend implements WorkflowBackend {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  transact<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      this.txDepth = 0;
      return out;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.txDepth = 0;
      throw e;
    }
  }

  putDefinition(row: { workflowId: string; version: string; owner: string; definitionJson: string; integrityHash: string; createdAt: number }): void {
    this.db
      .prepare(
        `INSERT INTO workflow_definitions (workflow_id, version, owner, definition_json, integrity_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id, version) DO NOTHING`,
      )
      .run(row.workflowId, row.version, row.owner, row.definitionJson, row.integrityHash, row.createdAt);
  }

  getDefinition(workflowId: string, version: string): WorkflowDefinitionRecord | null {
    const row = this.db.prepare('SELECT * FROM workflow_definitions WHERE workflow_id = ? AND version = ?').get(workflowId, version) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workflowId: String(row['workflow_id']),
      version: String(row['version']),
      owner: String(row['owner']),
      definition: JSON.parse(String(row['definition_json'])) as WorkflowDefinition,
      integrityHash: String(row['integrity_hash']),
      createdAt: Number(row['created_at']),
    };
  }

  putInstance(row: WorkflowInstanceRecord): void {
    this.db
      .prepare(
        `INSERT INTO workflow_instances (instance_id, workflow_id, version, owner, coordinator_agent_id, network, idempotency_key, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(row.instanceId, row.workflowId, row.version, row.owner, row.coordinatorAgentId, row.network, row.idempotencyKey, row.status, row.createdAt, row.updatedAt);
  }

  getInstance(instanceId: string): WorkflowInstanceRecord | null {
    const row = this.db.prepare('SELECT * FROM workflow_instances WHERE instance_id = ?').get(instanceId) as Record<string, unknown> | undefined;
    return row ? toInstance(row) : null;
  }

  getInstanceByKey(owner: string, idempotencyKey: string): WorkflowInstanceRecord | null {
    const row = this.db.prepare('SELECT * FROM workflow_instances WHERE owner = ? AND idempotency_key = ?').get(owner, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? toInstance(row) : null;
  }

  listInstances(owner: string): WorkflowInstanceRecord[] {
    const rows = this.db.prepare('SELECT * FROM workflow_instances WHERE owner = ? ORDER BY created_at DESC, instance_id').all(owner) as Record<string, unknown>[];
    return rows.map(toInstance);
  }

  listRunningByCoordinator(agentId: string): WorkflowInstanceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_instances WHERE coordinator_agent_id = ? AND status IN ('running', 'reconciling') ORDER BY created_at, instance_id")
      .all(agentId) as Record<string, unknown>[];
    return rows.map(toInstance);
  }

  putStep(row: WorkflowStepRecord): void {
    this.db
      .prepare(
        `INSERT INTO workflow_steps (instance_id, step_id, agent_id, skill_id, skill_version, integrity_hash, task_id, state, attempt, output_text, detail, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, step_id) DO UPDATE SET
           integrity_hash = excluded.integrity_hash,
           task_id = excluded.task_id,
           state = excluded.state,
           attempt = excluded.attempt,
           output_text = excluded.output_text,
           detail = excluded.detail,
           started_at = excluded.started_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.instanceId, row.stepId, row.agentId, row.skillId, row.skillVersion,
        row.integrityHash, row.taskId, row.state, row.attempt, row.outputText,
        row.detail, row.startedAt, row.updatedAt,
      );
  }

  listSteps(instanceId: string): WorkflowStepRecord[] {
    const rows = this.db.prepare('SELECT * FROM workflow_steps WHERE instance_id = ? ORDER BY step_id').all(instanceId) as Record<string, unknown>[];
    return rows.map(toStep);
  }

  getStep(instanceId: string, stepId: string): WorkflowStepRecord | null {
    const row = this.db.prepare('SELECT * FROM workflow_steps WHERE instance_id = ? AND step_id = ?').get(instanceId, stepId) as Record<string, unknown> | undefined;
    return row ? toStep(row) : null;
  }
}
