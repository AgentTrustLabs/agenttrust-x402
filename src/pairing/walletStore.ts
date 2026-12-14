/**
 * Durable agent-wallet persistence (SQLite, via node:sqlite).
 *
 * Same primitive the facilitator already uses (`services/facilitator/src/repository.ts`),
 * so no new dependency and no native build. The database holds wallet metadata and
 * lifecycle events — never raw private keys. Key material lives in the
 * `WalletKeyStore` boundary (`walletSigner.ts`).
 *
 * Fail-closed: every method throws on a storage error; the manager converts that
 * into a `storage_unavailable` result and never falls back to in-memory state.
 */

import type { DatabaseSync } from 'node:sqlite';
import { openSharedDatabase } from '../core/sharedDatabase.js';

export type WalletStatus = 'provisioned' | 'awaiting_funding' | 'active' | 'paused' | 'revoked' | 'recovery_required';
export type FundingStatus = 'unknown' | 'unfunded' | 'funded';

/**
 * Owner recovery credential state on the agent's on-chain account.
 * `not_installed` — no recovery credential is known on the account.
 * `pending` — a step-2 (update-credentials) transaction was submitted but
 *   its outcome is not yet confirmed (finalization timeout / retry in
 *   flight). Never treated as installed.
 * `installed` — the step-2 transaction finalized, so the credential is on
 *   chain — but it has NOT been verified against the chain yet. A wallet
 *   with `installed` is NOT payment-ready.
 * `verified` — `verifyRecoveryCredential()` confirmed on chain that the
 *   credential at index agentIndex + 1 carries the expected owner recovery
 *   public key, with threshold 1. Only `verified` counts toward
 *   payment readiness.
 */
export type RecoveryCredentialStatus = 'not_installed' | 'pending' | 'installed' | 'verified';

/**
 * Credential deployment state for the wallet's on-chain account.
 * `not_deployed` — no credential deployment has been recorded.
 * `step1_deployed` — the agent credential (index 0) deployment finalized
 *   and the account address is recorded.
 * `step2_deployed` — the owner recovery credential (update-credentials)
 *   transaction finalized. Recovery readiness is tracked separately in
 *   `recoveryCredentialStatus` — `step2_deployed` alone does NOT mean the
 *   recovery credential is verified.
 * `failed` — a deployment attempt failed (build refusal in broadcast mode,
 *   submission error, or post-finalization verification failure). The
 *   reason is in the `wallet_events` audit trail. A retry is always
 *   possible: `failed` is not terminal.
 */
export type DeploymentStatus = 'not_deployed' | 'step1_deployed' | 'step2_deployed' | 'failed';

export interface WalletRecord {
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  genesisHash: string;
  accountAddress: string | null;
  signingPublicKeyHex: string;
  status: WalletStatus;
  fundingStatus: FundingStatus;
  balanceMicroCcd: string | null;
  createdAt: number;
  updatedAt: number;
  /** Credential deployment state (see DeploymentStatus). */
  deploymentStatus: DeploymentStatus;
  /** Owner recovery credential state (see RecoveryCredentialStatus). */
  recoveryCredentialStatus: RecoveryCredentialStatus;
  /** Agent credential index on the owner's identity (step 1), null until deployed. */
  credentialIndex: number | null;
  /** Account threshold (1 for agent wallets), null until deployed. */
  threshold: number | null;
  /**
   * Pending rotation public key (64 hex), or null when no rotation is
   * pending. Set by `AgenticWalletManager.rotate()` (two-phase rotation);
   * the ACTIVE key stays in `signingPublicKeyHex` until
   * `confirmKeyRotation()` promotes the pending key. A public key — safe
   * to store.
   */
  pendingSigningPublicKeyHex: string | null;
  /**
   * EXPECTED owner recovery PUBLIC key (64 hex). A public key — safe to
   * store. Recorded at step-1 deploy time so the later on-chain
   * verification (`verifyRecoveryCredential`) can compare against it.
   * The recovery PRIVATE key is never held here.
   */
  recoveryPublicKeyHex: string | null;
  /**
   * Credential id (96 hex) of the agent credential (index 0). Recorded
   * from the step-1 build (`credentialId`) so a later credential-key
   * rotation (`UpdateCredentialKeys`) can address it. Null until the
   * account is deployed — a rotation builder refuses without it and
   * never assumes an id.
   */
  agentCredentialId: string | null;
  /**
   * Credential id (96 hex) of the owner recovery credential (index
   * agentIndex + 1). Recorded from the step-2 build
   * (`unsignedCdi.credId`) so a later credential update can address it
   * (replace / remove) and the recovery-safety check can identify it.
   * Null until the recovery credential is deployed.
   */
  recoveryCredentialId: string | null;
  /**
   * Reserved recovery IDENTITY credential number (0..25) of the pair
   * allocated for this wallet (agent number + 1) — the IDENTITY domain,
   * not the account domain. Recorded at step-1 prepare time by the
   * deploy script so the allocation is durable on the wallet record
   * itself (the provisioning attempt is the other copy). Optional so
   * existing record constructions keep compiling; `toRecord` always
   * populates it (null until a pair is reserved). The agent identity
   * number is `credentialIndex` (set at deployment); together they are
   * the pair. Allocation is immutable once recorded: a different pair
   * means a different provisioning and must never silently overwrite
   * this one.
   */
  recoveryIdentityCredentialIndex?: number | null;
}

export interface WalletEvent {
  at: number;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  event: string;
  detail: string;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS agent_wallets (
  wallet_id            TEXT PRIMARY KEY,
  agent_id             TEXT NOT NULL,
  owner_wallet_address TEXT NOT NULL,
  network              TEXT NOT NULL,
  genesis_hash         TEXT NOT NULL,
  account_address      TEXT,
  signing_public_key   TEXT NOT NULL,
  status               TEXT NOT NULL,
  funding_status       TEXT NOT NULL,
  balance_micro_ccd    TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  deployment_status    TEXT NOT NULL DEFAULT 'not_deployed',
  recovery_credential_status TEXT NOT NULL DEFAULT 'not_installed',
  credential_index     INTEGER,
  threshold            INTEGER,
  recovery_public_key  TEXT,
  pending_signing_public_key TEXT,
  agent_credential_id  TEXT,
  recovery_credential_id TEXT,
  recovery_identity_credential_index INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_agent_wallets_agent
  ON agent_wallets (owner_wallet_address, agent_id, network);
CREATE INDEX IF NOT EXISTS ix_agent_wallets_owner ON agent_wallets (owner_wallet_address);
CREATE INDEX IF NOT EXISTS ix_agent_wallets_agent ON agent_wallets (agent_id, network);
CREATE TABLE IF NOT EXISTS wallet_events (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  wallet_id TEXT NOT NULL,
  agent_id  TEXT NOT NULL,
  owner_wallet_address TEXT NOT NULL,
  network   TEXT NOT NULL,
  event     TEXT NOT NULL,
  detail    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_wallet_events_wallet ON wallet_events (wallet_id);
`;

export interface WalletStoreOptions {
  /** Path to the SQLite file, or ':memory:' for tests. */
  path: string;
}

export class WalletStore {
  private readonly db: DatabaseSync;
  constructor(opts: WalletStoreOptions) {
    this.db = openSharedDatabase(opts.path);
    this.db.exec(SCHEMA);
    migrateAgentWallets(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** Atomic upsert of a wallet row plus its event. */
  save(wallet: WalletRecord, event: string, detail: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO agent_wallets
             (wallet_id, agent_id, owner_wallet_address, network, genesis_hash, account_address,
              signing_public_key, status, funding_status, balance_micro_ccd, created_at, updated_at,
              deployment_status, recovery_credential_status, credential_index, threshold, recovery_public_key,
              pending_signing_public_key, agent_credential_id, recovery_credential_id, recovery_identity_credential_index)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(wallet_id) DO UPDATE SET
             account_address=excluded.account_address,
             signing_public_key=excluded.signing_public_key,
             status=excluded.status, funding_status=excluded.funding_status,
             balance_micro_ccd=excluded.balance_micro_ccd, updated_at=excluded.updated_at,
             deployment_status=excluded.deployment_status,
             recovery_credential_status=excluded.recovery_credential_status,
             credential_index=excluded.credential_index,
             threshold=excluded.threshold,
             recovery_public_key=excluded.recovery_public_key,
             pending_signing_public_key=excluded.pending_signing_public_key,
             agent_credential_id=excluded.agent_credential_id,
             recovery_credential_id=excluded.recovery_credential_id,
             recovery_identity_credential_index=excluded.recovery_identity_credential_index`,
        )
        .run(
          wallet.walletId, wallet.agentId, wallet.ownerWalletAddress, wallet.network, wallet.genesisHash,
          wallet.accountAddress, wallet.signingPublicKeyHex, wallet.status, wallet.fundingStatus,
          wallet.balanceMicroCcd, wallet.createdAt, wallet.updatedAt,
          wallet.deploymentStatus, wallet.recoveryCredentialStatus, wallet.credentialIndex,
          wallet.threshold, wallet.recoveryPublicKeyHex, wallet.pendingSigningPublicKeyHex ?? null,
          wallet.agentCredentialId ?? null, wallet.recoveryCredentialId ?? null,
          wallet.recoveryIdentityCredentialIndex ?? null,
        );
      this.db
        .prepare(
          `INSERT INTO wallet_events (at, wallet_id, agent_id, owner_wallet_address, network, event, detail)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run(Math.floor(Date.now() / 1000), wallet.walletId, wallet.agentId, wallet.ownerWalletAddress, wallet.network, event, detail);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  get(walletId: string): WalletRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_wallets WHERE wallet_id = ?')
      .get(walletId) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : null;
  }

  /**
   * Record the reserved identity-number pair's recovery number on the
   * wallet record (allocation metadata). The agent identity number is
   * `credentialIndex`, set at deployment by `recordDeploymentStatus`;
   * this method records only the recovery number, so the pair is durable
   * on the wallet record itself (the provisioning attempt is the other
   * copy). Allocation is immutable once recorded: a different recovery
   * number is refused (a different pair means a different provisioning).
   * Consistency is enforced against the deployed agent number when one
   * is recorded (recovery must be agent + 1). Refuses a revoked wallet
   * and a missing wallet. This writes allocation metadata only — it
   * never changes deployment status, recovery status, or keys.
   */
  recordIdentityPair(walletId: string, recoveryIdentityNumber: number): { ok: boolean; reason?: string } {
    const w = this.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (!Number.isInteger(recoveryIdentityNumber) || recoveryIdentityNumber < 0 || recoveryIdentityNumber > 25) {
      return { ok: false, reason: 'credential_index_invalid' };
    }
    if (w.credentialIndex !== null && recoveryIdentityNumber !== w.credentialIndex + 1) {
      return { ok: false, reason: 'credential_index_invalid' };
    }
    if (w.recoveryIdentityCredentialIndex !== null && w.recoveryIdentityCredentialIndex !== undefined && w.recoveryIdentityCredentialIndex !== recoveryIdentityNumber) {
      return { ok: false, reason: 'identity_pair_mismatch' };
    }
    w.recoveryIdentityCredentialIndex = recoveryIdentityNumber;
    w.updatedAt = Math.floor(Date.now() / 1000);
    this.save(w, 'wallet_identity_pair_recorded', `recoveryIdentityNumber=${recoveryIdentityNumber} (agent identity number ${w.credentialIndex ?? 'not yet deployed'})`);
    return { ok: true };
  }

  /** Existing wallet for (owner, agent, network). This is the idempotency key. */
  find(ownerWalletAddress: string, agentId: string, network: string): WalletRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_wallets WHERE owner_wallet_address = ? AND agent_id = ? AND network = ?')
      .get(ownerWalletAddress, agentId, network) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : null;
  }

  listByOwner(ownerWalletAddress: string): WalletRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_wallets WHERE owner_wallet_address = ? ORDER BY created_at')
      .all(ownerWalletAddress) as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  /**
   * All wallets for (agent, network), via the `(agent_id, network)` index.
   * A real indexed query — never a full-table scan filtered in memory.
   */
  listByAgent(agentId: string, network: string): WalletRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_wallets WHERE agent_id = ? AND network = ? ORDER BY created_at')
      .all(agentId, network) as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  /**
   * The single wallet for (agent, network). Fails closed on 0 rows
   * (`wallet_not_found`) and on >1 row (`ambiguous_wallet`): two wallets
   * for one agent are schema-legal (the unique index is on the
   * owner/agent/network triple), so an agent-keyed lookup must never
   * silently pick the first/oldest row.
   */
  findByAgent(
    agentId: string,
    network: string,
  ): { ok: true; wallet: WalletRecord } | { ok: false; reason: 'wallet_not_found' | 'ambiguous_wallet' } {
    const rows = this.listByAgent(agentId, network);
    if (rows.length === 0) return { ok: false, reason: 'wallet_not_found' };
    if (rows.length > 1) return { ok: false, reason: 'ambiguous_wallet' };
    return { ok: true, wallet: rows[0]! };
  }

  listAll(): WalletRecord[] {
    const rows = this.db.prepare('SELECT * FROM agent_wallets ORDER BY created_at').all() as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  events(walletId: string, limit = 100): WalletEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM wallet_events WHERE wallet_id = ? ORDER BY seq DESC LIMIT ?')
      .all(walletId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      at: Number(r['at']), walletId: String(r['wallet_id']), agentId: String(r['agent_id']),
      ownerWalletAddress: String(r['owner_wallet_address']), network: String(r['network']),
      event: String(r['event']), detail: String(r['detail']),
    }));
  }
}

function toRecord(row: Record<string, unknown>): WalletRecord {
  return {
    walletId: String(row['wallet_id']),
    agentId: String(row['agent_id']),
    ownerWalletAddress: String(row['owner_wallet_address']),
    network: String(row['network']),
    genesisHash: String(row['genesis_hash']),
    accountAddress: (row['account_address'] as string | null) ?? null,
    signingPublicKeyHex: String(row['signing_public_key']),
    status: row['status'] as WalletStatus,
    fundingStatus: row['funding_status'] as FundingStatus,
    balanceMicroCcd: (row['balance_micro_ccd'] as string | null) ?? null,
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    // Defensive defaults: a row predating the migration (or a hand-built
    // row) reads as never-deployed / no recovery credential — never as
    // deployed or verified. The constructor migration backfills the
    // columns, so these defaults only fire on malformed rows.
    deploymentStatus: (row['deployment_status'] as DeploymentStatus | undefined) ?? 'not_deployed',
    recoveryCredentialStatus: (row['recovery_credential_status'] as RecoveryCredentialStatus | undefined) ?? 'not_installed',
    credentialIndex: (row['credential_index'] as number | null) ?? null,
    threshold: (row['threshold'] as number | null) ?? null,
    recoveryPublicKeyHex: (row['recovery_public_key'] as string | null) ?? null,
    pendingSigningPublicKeyHex: (row['pending_signing_public_key'] as string | null) ?? null,
    agentCredentialId: (row['agent_credential_id'] as string | null) ?? null,
    recoveryCredentialId: (row['recovery_credential_id'] as string | null) ?? null,
    recoveryIdentityCredentialIndex: (row['recovery_identity_credential_index'] as number | null) ?? null,
  };
}

/**
 * Additive migration for `agent_wallets`: adds the deployment / recovery
 * columns to databases created before they existed. Existing rows get the
 * safe defaults (never deployed, no recovery credential) — no data loss,
 * no table rebuild, no rewrite of existing values. Runs on every open;
 * each ALTER is guarded by a PRAGMA check so it is a no-op once applied.
 */
function migrateAgentWallets(db: DatabaseSync): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(agent_wallets)').all() as Array<Record<string, unknown>>).map((c) => String(c['name'])),
  );
  const add: Array<[string, string]> = [
    ['deployment_status', `ALTER TABLE agent_wallets ADD COLUMN deployment_status TEXT NOT NULL DEFAULT 'not_deployed'`],
    ['recovery_credential_status', `ALTER TABLE agent_wallets ADD COLUMN recovery_credential_status TEXT NOT NULL DEFAULT 'not_installed'`],
    ['credential_index', 'ALTER TABLE agent_wallets ADD COLUMN credential_index INTEGER'],
    ['threshold', 'ALTER TABLE agent_wallets ADD COLUMN threshold INTEGER'],
    ['recovery_public_key', 'ALTER TABLE agent_wallets ADD COLUMN recovery_public_key TEXT'],
    ['pending_signing_public_key', 'ALTER TABLE agent_wallets ADD COLUMN pending_signing_public_key TEXT'],
    ['agent_credential_id', 'ALTER TABLE agent_wallets ADD COLUMN agent_credential_id TEXT'],
    ['recovery_credential_id', 'ALTER TABLE agent_wallets ADD COLUMN recovery_credential_id TEXT'],
    ['recovery_identity_credential_index', 'ALTER TABLE agent_wallets ADD COLUMN recovery_identity_credential_index INTEGER'],
  ];
  for (const [name, sql] of add) {
    if (!existing.has(name)) db.exec(sql);
  }
}
