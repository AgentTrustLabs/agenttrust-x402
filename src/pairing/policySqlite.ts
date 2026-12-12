/**
 * SQLite backend for the unified policy store (shared state DB).
 *
 * Policies are immutable per (policy_id, version); decisions are append-only.
 * Rows are never deleted, so revocations keep their history for audit.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type { PolicyBackend, PolicyDecision, PolicyStoreRow } from './policyEngine.js';

export class SqlitePolicyBackend implements PolicyBackend {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  putPolicy(row: PolicyStoreRow): void {
    this.db
      .prepare(
        `INSERT INTO policies (policy_id, version, owner, agent_id, action, policy_json, integrity_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(policy_id, version) DO NOTHING`,
      )
      .run(row.policyId, row.version, row.owner, row.agentId, row.action, row.policyJson, row.integrityHash, row.status, row.createdAt);
  }

  getPolicy(policyId: string, version: string): PolicyStoreRow | null {
    const r = this.db.prepare('SELECT * FROM policies WHERE policy_id = ? AND version = ?').get(policyId, version) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      policyId: String(r['policy_id']), version: String(r['version']), owner: String(r['owner']),
      agentId: String(r['agent_id']), action: String(r['action']), policyJson: String(r['policy_json']),
      integrityHash: String(r['integrity_hash']), status: r['status'] as PolicyStoreRow['status'],
      createdAt: Number(r['created_at']),
    };
  }

  findPolicy(owner: string, agentId: string, action: string, resource: string): PolicyStoreRow[] {
    // resource lives inside the JSON document; filter in SQL on the addressable
    // columns first, then on the document, so only this agent's rows are parsed.
    const rows = this.db
      .prepare('SELECT * FROM policies WHERE owner = ? AND agent_id = ? AND action = ?')
      .all(owner, agentId, action) as Record<string, unknown>[];
    return rows
      .map((r) => ({
        policyId: String(r['policy_id']), version: String(r['version']), owner: String(r['owner']),
        agentId: String(r['agent_id']), action: String(r['action']), policyJson: String(r['policy_json']),
        integrityHash: String(r['integrity_hash']), status: r['status'] as PolicyStoreRow['status'],
        createdAt: Number(r['created_at']),
      }))
      .filter((r) => {
        try { return (JSON.parse(r.policyJson) as { resource?: unknown }).resource === resource; } catch { return false; }
      })
      .sort((a, b) => {
        const pa = a.version.split('.').map(Number);
        const pb = b.version.split('.').map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pb[i] ?? 0) - (pa[i] ?? 0);
          if (d !== 0) return d;
        }
        return 0;
      });
  }

  listPolicies(owner: string): PolicyStoreRow[] {
    const rows = this.db.prepare('SELECT * FROM policies WHERE owner = ? ORDER BY policy_id, version').all(owner) as Record<string, unknown>[];
    return rows.map((r) => ({
      policyId: String(r['policy_id']), version: String(r['version']), owner: String(r['owner']),
      agentId: String(r['agent_id']), action: String(r['action']), policyJson: String(r['policy_json']),
      integrityHash: String(r['integrity_hash']), status: r['status'] as PolicyStoreRow['status'],
      createdAt: Number(r['created_at']),
    }));
  }

  putDecision(d: PolicyDecision, owner: string): void {
    this.db
      .prepare(
        `INSERT INTO policy_decisions (decision_id, owner, agent_id, runtime_id, action, resource, network, amount_micro_ccd, recipient, result, reason_code, policy_id, policy_version, approval_id, digest, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(decision_id) DO NOTHING`,
      )
      .run(d.decisionId, owner, d.agentId, d.runtimeId, d.action, d.resource, d.network, d.amountMicroCcd, d.recipient, d.result, d.reasonCode, d.policyId, d.policyVersion, d.approvalId, d.digest, d.decidedAt);
  }

  listDecisionsSince(owner: string, sinceSeconds: number): PolicyDecision[] {
    const rows = this.db
      .prepare('SELECT * FROM policy_decisions WHERE owner = ? AND decided_at >= ? ORDER BY decided_at DESC, rowid DESC')
      .all(owner, sinceSeconds) as Record<string, unknown>[];
    return rows.map((r) => ({
      decisionId: String(r['decision_id']), result: r['result'] as PolicyDecision['result'],
      policyId: r['policy_id'] === null ? null : String(r['policy_id']),
      policyVersion: r['policy_version'] === null ? null : String(r['policy_version']),
      agentId: String(r['agent_id']), runtimeId: r['runtime_id'] === null ? null : String(r['runtime_id']),
      action: String(r['action']) as PolicyDecision['action'], resource: String(r['resource']),
      network: String(r['network']), amountMicroCcd: r['amount_micro_ccd'] === null ? null : String(r['amount_micro_ccd']),
      recipient: r['recipient'] === null ? null : String(r['recipient']),
      reasonCode: String(r['reason_code']), approvalId: r['approval_id'] === null ? null : String(r['approval_id']),
      decidedAt: Number(r['decided_at']), digest: String(r['digest']),
    }));
  }

  listDecisions(owner: string, limit: number): PolicyDecision[] {
    const rows = this.db.prepare('SELECT * FROM policy_decisions WHERE owner = ? ORDER BY decided_at DESC, rowid DESC LIMIT ?').all(owner, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      decisionId: String(r['decision_id']), result: r['result'] as PolicyDecision['result'],
      policyId: r['policy_id'] === null ? null : String(r['policy_id']),
      policyVersion: r['policy_version'] === null ? null : String(r['policy_version']),
      agentId: String(r['agent_id']), runtimeId: r['runtime_id'] === null ? null : String(r['runtime_id']),
      action: String(r['action']) as PolicyDecision['action'], resource: String(r['resource']),
      network: String(r['network']), amountMicroCcd: r['amount_micro_ccd'] === null ? null : String(r['amount_micro_ccd']),
      recipient: r['recipient'] === null ? null : String(r['recipient']),
      reasonCode: String(r['reason_code']), approvalId: r['approval_id'] === null ? null : String(r['approval_id']),
      decidedAt: Number(r['decided_at']), digest: String(r['digest']),
    }));
  }
}
