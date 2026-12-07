/**
 * Runtime registry: persisted registration + heartbeat liveness (PR5).
 *
 * The registry is authoritative STORED evidence, never an in-memory Map:
 * registrations, last sequence, heartbeat timestamps and lease state live
 * in the shared state DB (see runtimeSqlite.ts). Restart recovery is just
 * "reopen the file and recompute expiry server-side".
 *
 * Status semantics (derived server-side from stored evidence only):
 *   REVOKED   the runtime (or its agent) is revoked
 *   DEGRADED  a heartbeat arrived inside the lease but reports unhealthy
 *   ONLINE    a valid authenticated heartbeat is inside the lease
 *   OFFLINE   a runtime was registered before but its lease expired
 *   UNKNOWN   no trustworthy registration/heartbeat evidence exists
 *
 * A successful heartbeat proves a process is reporting; it never proves
 * task execution (PR6 owns execution and its own evidence).
 */
import { runtimeSecretMatches, type RuntimeCredentialFailure } from './runtimeAuth.js';

export const RUNTIME_PROTOCOL_VERSION = '1';
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 10;
/** Lease = 3 missed heartbeats at the default interval. */
export const DEFAULT_LEASE_SECONDS = 30;
export const MAX_HEARTBEAT_SKEW_SECONDS = 300;
export const MAX_REGISTER_BODY_BYTES = 8192;
export const MAX_HEARTBEAT_BODY_BYTES = 4096;
export const MAX_CAPABILITIES = 32;
export const MAX_CAPABILITY_LENGTH = 64;
export const MAX_DIAGNOSTICS_LENGTH = 512;

export type RuntimeHealth = 'ok' | 'degraded' | 'unhealthy';
export type RuntimeInstanceStatus =
  | 'never_registered'
  | 'registered'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'revoked';
/** The five-state vocabulary the website contract uses. */
export type RuntimeStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED' | 'UNKNOWN' | 'REVOKED';

export interface RuntimeInstanceRecord {
  runtimeId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  runtimeVersion: string;
  protocolVersion: string;
  capabilities: string[];
  secretHash: string;
  status: 'active' | 'revoked';
  registeredAt: number;
  startedAt: number;
  lastHeartbeatAt: number | null;
  leaseExpiresAt: number | null;
  lastSequence: number | null;
  lastHealth: RuntimeHealth | null;
  lastDetail: string | null;
  updatedAt: number;
  revokedAt: number | null;
}

export interface RuntimeEventRecord {
  at: number;
  runtimeId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  action: 'registered' | 'heartbeat' | 'rejected' | 'revoked' | 'deregistered' | 'expired';
  detail: string;
}

export interface RuntimeBackend {
  transact<T>(fn: () => T): T;
  getInstance(runtimeId: string): RuntimeInstanceRecord | undefined;
  listInstances(filter: { agentId?: string; ownerWalletAddress?: string }): RuntimeInstanceRecord[];
  /** Insert or replace one instance row (inside the caller's transaction). */
  putInstance(record: RuntimeInstanceRecord): void;
  logEvent(event: RuntimeEventRecord): void;
  eventsForOwner(ownerWalletAddress: string, limit: number): RuntimeEventRecord[];
  close(): void;
}

export interface RuntimeRegistryOptions {
  now?: () => number;
  leaseSeconds?: number;
  heartbeatIntervalSeconds?: number;
}

export type RegisterInput = {
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  runtimeId?: string;
  runtimeVersion: string;
  protocolVersion: string;
  capabilities: string[];
  startedAt: number;
};

export type HeartbeatInput = {
  runtimeId: string;
  agentId: string;
  sequence: number;
  sentAt: number;
  health: RuntimeHealth;
  capabilities?: string[];
  detail?: string;
};

export type RegisterResult =
  | { ok: true; record: RuntimeInstanceRecord; secret: string; leaseExpiresAt: number }
  | { ok: false; reason: 'agent_not_found' | 'agent_revoked' | 'runtime_id_conflict' | 'invalid' };

export type HeartbeatResult =
  | { ok: true; record: RuntimeInstanceRecord; leaseExpiresAt: number; status: RuntimeInstanceStatus }
  | { ok: false; reason: RuntimeCredentialFailure | 'agent_mismatch' | 'stale_sequence' | 'stale_timestamp' | 'future_timestamp' | 'runtime_revoked' };

export class RuntimeRegistry {
  private readonly now: () => number;
  readonly leaseSeconds: number;
  readonly heartbeatIntervalSeconds: number;

  constructor(
    private readonly backend: RuntimeBackend,
    opts: RuntimeRegistryOptions = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.leaseSeconds = opts.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
    this.heartbeatIntervalSeconds = opts.heartbeatIntervalSeconds ?? DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
  }

  nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  close(): void {
    this.backend.close();
  }

  /**
   * Register (or re-register after a process restart) a runtime for an
   * agent. The caller (route) has already verified the agent exists in the
   * registry and is not revoked. `mintCredential` supplies the secret hash
   * + raw secret for a NEW runtime id; a re-registration of an existing id
   * under the same agent keeps its stored secret (the runtime presents its
   * existing credential at heartbeat time) — registration itself is the
   * bootstrap act and is only reachable with the operator-issued
   * enrolment proof checked by the route.
   */
  register(
    input: RegisterInput,
    mintCredential: () => { runtimeId: string; secret: string; secretHash: string },
  ): RegisterResult {
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const wantsId = input.runtimeId;
      if (wantsId !== undefined) {
        const existing = this.backend.getInstance(wantsId);
        if (existing) {
          if (existing.agentId !== input.agentId) return { ok: false as const, reason: 'runtime_id_conflict' as const };
          if (existing.status === 'revoked') return { ok: false as const, reason: 'agent_revoked' as const };
          // Reconnect with the same identity: refresh metadata, keep the
          // stored secret, clear the lease until the next heartbeat.
          const refreshed: RuntimeInstanceRecord = {
            ...existing,
            runtimeVersion: input.runtimeVersion,
            protocolVersion: input.protocolVersion,
            capabilities: input.capabilities,
            startedAt: input.startedAt,
            updatedAt: nowSec,
            leaseExpiresAt: null,
          };
          this.backend.putInstance(refreshed);
          this.log(refreshed, 'registered', 'reconnected with existing runtime id');
          return { ok: true as const, record: refreshed, secret: '', leaseExpiresAt: 0 };
        }
      }
      const cred = mintCredential();
      if (wantsId !== undefined && cred.runtimeId !== wantsId) {
        // The minter chose a different id than requested: honour the
        // requested id so the runtime can persist ONE identity.
        cred.runtimeId = wantsId;
      }
      const record: RuntimeInstanceRecord = {
        runtimeId: cred.runtimeId,
        agentId: input.agentId,
        ownerWalletAddress: input.ownerWalletAddress,
        network: input.network,
        runtimeVersion: input.runtimeVersion,
        protocolVersion: input.protocolVersion,
        capabilities: input.capabilities,
        secretHash: cred.secretHash,
        status: 'active',
        registeredAt: nowSec,
        startedAt: input.startedAt,
        lastHeartbeatAt: null,
        leaseExpiresAt: null,
        lastSequence: null,
        lastHealth: null,
        lastDetail: null,
        updatedAt: nowSec,
        revokedAt: null,
      };
      this.backend.putInstance(record);
      this.log(record, 'registered', 'runtime registered');
      return { ok: true as const, record, secret: cred.secret, leaseExpiresAt: 0 };
    });
  }

  /**
   * Authenticate a presented credential + heartbeat and, when valid,
   * advance the stored sequence and extend the lease. Every rejection is
   * logged (sanitized: reason only, never credentials).
   */
  heartbeat(input: HeartbeatInput, presentedSecret: string | null): HeartbeatResult {
    type RejectReason = Extract<HeartbeatResult, { ok: false }>['reason'];
    const fail = (runtimeId: string, agentId: string, reason: RejectReason): HeartbeatResult => {
      try {
        this.log(
          {
            runtimeId,
            agentId,
            ownerWalletAddress: input.agentId,
            network: '',
            secretHash: '',
          } as RuntimeInstanceRecord,
          'rejected',
          String(reason),
        );
      } catch {
        /* logging must never mask the rejection */
      }
      return { ok: false, reason } as HeartbeatResult;
    };
    if (presentedSecret === null) return fail(input.runtimeId, input.agentId, 'malformed_credential');
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const rec = this.backend.getInstance(input.runtimeId);
      if (!rec) return fail(input.runtimeId, input.agentId, 'unknown_runtime');
      if (rec.status === 'revoked') return fail(input.runtimeId, input.agentId, 'runtime_revoked');
      if (!runtimeSecretMatches(presentedSecret, rec.secretHash)) {
        return fail(input.runtimeId, input.agentId, 'credential_mismatch');
      }
      if (rec.agentId !== input.agentId) return fail(input.runtimeId, input.agentId, 'agent_mismatch');
      if (input.sentAt < nowSec - MAX_HEARTBEAT_SKEW_SECONDS) return fail(input.runtimeId, input.agentId, 'stale_timestamp');
      if (input.sentAt > nowSec + MAX_HEARTBEAT_SKEW_SECONDS) return fail(input.runtimeId, input.agentId, 'future_timestamp');
      if (rec.lastSequence !== null && input.sequence <= rec.lastSequence) {
        return fail(input.runtimeId, input.agentId, 'stale_sequence');
      }
      const leaseExpiresAt = nowSec + this.leaseSeconds;
      const updated: RuntimeInstanceRecord = {
        ...rec,
        lastHeartbeatAt: nowSec,
        leaseExpiresAt,
        lastSequence: input.sequence,
        lastHealth: input.health,
        lastDetail: input.detail ?? null,
        ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
        updatedAt: nowSec,
      };
      this.backend.putInstance(updated);
      this.log(updated, 'heartbeat', `seq=${input.sequence} health=${input.health}`);
      return { ok: true as const, record: updated, leaseExpiresAt, status: this.instanceStatus(updated, nowSec) };
    });
  }

  /** Revoke one runtime (operator/owner action via the route). Idempotent. */
  revoke(runtimeId: string): { ok: true; record: RuntimeInstanceRecord } | { ok: false; reason: 'unknown_runtime' } {
    const nowSec = this.nowSeconds();
    return this.backend.transact(() => {
      const rec = this.backend.getInstance(runtimeId);
      if (!rec) return { ok: false as const, reason: 'unknown_runtime' as const };
      const updated: RuntimeInstanceRecord = {
        ...rec,
        status: 'revoked',
        revokedAt: rec.revokedAt ?? nowSec,
        leaseExpiresAt: null,
        updatedAt: nowSec,
      };
      this.backend.putInstance(updated);
      this.log(updated, 'revoked', 'runtime revoked');
      return { ok: true as const, record: updated };
    });
  }

  get(runtimeId: string): RuntimeInstanceRecord | undefined {
    return this.backend.getInstance(runtimeId);
  }

  listForOwner(ownerWalletAddress: string, agentId?: string): RuntimeInstanceRecord[] {
    return this.backend.listInstances({ ownerWalletAddress, ...(agentId !== undefined ? { agentId } : {}) });
  }

  listForAgent(agentId: string): RuntimeInstanceRecord[] {
    return this.backend.listInstances({ agentId });
  }

  eventsForOwner(ownerWalletAddress: string, limit = 100): RuntimeEventRecord[] {
    return this.backend.eventsForOwner(ownerWalletAddress, limit);
  }

  /** Per-instance derived status at `nowSec` (server-side lease math). */
  instanceStatus(rec: RuntimeInstanceRecord, nowSec = this.nowSeconds()): RuntimeInstanceStatus {
    if (rec.status === 'revoked') return 'revoked';
    if (rec.lastHeartbeatAt === null) return 'registered';
    if (rec.leaseExpiresAt !== null && nowSec <= rec.leaseExpiresAt) {
      return rec.lastHealth === 'ok' ? 'online' : 'degraded';
    }
    return 'offline';
  }

  /**
   * Aggregate status for one agent across its instances. Precedence:
   * any ONLINE > any DEGRADED > any OFFLINE (lease expired) > REGISTERED
   * > UNKNOWN; REVOKED only when every known instance is revoked (or the
   * agent itself is revoked — the route maps that onto this).
   */
  agentRuntimeStatus(agentId: string, nowSec = this.nowSeconds()): {
    status: RuntimeStatus;
    instances: Array<{ runtimeId: string; status: RuntimeInstanceStatus; lastHeartbeatAt: number | null; leaseExpiresAt: number | null; lastSequence: number | null; runtimeVersion: string; lastHealth: RuntimeHealth | null; lastDetail: string | null }>;
    lastHeartbeatAt: number | null;
  } {
    const rows = this.listForAgent(agentId);
    const instances = rows.map((r) => {
      const s = this.instanceStatus(r, nowSec);
      return {
        runtimeId: r.runtimeId,
        status: s,
        lastHeartbeatAt: r.lastHeartbeatAt,
        leaseExpiresAt: r.leaseExpiresAt,
        lastSequence: r.lastSequence,
        runtimeVersion: r.runtimeVersion,
        lastHealth: r.lastHealth,
        lastDetail: r.lastDetail,
      };
    });
    const lastHeartbeatAt = rows.reduce<number | null>((acc, r) => {
      if (r.lastHeartbeatAt === null) return acc;
      return acc === null ? r.lastHeartbeatAt : Math.max(acc, r.lastHeartbeatAt);
    }, null);
    let status: RuntimeStatus = 'UNKNOWN';
    if (rows.length > 0 && rows.every((r) => r.status === 'revoked')) status = 'REVOKED';
    else if (instances.some((i) => i.status === 'online')) status = 'ONLINE';
    else if (instances.some((i) => i.status === 'degraded')) status = 'DEGRADED';
    else if (instances.some((i) => i.status === 'offline')) status = 'OFFLINE';
    else if (rows.length > 0) status = 'UNKNOWN'; // registered, never heartbeated: no liveness evidence
    return { status, instances, lastHeartbeatAt };
  }

  private log(rec: RuntimeInstanceRecord, action: RuntimeEventRecord['action'], detail: string): void {
    this.backend.logEvent({
      at: this.nowSeconds(),
      runtimeId: rec.runtimeId,
      agentId: rec.agentId,
      ownerWalletAddress: rec.ownerWalletAddress,
      network: rec.network,
      action,
      detail: detail.slice(0, MAX_DIAGNOSTICS_LENGTH),
    });
  }
}
