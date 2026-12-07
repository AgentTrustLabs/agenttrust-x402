/**
 * SQLite backend for the skills registry (same shared state DB as the other
 * pairing stores). Rows are never deleted: lifecycle changes are status flips.
 */
import { openStateDb } from './persistentState.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
  SkillRegistryBackend,
  SkillRow,
  SkillGrantRow,
  SkillStatus,
} from './skillRegistry.js';

function toSkill(row: Record<string, unknown>): SkillRow {
  return {
    skillId: String(row['skill_id']),
    version: String(row['version']),
    manifestJson: String(row['manifest_json']),
    integrityHash: String(row['integrity_hash']),
    status: row['status'] as SkillStatus,
    publisher: String(row['publisher']),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
  };
}

function toGrant(row: Record<string, unknown>): SkillGrantRow {
  return {
    agentId: String(row['agent_id']),
    skillId: String(row['skill_id']),
    version: String(row['version']),
    grantedBy: String(row['granted_by']),
    status: row['status'] === 'revoked' ? 'revoked' : 'active',
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    revokedAt: row['revoked_at'] === null ? null : Number(row['revoked_at']),
  };
}

export class SqliteSkillRegistryBackend implements SkillRegistryBackend {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = openStateDb(path);
  }

  close(): void {
    this.db.close();
  }

  putSkill(row: SkillRow): void {
    this.db
      .prepare(
        `INSERT INTO skill_manifests (skill_id, version, manifest_json, integrity_hash, status, publisher, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(skill_id, version) DO UPDATE SET
           manifest_json = excluded.manifest_json,
           integrity_hash = excluded.integrity_hash,
           status = excluded.status,
           publisher = excluded.publisher,
           updated_at = excluded.updated_at`,
      )
      .run(row.skillId, row.version, row.manifestJson, row.integrityHash, row.status, row.publisher, row.createdAt, row.updatedAt);
  }

  getSkill(skillId: string, version: string): SkillRow | undefined {
    const row = this.db.prepare('SELECT * FROM skill_manifests WHERE skill_id = ? AND version = ?').get(skillId, version) as Record<string, unknown> | undefined;
    return row ? toSkill(row) : undefined;
  }

  listSkills(): SkillRow[] {
    const rows = this.db.prepare('SELECT * FROM skill_manifests ORDER BY skill_id, version').all() as Record<string, unknown>[];
    return rows.map(toSkill);
  }

  setSkillStatus(skillId: string, version: string, status: SkillStatus, updatedAt: number): void {
    this.db.prepare('UPDATE skill_manifests SET status = ?, updated_at = ? WHERE skill_id = ? AND version = ?').run(status, updatedAt, skillId, version);
  }

  putGrant(row: SkillGrantRow): void {
    this.db
      .prepare(
        `INSERT INTO skill_grants (agent_id, skill_id, version, granted_by, status, created_at, updated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, skill_id, version) DO UPDATE SET
           granted_by = excluded.granted_by,
           status = excluded.status,
           updated_at = excluded.updated_at,
           revoked_at = excluded.revoked_at`,
      )
      .run(row.agentId, row.skillId, row.version, row.grantedBy, row.status, row.createdAt, row.updatedAt, row.revokedAt);
  }

  getGrant(agentId: string, skillId: string, version: string): SkillGrantRow | undefined {
    const row = this.db.prepare('SELECT * FROM skill_grants WHERE agent_id = ? AND skill_id = ? AND version = ?').get(agentId, skillId, version) as Record<string, unknown> | undefined;
    return row ? toGrant(row) : undefined;
  }

  listGrants(agentId: string): SkillGrantRow[] {
    const rows = this.db.prepare('SELECT * FROM skill_grants WHERE agent_id = ? ORDER BY skill_id, version').all(agentId) as Record<string, unknown>[];
    return rows.map(toGrant);
  }
}
