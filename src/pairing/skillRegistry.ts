/**
 * Skills registry: manifest validation, versioning, integrity, lifecycle.
 *
 * A skill is described by a strict manifest. The registry stores every
 * (skill_id, version) exactly once with a SHA-256 integrity hash over the
 * canonical manifest JSON, so a manifest cannot be swapped under a version.
 *
 * Security properties:
 *   - Unknown fields are rejected: a typo like `requirdCapabilities` must
 *     never silently drop a capability requirement.
 *   - The lifecycle is a closed set; only `active` is executable, and
 *     discovery never offers a non-executable skill as runnable.
 *   - Version selection is explicit (the caller names the version); there is
 *     no "latest" resolution that could change between two runs.
 *   - Metadata (what a skill IS) is separate from authorization (whether an
 *     agent MAY run it) — the latter is a per-agent grant checked at
 *     execution time, never inferred from discovery.
 *   - Publisher identity is recorded, and a manifest's trust level is
 *     `internal` only for the built-in deterministic skills. External
 *     publishers are untrusted until an operator grants them.
 */
import { createHash } from 'node:crypto';

export const SKILL_RISK_LEVELS = ['low', 'medium', 'high'] as const;
export const SKILL_STATUSES = ['draft', 'validated', 'active', 'disabled', 'revoked'] as const;
export type SkillRisk = (typeof SKILL_RISK_LEVELS)[number];
export type SkillStatus = (typeof SKILL_STATUSES)[number];

export interface SkillResourceLimits {
  /** Hard wall-clock limit for one execution, milliseconds. */
  timeoutMs: number;
  /** Max bytes of the skill's output (text + JSON data). */
  maxOutputBytes: number;
  /** Max concurrent executions of this skill in one runtime. */
  maxConcurrency: number;
  /** Max RSS the sandboxed process may use, KiB (enforced by the host where available). */
  maxMemoryKb: number;
}

export interface SkillManifest {
  skillId: string;
  name: string;
  description: string;
  version: string;
  /** Protocol/registry compatibility range, e.g. ">=1.0.0 <2.0.0". */
  compatibility: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  requiredCapabilities: string[];
  requiredPermissions: string[];
  /** Free-form execution constraints (network, filesystem, host access). */
  executionConstraints: {
    /** Network access is denied unless this is true AND the host allows it. */
    network: boolean;
    /** Filesystem is read-only (and limited) unless this is true. */
    writeFilesystem: boolean;
    /** Whether the skill may touch the pairing/agent state database at all. */
    stateDbAccess: boolean;
  };
  resourceLimits: SkillResourceLimits;
  risk: SkillRisk;
  publisher: string;
  /** Lifecycle status at registration (the stored status is authoritative). */
  status: SkillStatus;
}

export interface StoredSkill {
  manifest: SkillManifest;
  integrityHash: string;
  status: SkillStatus;
  publisher: string;
  createdAt: number;
  updatedAt: number;
}

export const MAX_MANIFEST_BYTES = 16 * 1024;
export const MAX_LIST_ENTRIES = 64;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CONCURRENCY = 8;
const MAX_MEMORY_KB = 512 * 1024;

const MANIFEST_KEYS = new Set([
  'skillId', 'name', 'description', 'version', 'compatibility',
  'inputSchema', 'outputSchema', 'requiredCapabilities', 'requiredPermissions',
  'executionConstraints', 'resourceLimits', 'risk', 'publisher', 'status',
]);
const CONSTRAINT_KEYS = new Set(['network', 'writeFilesystem', 'stateDbAccess']);
const LIMIT_KEYS = new Set(['timeoutMs', 'maxOutputBytes', 'maxConcurrency', 'maxMemoryKb']);
const SEMVER = /^\d+\.\d+\.\d+$/;

/** Canonical manifest JSON: keys sorted recursively, no whitespace. */
export function canonicalManifestJson(manifest: SkillManifest): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = sort((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(sort(manifest));
}

/** SHA-256 over the canonical manifest JSON, hex. */
export function manifestIntegrityHash(manifest: SkillManifest): string {
  return createHash('sha256').update(canonicalManifestJson(manifest)).digest('hex');
}

export type ManifestValidation =
  | { ok: true; manifest: SkillManifest; integrityHash: string }
  | { ok: false; errors: string[] };

/** Strict validation: types, bounds, closed sets, and unknown-field rejection. */
export function validateSkillManifest(raw: unknown): ManifestValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['manifest is not an object'] };
  const m = raw as Record<string, unknown>;
  if (JSON.stringify(m).length > MAX_MANIFEST_BYTES) errors.push(`manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
  for (const key of Object.keys(m)) if (!MANIFEST_KEYS.has(key)) errors.push(`unknown field: ${key}`);
  const str = (key: string, max: number): string => {
    const v = m[key];
    if (typeof v !== 'string' || v.trim() === '') { errors.push(`${key} must be a non-empty string`); return ''; }
    if (v.length > max) errors.push(`${key} exceeds ${max} chars`);
    return v;
  };
  const skillId = str('skillId', 64);
  if (skillId && !/^[a-z][a-z0-9_]{1,63}$/.test(skillId)) errors.push('skillId must match ^[a-z][a-z0-9_]{1,63}$');
  str('name', 200);
  str('description', 2000);
  const version = str('version', 32);
  if (version && !SEMVER.test(version)) errors.push('version must be semver MAJOR.MINOR.PATCH');
  str('compatibility', 128);
  const publisher = str('publisher', 200);
  const schema = (key: string): Record<string, unknown> => {
    const v = m[key];
    if (!v || typeof v !== 'object' || Array.isArray(v)) { errors.push(`${key} must be an object`); return {}; }
    return v as Record<string, unknown>;
  };
  schema('inputSchema');
  schema('outputSchema');
  const strList = (key: string): string[] => {
    const v = m[key];
    if (!Array.isArray(v)) { errors.push(`${key} must be an array`); return []; }
    if (v.length > MAX_LIST_ENTRIES) errors.push(`${key} exceeds ${MAX_LIST_ENTRIES} entries`);
    for (const item of v) if (typeof item !== 'string' || item.length > 128) errors.push(`${key} entries must be strings <=128 chars`);
    return v as string[];
  };
  strList('requiredCapabilities');
  strList('requiredPermissions');
  const constraints = m['executionConstraints'];
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints)) {
    errors.push('executionConstraints must be an object');
  } else {
    const c = constraints as Record<string, unknown>;
    for (const key of Object.keys(c)) if (!CONSTRAINT_KEYS.has(key)) errors.push(`unknown executionConstraints field: ${key}`);
    for (const key of CONSTRAINT_KEYS) if (typeof c[key] !== 'boolean') errors.push(`executionConstraints.${key} must be a boolean`);
  }
  const limits = m['resourceLimits'];
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    errors.push('resourceLimits must be an object');
  } else {
    const l = limits as Record<string, unknown>;
    for (const key of Object.keys(l)) if (!LIMIT_KEYS.has(key)) errors.push(`unknown resourceLimits field: ${key}`);
    const num = (key: string, min: number, max: number): void => {
      const v = l[key];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) errors.push(`resourceLimits.${key} must be an integer ${min}-${max}`);
    };
    num('timeoutMs', 1, MAX_TIMEOUT_MS);
    num('maxOutputBytes', 1, MAX_OUTPUT_BYTES);
    num('maxConcurrency', 1, MAX_CONCURRENCY);
    num('maxMemoryKb', 1024, MAX_MEMORY_KB);
  }
  if (!SKILL_RISK_LEVELS.includes(m['risk'] as SkillRisk)) errors.push(`risk must be one of ${SKILL_RISK_LEVELS.join(', ')}`);
  if (!SKILL_STATUSES.includes(m['status'] as SkillStatus)) errors.push(`status must be one of ${SKILL_STATUSES.join(', ')}`);
  if (publisher !== 'agenttrust' && publisher.startsWith('agenttrust/')) errors.push('publisher prefix agenttrust/ is reserved');
  if (errors.length > 0) return { ok: false, errors };
  const manifest = m as unknown as SkillManifest;
  return { ok: true, manifest, integrityHash: manifestIntegrityHash(manifest) };
}

// ─── persistence ─────────────────────────────────────────────────────────

export interface SkillRow {
  skillId: string;
  version: string;
  manifestJson: string;
  integrityHash: string;
  status: SkillStatus;
  publisher: string;
  createdAt: number;
  updatedAt: number;
}

export interface SkillGrantRow {
  agentId: string;
  skillId: string;
  version: string;
  grantedBy: string;
  status: 'active' | 'revoked';
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface SkillRegistryBackend {
  /** Release the backend's resources (no-op for the in-memory backend). */
  close?(): void;
  putSkill(row: SkillRow): void;
  getSkill(skillId: string, version: string): SkillRow | undefined;
  listSkills(): SkillRow[];
  setSkillStatus(skillId: string, version: string, status: SkillStatus, updatedAt: number): void;
  putGrant(row: SkillGrantRow): void;
  getGrant(agentId: string, skillId: string, version: string): SkillGrantRow | undefined;
  listGrants(agentId: string): SkillGrantRow[];
}

/** In-memory backend for tests and for handlers constructed without SQLite. */
export class InMemorySkillRegistryBackend implements SkillRegistryBackend {
  private readonly skills = new Map<string, SkillRow>();
  private readonly grants = new Map<string, SkillGrantRow>();
  private key(skillId: string, version: string): string { return `${skillId}@${version}`; }
  private grantKey(agentId: string, skillId: string, version: string): string { return `${agentId}|${skillId}@${version}`; }
  putSkill(row: SkillRow): void { this.skills.set(this.key(row.skillId, row.version), { ...row }); }
  getSkill(skillId: string, version: string): SkillRow | undefined { const r = this.skills.get(this.key(skillId, version)); return r ? { ...r } : undefined; }
  listSkills(): SkillRow[] { return [...this.skills.values()].map((r) => ({ ...r })); }
  setSkillStatus(skillId: string, version: string, status: SkillStatus, updatedAt: number): void {
    const r = this.skills.get(this.key(skillId, version));
    if (r) this.skills.set(this.key(skillId, version), { ...r, status, updatedAt });
  }
  putGrant(row: SkillGrantRow): void { this.grants.set(this.grantKey(row.agentId, row.skillId, row.version), { ...row }); }
  getGrant(agentId: string, skillId: string, version: string): SkillGrantRow | undefined {
    const r = this.grants.get(this.grantKey(agentId, skillId, version));
    return r ? { ...r } : undefined;
  }
  listGrants(agentId: string): SkillGrantRow[] {
    return [...this.grants.values()].filter((g) => g.agentId === agentId).map((g) => ({ ...g }));
  }
}

export type RegisterResult =
  | { ok: true; stored: StoredSkill }
  | { ok: false; reason: 'invalid_manifest'; errors: string[] }
  | { ok: false; reason: 'conflict'; detail: string };

export type DiscoveryFilter = {
  capability?: string;
  permission?: string;
  version?: string;
  status?: SkillStatus;
};

export type ExecutionAuthorization =
  | { ok: true; manifest: SkillManifest; integrityHash: string }
  | { ok: false; reason: 'skill_not_found' | 'skill_not_executable' | 'integrity_mismatch' | 'not_granted' | 'grant_revoked' | 'manifest_invalid' };

export class SkillRegistry {
  constructor(
    private readonly backend: SkillRegistryBackend,
    private readonly now: () => number = () => Date.now(),
  ) {}

  nowSeconds(): number { return Math.floor(this.now() / 1000); }

  close(): void { this.backend.close?.(); }

  /**
   * Register one manifest version. Idempotent for the SAME manifest (same
   * canonical bytes → same integrity hash); a different manifest under an
   * existing (skillId, version) is a conflict, never an overwrite.
   */
  register(raw: unknown): RegisterResult {
    const validation = validateSkillManifest(raw);
    if (!validation.ok) return { ok: false, reason: 'invalid_manifest', errors: validation.errors };
    const { manifest, integrityHash } = validation;
    const existing = this.backend.getSkill(manifest.skillId, manifest.version);
    if (existing) {
      if (existing.integrityHash === integrityHash) {
        return { ok: true, stored: this.toStored(existing) };
      }
      return { ok: false, reason: 'conflict', detail: `skill ${manifest.skillId}@${manifest.version} already registered with a different manifest` };
    }
    const now = this.nowSeconds();
    const row: SkillRow = {
      skillId: manifest.skillId,
      version: manifest.version,
      manifestJson: canonicalManifestJson(manifest),
      integrityHash,
      status: manifest.status,
      publisher: manifest.publisher,
      createdAt: now,
      updatedAt: now,
    };
    this.backend.putSkill(row);
    return { ok: true, stored: this.toStored(row) };
  }

  /** Load + re-validate a stored manifest; a tampered row fails integrity. */
  get(skillId: string, version: string): { stored: StoredSkill } | { stored: null; reason: 'skill_not_found' | 'integrity_mismatch' | 'manifest_invalid' } {
    const row = this.backend.getSkill(skillId, version);
    if (!row) return { stored: null, reason: 'skill_not_found' };
    const validation = validateSkillManifest(JSON.parse(row.manifestJson));
    if (!validation.ok) return { stored: null, reason: 'manifest_invalid' };
    if (validation.integrityHash !== row.integrityHash) return { stored: null, reason: 'integrity_mismatch' };
    return { stored: this.toStored(row) };
  }

  setStatus(skillId: string, version: string, status: SkillStatus): { ok: boolean; reason?: string } {
    const row = this.backend.getSkill(skillId, version);
    if (!row) return { ok: false, reason: 'skill_not_found' };
    // A revoked skill stays revoked: lifecycle never moves backwards out of it.
    if (row.status === 'revoked' && status !== 'revoked') return { ok: false, reason: 'revoked_is_terminal' };
    this.backend.setSkillStatus(skillId, version, status, this.nowSeconds());
    return { ok: true };
  }

  /** Discovery: metadata only, executable skills only unless a status filter names another. */
  discover(filter: DiscoveryFilter = {}): Array<{ skillId: string; version: string; name: string; description: string; risk: SkillRisk; publisher: string; status: SkillStatus; executable: boolean }> {
    const out = [];
    for (const row of this.backend.listSkills()) {
      let manifest: SkillManifest;
      try {
        manifest = JSON.parse(row.manifestJson) as SkillManifest;
      } catch {
        continue; // an unreadable row is never offered
      }
      const status = row.status;
      if (filter.status !== undefined ? status !== filter.status : status !== 'active') continue;
      if (filter.version !== undefined && row.version !== filter.version) continue;
      if (filter.capability !== undefined && !manifest.requiredCapabilities.includes(filter.capability)) continue;
      if (filter.permission !== undefined && !manifest.requiredPermissions.includes(filter.permission)) continue;
      out.push({
        skillId: row.skillId,
        version: row.version,
        name: manifest.name,
        description: manifest.description,
        risk: manifest.risk,
        publisher: row.publisher,
        status,
        executable: status === 'active',
      });
    }
    return out.sort((a, b) => (a.skillId === b.skillId ? a.version.localeCompare(b.version) : a.skillId.localeCompare(b.skillId)));
  }

  grant(args: { agentId: string; skillId: string; version: string; grantedBy: string }): { ok: boolean; reason?: string } {
    const loaded = this.get(args.skillId, args.version);
    if (!loaded.stored) return { ok: false, reason: loaded.reason };
    const now = this.nowSeconds();
    const existing = this.backend.getGrant(args.agentId, args.skillId, args.version);
    this.backend.putGrant({
      agentId: args.agentId,
      skillId: args.skillId,
      version: args.version,
      grantedBy: args.grantedBy,
      status: 'active',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      revokedAt: null,
    });
    return { ok: true };
  }

  revokeGrant(args: { agentId: string; skillId: string; version: string }): { ok: boolean; reason?: string } {
    const existing = this.backend.getGrant(args.agentId, args.skillId, args.version);
    if (!existing) return { ok: false, reason: 'grant_not_found' };
    const now = this.nowSeconds();
    this.backend.putGrant({ ...existing, status: 'revoked', updatedAt: now, revokedAt: existing.revokedAt ?? now });
    return { ok: true };
  }

  listGrants(agentId: string): SkillGrantRow[] {
    return this.backend.listGrants(agentId);
  }

  /**
   * Execution authorization for ONE agent and ONE explicit version, checked
   * immediately before every run: manifest integrity, lifecycle, and a live
   * grant. A revoked grant or a revoked skill is refused on the next call.
   */
  authorizeExecution(agentId: string, skillId: string, version: string, declaredCapabilities: string[] = []): ExecutionAuthorization {
    const loaded = this.get(skillId, version);
    if (!loaded.stored) return { ok: false, reason: loaded.reason === 'skill_not_found' ? 'skill_not_found' : loaded.reason === 'integrity_mismatch' ? 'integrity_mismatch' : 'manifest_invalid' };
    const { manifest, status, integrityHash } = loaded.stored;
    if (status !== 'active') return { ok: false, reason: 'skill_not_executable' };
    const grant = this.backend.getGrant(agentId, skillId, version);
    if (!grant) return { ok: false, reason: 'not_granted' };
    if (grant.status !== 'active') return { ok: false, reason: 'grant_revoked' };
    // A skill can only use capabilities it declared; the runtime supplies the
    // capabilities it actually provides, so an undeclared need never runs.
    for (const cap of manifest.requiredCapabilities) {
      if (!declaredCapabilities.includes(cap)) return { ok: false, reason: 'not_granted' };
    }
    return { ok: true, manifest, integrityHash };
  }

  /** Active versions of one skill, highest semver first (deterministic). */
  activeVersions(skillId: string): string[] {
    return this.backend
      .listSkills()
      .filter((r) => r.skillId === skillId && r.status === 'active')
      .map((r) => r.version)
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 3; i++) {
          const d = (pb[i] ?? 0) - (pa[i] ?? 0);
          if (d !== 0) return d;
        }
        return 0;
      });
  }

  private toStored(row: SkillRow): StoredSkill {
    return {
      manifest: JSON.parse(row.manifestJson) as SkillManifest,
      integrityHash: row.integrityHash,
      status: row.status,
      publisher: row.publisher,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}


/** Built-in deterministic skills shipped with the product. */
export const BUILTIN_SKILL_MANIFESTS: SkillManifest[] = [
  {
    skillId: 'echo',
    name: 'Echo',
    description: 'Returns the input text verbatim, with measured character, word and line counts. Free — no payment required.',
    version: '1.0.0',
    compatibility: '>=1.0.0 <2.0.0',
    inputSchema: { kind: 'text' },
    outputSchema: { kind: 'text-json' },
    requiredCapabilities: [],
    requiredPermissions: [],
    executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false },
    resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 4, maxMemoryKb: 65536 },
    risk: 'low',
    publisher: 'agenttrust',
    status: 'active',
  },
  {
    skillId: 'reverse_text',
    name: 'Reverse text',
    description: 'Reverses the input text and reports character, word and line counts. Paid via x402 (exact scheme, Concordium Testnet).',
    version: '1.0.0',
    compatibility: '>=1.0.0 <2.0.0',
    inputSchema: { kind: 'text' },
    outputSchema: { kind: 'text-json' },
    requiredCapabilities: [],
    requiredPermissions: [],
    executionConstraints: { network: false, writeFilesystem: false, stateDbAccess: false },
    resourceLimits: { timeoutMs: 5000, maxOutputBytes: 65536, maxConcurrency: 2, maxMemoryKb: 65536 },
    risk: 'low',
    publisher: 'agenttrust',
    status: 'active',
  },
];

/** Register the built-in manifests when absent (idempotent by (id, version)). */
export function ensureBuiltinSkills(registry: SkillRegistry): number {
  let added = 0;
  for (const manifest of BUILTIN_SKILL_MANIFESTS) {
    const before = registry.get(manifest.skillId, manifest.version);
    const r = registry.register(manifest);
    if (r.ok && !before.stored) added++;
  }
  return added;
}
