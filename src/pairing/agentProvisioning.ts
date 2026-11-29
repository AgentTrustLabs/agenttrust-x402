/**
 * Agent account provisioning pipeline (Concordium Testnet) — explicit
 * state machine + durable attempt records. NO BROADCAST in this module:
 * it prepares, records, and resolves provisioning attempts; the deploy
 * script (`scripts/deploy-agent-credential.mts`) performs the actual
 * submission (and only after the operator's explicit approval).
 *
 * LIFECYCLE (step 1 — the agent credential deployment that creates the
 * account). The wallet record (`agent_wallets`) is the source of truth
 * for the account address; this module is the source of truth for the
 * provisioning ATTEMPT (what was built, what was submitted, what is
 * still ambiguous):
 *
 *   not_started → prepared → submitted → confirmed
 *                  │           │            (terminal for this attempt)
 *                  ├─→ failed  ├─→ failed
 *                  └─→ unknown └─→ (pending/unknown outcomes leave the
 *                                  attempt in `submitted`; they never
 *                                  claim confirmed and never re-broadcast)
 *   unknown → submitted (operator supplies a tx hash)
 *   unknown → confirmed (chain check finds the account)
 *   unknown → failed    (explicit operator resolution only)
 *
 *   `confirmed` and `failed` are terminal FOR THAT ATTEMPT. A retry
 *   after `failed` is a NEW attempt row (a fresh build, fresh
 *   randomness). `failed` is never terminal for the wallet.
 *
 * ADDRESS RULE (the core safety property, enforced by
 * `deriveProvisioningState` and tested explicitly): an account address
 * is treated as real ONLY in `confirmed` (or `payment_ready`). A
 * `prepared` attempt carries an EXPECTED address (derived from the
 * credential id) — it is not an account. A `submitted` attempt carries
 * a tx hash whose outcome is unknown — it is not an account. The
 * wallet record's `accountAddress` is written only after authoritative
 * confirmation (finalized tx + `getAccountInfo` returning the account).
 *
 * `payment_ready` is NOT computed here. It is Workstream D's readiness
 * determination (`getPaymentReadiness`, frozen). This module only
 * REPORTS it: `deriveProvisioningState` returns `payment_ready` when
 * the provisioning is `confirmed` AND the caller supplies an explicit
 * readiness result `{ ready: true }`. A locally built credential, a
 * prepared attempt, or a confirmed account without verified recovery /
 * funding / policy is never `payment_ready`.
 *
 * CREDENTIAL INDEXES — TWO DIFFERENT NUMBERS, TWO DIFFERENT DOMAINS
 * (verified against the pinned web-sdk v12.0.2 source, the node-sdk
 * README, and the official Concordium docs; see the credential-index
 * integrity doc in `~/workspace/agenttrust-audit-review/`):
 *
 *   1. Identity credential number (0..25, per identity) — type
 *      `IdentityCredentialNumber`. Passed to
 *      `createCredentialDeploymentPayload` (step 1) and to
 *      `createUnsignedCredentialForExistingAccount` (step 2). It is
 *      per-identity, sequential, tracked off-chain, and must be unused.
 *      Index 0 is the identity's initial account. The credential id —
 *      and therefore the account address (sha256 of the credId) — is
 *      derived from (identity, credential number), so two credentials
 *      with the same identity + number would collide. Every credential
 *      deployment (a new account OR an additional credential on an
 *      existing account) consumes one unique identity number. Protocol
 *      maximum: 26 numbers per identity, so one identity supports at
 *      most 13 FULLY-provisioned agents (each consumes TWO numbers:
 *      agent + recovery). Allocate pairs with
 *      `allocateAgentIdentityPair`, never a bare number.
 *   2. Account credential index (per account) — type
 *      `AccountCredentialIndex`. `AccountInfo.accountCredentials` is a
 *      map that ALWAYS contains a credential with index 0 (the
 *      account's initial credential). When adding a credential via
 *      update-credentials, the new credential's index in the payload is
 *      per-account: the node-sdk README's canonical pattern is
 *      `nextAvailableIndex = max(existing indexes) + 1` — see
 *      `nextAccountCredentialIndex`. For a fresh account the recovery
 *      credential is ALWAYS account index 1, whatever the identity
 *      number is. Index 0 can never be removed or replaced.
 *
 * The two domains are branded types (`IdentityCredentialNumber` vs
 * `AccountCredentialIndex`) so a plain number cannot be passed where
 * the other domain is expected without an explicit, validated
 * conversion. The old code conflated them in step 2 (one CLI number
 * used both as the identity number for the CDI and as the account
 * index in the update-credentials payload): that put later agents'
 * recovery credentials at gapped account indexes (e.g. {0, 3} instead
 * of {0, 1}) — a deviation from the max+1 pattern whose on-chain
 * acceptance is UNVERIFIED — and it let an agent account at identity
 * number 25 be deployed with no recovery number available. The
 * deploy script now separates them: the CDI uses the identity
 * number, the payload uses max(existing account indexes) + 1.
 * An agent account at identity number 25 CANNOT have a recovery
 * credential under the current rule (25 + 1 = 26 is out of range),
 * so index 25 supports an account but never a payment-ready wallet —
 * and the deploy script refuses to deploy step 1 at 25 at all.
 *
 * IDEMPOTENCY: the idempotency key is the wallet (one active attempt
 * per wallet, enforced by a partial unique index on
 * `provisioning_attempts`). A re-run:
 *   - with a `confirmed` attempt (or a wallet address already
 *     recorded) returns the confirmed state and never rebuilds or
 *     re-submits;
 *   - with a `submitted` attempt never builds or broadcasts again —
 *     it resolves the existing submission by checking finalization;
 *   - with a matching, unexpired `prepared` attempt reuses the exact
 *     recorded build (same deployment, same digest, same expected
 *     address);
 *   - with a mismatched or expired `prepared` attempt supersedes it
 *     (old attempt → `failed`, reason `prepared_superseded`) and
 *     prepares fresh;
 *   - with an `unknown` attempt refuses to proceed until the operator
 *     resolves it (supply a tx hash, or confirm the account on chain).
 *
 * The prepared build (unsigned CDI + randomness) is stored in the
 * provisioning record so a crash does not lose it. The randomness is
 * privacy-sensitive (it opens the attribute commitments): it is stored
 * in the provisioning DB, never logged, never printed, never included
 * in an error detail. The build contains no signature and no tx hash.
 *
 * Testnet only. No mainnet, no other network. The builder (step 1)
 * refuses any network that is not the Testnet CAIP-2.
 */

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TransactionExpiry } from '@concordium/web-sdk';
import {
  MAX_CREDENTIAL_INDEX,
  buildAgentCredentialDeployment,
  type AgentCredentialDeploymentBuild,
  type AgentCredentialDeploymentInput,
  type CredentialDeploymentDeps,
  type DeploymentFailureReason,
} from './agentCredentialDeployment.js';

/** Path of the provisioning attempts database inside a state directory. */
export function provisioningDbPath(stateDir: string): string {
  return `${stateDir.replace(/\/$/, '')}/provisioning.db`;
}

/** A prepared build is reusable only if its expiry is still this far out. Mirrors the builder's MIN_EXPIRY_LEAD_SECONDS (60 s). */
export const PREPARED_BUILD_MIN_LEAD_SECONDS = 60;

// ─── credential index domains ───────────────────────────────────────────────
// TWO DIFFERENT NUMBERS, TWO DIFFERENT DOMAINS — never interchangeable.
//
//   IdentityCredentialNumber (0..25, per identity): the credential number
//   passed to the SDK's credential-creation functions
//   (`createCredentialDeploymentPayload`, step 1;
//   `createUnsignedCredentialForExistingAccount`, step 2). The credential
//   id — and therefore the account address (sha256 of the credId) — is
//   derived from (identity, number), so two credentials with the same
//   identity + number collide. Every credential deployment (a new account
//   OR an additional credential on an existing account) consumes one
//   unique identity number. Protocol maximum: 26 numbers per identity
//   (docs.concordium.com: "One identity can have up to 26 accounts";
//   the identity's `max_accounts` commitment; web-sdk v12 passes the
//   number as `credentialNumber` to the WASM `generateUnsignedCredential`,
//   which requires it "in sequence and unused").
//
//   AccountCredentialIndex (per account): the index of a credential ON an
//   account, as it appears in `AccountInfo.accountCredentials` (which
//   always contains index 0 — the account's initial credential) and in
//   the update-credentials payload (`newCredentials: [{ index, cdi }]`).
//   The canonical next index is max(existing indexes) + 1 (node-sdk
//   README: `nextAvailableIndex = Math.max(...Object.keys(
//   accountInfo.accountCredentials).map(Number)) + 1`). It is independent
//   of the identity number used to create the CDI.
//
// The two domains are branded at the type level: a plain `number` cannot
// be passed where the other domain is expected without an explicit,
// validated conversion (`asIdentityCredentialNumber` /
// `asAccountCredentialIndex`). Runtime validation backs the brands up.

/** Identity credential number (0..25, per identity). Consumed by CDI creation only. */
export type IdentityCredentialNumber = number & { readonly __identityCredentialNumber: 'IdentityCredentialNumber' };

/** Account credential index (per account). Consumed by update-credentials payloads and read from AccountInfo. */
export type AccountCredentialIndex = number & { readonly __accountCredentialIndex: 'AccountCredentialIndex' };

/** Maximum identity credential number (0..25 — 26 accounts per identity, protocol rule). */
export const MAX_IDENTITY_CREDENTIAL_NUMBER = MAX_CREDENTIAL_INDEX;

/** Maximum fully-provisioned agents per identity: 26 identity numbers / 2 per agent (agent + recovery). */
export const MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY = 13;

/** The agent credential is always account index 0 (the account's initial credential — AccountInfo always contains index 0). */
export const AGENT_ACCOUNT_CREDENTIAL_INDEX = 0 as AccountCredentialIndex;

/** The recovery credential on a fresh account is always account index 1 (max({0}) + 1). */
export const RECOVERY_ACCOUNT_CREDENTIAL_INDEX = 1 as AccountCredentialIndex;

/** Validate + brand an identity credential number. Returns null on any out-of-range or non-integer input. */
export function asIdentityCredentialNumber(value: unknown): IdentityCredentialNumber | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_CREDENTIAL_INDEX) return null;
  return value as IdentityCredentialNumber;
}

/** Validate + brand an account credential index. The update-credentials payload index is a single byte (0..255). */
export function asAccountCredentialIndex(value: unknown): AccountCredentialIndex | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 255) return null;
  return value as AccountCredentialIndex;
}

// ─── states ─────────────────────────────────────────────────────────────────

export type ProvisioningState =
  | 'not_started'
  | 'prepared'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'unknown';

/** The derived effective state. `payment_ready` is a readiness determination (Workstream D), reported here only when the caller supplies it. */
export type ProvisioningSummaryState = ProvisioningState | 'payment_ready';

export type ProvisioningFailureReason =
  | DeploymentFailureReason
  | 'active_submission_exists'
  | 'active_unknown_attempt_exists'
  | 'already_confirmed'
  | 'prepared_superseded'
  | 'prepared_build_expired'
  | 'invalid_transition'
  | 'attempt_not_found'
  | 'deployment_rejected_on_chain'
  | 'account_not_found_after_finalization'
  | 'account_info_unavailable'
  | 'unexpected_finalized_tx_type'
  | 'ambiguous_confirmation'
  | 'confirmation_unavailable'
  | 'invalid_attempt_record'
  | 'storage_unavailable'
  | 'identity_number_pair_unavailable'
  | 'account_index_invalid'
  | 'account_index_out_of_range'
  | 'credential_id_mismatch'
  | 'credential_id_not_recoverable'
  | 'inconsistent_provisioning_metadata';

/** Allowed transitions on a single attempt. `confirmed` and `failed` are terminal for that attempt. */
const ALLOWED_TRANSITIONS: Record<ProvisioningState, ProvisioningState[]> = {
  not_started: ['prepared'],
  prepared: ['submitted', 'failed', 'unknown'],
  submitted: ['confirmed', 'failed'],
  confirmed: [],
  failed: [],
  unknown: ['submitted', 'confirmed', 'failed'],
};

export function allowedTransition(from: ProvisioningState, to: ProvisioningState): boolean {
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

// ─── records ────────────────────────────────────────────────────────────────

export interface ProvisioningAttempt {
  attemptId: string;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  state: ProvisioningState;
  /** Identity credential number for step 1 (0..25) — the IDENTITY domain, not the account domain. */
  identityCredentialIndex: IdentityCredentialNumber;
  /**
   * Reserved recovery identity number for this attempt (agent number + 1),
   * or null when no recovery credential can be allocated (agent at identity
   * number 25). Recorded at prepare time so the pair is durable and
   * auditable: the attempt is the source of truth for which identity
   * numbers this provisioning reserved. Legacy rows (before this field)
   * read as null.
   */
  recoveryIdentityCredentialIndex: IdentityCredentialNumber | null;
  /** Expected account address from the build (NOT an account until `confirmed`). */
  expectedAccountAddress: string | null;
  credentialId: string | null;
  signDigestHex: string | null;
  /** Agent public key hex (from the build input) — used to match a prepared attempt on re-run. */
  agentPublicKeyHex: string | null;
  /** Owner recovery public key hex (from the build input) — the key step 2 will add; recorded so a re-run with a different recovery key never reuses a stale build. */
  recoveryPublicKeyHex: string | null;
  /** Tx hash once submitted; null before submission. */
  txHash: string | null;
  /** Serialized step-1 build (JSON). Contains privacy-sensitive randomness; never log. */
  buildJson: string | null;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProvisioningEvent {
  at: number;
  attemptId: string;
  walletId: string;
  event: string;
  detail: string;
}

/** Minimal view of a wallet record, for deriving the effective state. The full WalletRecord is structurally compatible. */
export interface ProvisioningWalletView {
  accountAddress: string | null;
  deploymentStatus: string;
}

const PROVISIONING_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS provisioning_attempts (
  attempt_id               TEXT PRIMARY KEY,
  wallet_id                TEXT NOT NULL,
  agent_id                 TEXT NOT NULL,
  owner_wallet_address     TEXT NOT NULL,
  network                  TEXT NOT NULL,
  state                    TEXT NOT NULL,
  identity_credential_index INTEGER NOT NULL,
  recovery_identity_credential_index INTEGER,
  expected_account_address TEXT,
  credential_id            TEXT,
  sign_digest_hex          TEXT,
  agent_public_key_hex     TEXT,
  recovery_public_key_hex  TEXT,
  tx_hash                  TEXT,
  build_json               TEXT,
  failure_reason           TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_provisioning_active_attempt
  ON provisioning_attempts (wallet_id) WHERE state IN ('prepared', 'submitted', 'unknown');
CREATE INDEX IF NOT EXISTS ix_provisioning_wallet ON provisioning_attempts (wallet_id);
CREATE TABLE IF NOT EXISTS provisioning_events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  attempt_id  TEXT NOT NULL,
  wallet_id   TEXT NOT NULL,
  event       TEXT NOT NULL,
  detail      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_provisioning_events_attempt ON provisioning_events (attempt_id);
`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAttempt(row: Record<string, unknown>): ProvisioningAttempt {
  const identityNumber = asIdentityCredentialNumber(row['identity_credential_index']);
  if (identityNumber === null) {
    // A corrupt attempt record must never be silently trusted: the
    // identity number is the key to what was built and submitted.
    throw new Error(`provisioning attempt ${String(row['attempt_id'])} has an invalid identity credential index: ${String(row['identity_credential_index'])}`);
  }
  const recoveryNumber =
    row['recovery_identity_credential_index'] === null || row['recovery_identity_credential_index'] === undefined
      ? null
      : asIdentityCredentialNumber(row['recovery_identity_credential_index']);
  if (row['recovery_identity_credential_index'] !== null && row['recovery_identity_credential_index'] !== undefined && recoveryNumber === null) {
    throw new Error(`provisioning attempt ${String(row['attempt_id'])} has an invalid recovery identity credential index: ${String(row['recovery_identity_credential_index'])}`);
  }
  return {
    attemptId: String(row['attempt_id']),
    walletId: String(row['wallet_id']),
    agentId: String(row['agent_id']),
    ownerWalletAddress: String(row['owner_wallet_address']),
    network: String(row['network']),
    state: row['state'] as ProvisioningState,
    identityCredentialIndex: identityNumber,
    recoveryIdentityCredentialIndex: recoveryNumber,
    expectedAccountAddress: (row['expected_account_address'] as string | null) ?? null,
    credentialId: (row['credential_id'] as string | null) ?? null,
    signDigestHex: (row['sign_digest_hex'] as string | null) ?? null,
    agentPublicKeyHex: (row['agent_public_key_hex'] as string | null) ?? null,
    recoveryPublicKeyHex: (row['recovery_public_key_hex'] as string | null) ?? null,
    txHash: (row['tx_hash'] as string | null) ?? null,
    buildJson: (row['build_json'] as string | null) ?? null,
    failureReason: (row['failure_reason'] as string | null) ?? null,
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
  };
}

/**
 * Additive migration for `provisioning_attempts`: adds the reserved
 * recovery identity number column to databases created before it existed.
 * Existing rows get NULL (legacy attempts predate pair recording — their
 * recovery number is derived as agent + 1 when read, never invented in
 * the stored row). Runs on every open; guarded by a PRAGMA check so it
 * is a no-op once applied.
 */
function migrateProvisioningAttempts(db: DatabaseSync): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(provisioning_attempts)').all() as Array<Record<string, unknown>>).map((c) => String(c['name'])),
  );
  if (!existing.has('recovery_identity_credential_index')) {
    db.exec('ALTER TABLE provisioning_attempts ADD COLUMN recovery_identity_credential_index INTEGER');
  }
}

export class ProvisioningStore {
  private readonly db: DatabaseSync;

  constructor(opts: { path: string }) {
    this.db = new DatabaseSync(opts.path);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(PROVISIONING_SCHEMA);
    migrateProvisioningAttempts(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** The active attempt for a wallet (prepared / submitted / unknown), or null. At most one exists (partial unique index). */
  getActiveAttempt(walletId: string): ProvisioningAttempt | null {
    const row = this.db
      .prepare(`SELECT * FROM provisioning_attempts WHERE wallet_id = ? AND state IN ('prepared', 'submitted', 'unknown') ORDER BY created_at DESC LIMIT 1`)
      .get(walletId) as Record<string, unknown> | undefined;
    return row ? toAttempt(row) : null;
  }

  /** A confirmed attempt for a wallet (the account was created by it), or null. */
  getConfirmedAttempt(walletId: string): ProvisioningAttempt | null {
    const row = this.db
      .prepare(`SELECT * FROM provisioning_attempts WHERE wallet_id = ? AND state = 'confirmed' ORDER BY created_at DESC LIMIT 1`)
      .get(walletId) as Record<string, unknown> | undefined;
    return row ? toAttempt(row) : null;
  }

  getAttempt(attemptId: string): ProvisioningAttempt | null {
    const row = this.db
      .prepare('SELECT * FROM provisioning_attempts WHERE attempt_id = ?')
      .get(attemptId) as Record<string, unknown> | undefined;
    return row ? toAttempt(row) : null;
  }

  listAttempts(walletId: string): ProvisioningAttempt[] {
    const rows = this.db
      .prepare('SELECT * FROM provisioning_attempts WHERE wallet_id = ? ORDER BY created_at')
      .all(walletId) as Record<string, unknown>[];
    return rows.map(toAttempt);
  }

  /**
   * Identity credential numbers consumed by provisioning attempts for an
   * owner on a network (agent + recovery numbers, both domains of the
   * pair), for allocation. The durable source of truth for what this
   * state directory has already reserved — the operator's `--used-indexes`
   * claim is checked against it, never trusted alone.
   *
   * Included: `prepared` (reserved — the build exists and may be
   * submitted), `submitted` and `unknown` (may have landed on chain),
   * `confirmed` (landed), and `failed` attempts with reason
   * `submission_failed` (the tx may have reached the node despite the
   * error — the documented submit-throw ambiguity). Excluded: other
   * `failed` attempts (superseded, build refused, rejected on chain) —
   * their numbers were never consumed on chain and are free again.
   * `excludeWalletId` skips one wallet's own attempts: a wallet's own
   * state machine (`prepareStep1Attempt` reuse / supersede / refuse)
   * governs its own numbers; the collision check is for OTHER wallets
   * on the same identity.
   */
  usedIdentityNumbers(ownerWalletAddress: string, network: string, opts: { excludeWalletId?: string } = {}): IdentityCredentialNumber[] {
    const rows = this.db
      .prepare(`SELECT identity_credential_index, recovery_identity_credential_index, state, failure_reason, wallet_id
                  FROM provisioning_attempts WHERE owner_wallet_address = ? AND network = ?`)
      .all(ownerWalletAddress, network) as Record<string, unknown>[];
    const used = new Set<number>();
    for (const row of rows) {
      if (opts.excludeWalletId !== undefined && String(row['wallet_id']) === opts.excludeWalletId) continue;
      const state = String(row['state']);
      const reason = row['failure_reason'] === null || row['failure_reason'] === undefined ? null : String(row['failure_reason']);
      const consumed =
        state === 'prepared' || state === 'submitted' || state === 'unknown' || state === 'confirmed' ||
        (state === 'failed' && reason === 'submission_failed');
      if (!consumed) continue;
      const agent = asIdentityCredentialNumber(row['identity_credential_index']);
      if (agent !== null) {
        used.add(agent);
        // Legacy rows predate pair recording (recovery number NULL):
        // derive the reserved recovery number as agent + 1, exactly as
        // the pair rule defines it. Never invented in the stored row.
        const recovery = asIdentityCredentialNumber(row['recovery_identity_credential_index']);
        if (recovery !== null) {
          used.add(recovery);
        } else if (agent < MAX_CREDENTIAL_INDEX) {
          used.add(agent + 1);
        }
      }
    }
    return [...used].sort((a, b) => a - b) as IdentityCredentialNumber[];
  }

  events(attemptId: string, limit = 100): ProvisioningEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM provisioning_events WHERE attempt_id = ? ORDER BY seq DESC LIMIT ?')
      .all(attemptId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      at: Number(r['at']),
      attemptId: String(r['attempt_id']),
      walletId: String(r['wallet_id']),
      event: String(r['event']),
      detail: String(r['detail']),
    }));
  }

  /** Insert a new `prepared` attempt. Throws on a storage error (including the active-attempt unique constraint). */
  createPreparedAttempt(args: {
    walletId: string;
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    identityCredentialIndex: IdentityCredentialNumber;
    agentPublicKeyHex: string;
    recoveryPublicKeyHex: string;
    build: AgentCredentialDeploymentBuild;
    nowSec: number;
  }): ProvisioningAttempt {
    const attemptId = randomUUID();
    const buildJson = serializeStep1Build(args.build);
    // The pair is reserved together: the recovery identity number is
    // recorded with the attempt, so allocation is durable and auditable.
    // Null only when the agent number is 25 (no recovery number exists).
    const recoveryIdentityNumber = expectedRecoveryIdentityIndex(args.identityCredentialIndex);
    const attempt: ProvisioningAttempt = {
      attemptId,
      walletId: args.walletId,
      agentId: args.agentId,
      ownerWalletAddress: args.ownerWalletAddress,
      network: args.network,
      state: 'prepared',
      identityCredentialIndex: args.identityCredentialIndex,
      recoveryIdentityCredentialIndex: recoveryIdentityNumber,
      expectedAccountAddress: args.build.expectedAccountAddress,
      credentialId: args.build.credentialId,
      signDigestHex: args.build.signDigestHex,
      agentPublicKeyHex: args.agentPublicKeyHex,
      recoveryPublicKeyHex: args.recoveryPublicKeyHex,
      txHash: null,
      buildJson,
      failureReason: null,
      createdAt: args.nowSec,
      updatedAt: args.nowSec,
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO provisioning_attempts
             (attempt_id, wallet_id, agent_id, owner_wallet_address, network, state,
              identity_credential_index, recovery_identity_credential_index, expected_account_address, credential_id, sign_digest_hex,
              agent_public_key_hex, recovery_public_key_hex,
              tx_hash, build_json, failure_reason, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          attempt.attemptId, attempt.walletId, attempt.agentId, attempt.ownerWalletAddress, attempt.network, attempt.state,
          attempt.identityCredentialIndex, attempt.recoveryIdentityCredentialIndex, attempt.expectedAccountAddress, attempt.credentialId, attempt.signDigestHex,
          attempt.agentPublicKeyHex, attempt.recoveryPublicKeyHex,
          attempt.txHash, attempt.buildJson, attempt.failureReason, attempt.createdAt, attempt.updatedAt,
        );
      this.appendEvent(attemptId, attempt.walletId, 'prepared', `credential index ${attempt.identityCredentialIndex}, recovery identity index ${attempt.recoveryIdentityCredentialIndex ?? 'none (index 25)'}, expected account ${attempt.expectedAccountAddress}`);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return attempt;
  }

  /**
   * Transition an attempt to a new state, enforcing the state machine.
   * The state change and its audit event are one atomic transaction.
   * Throws on an invalid transition or a missing attempt — the caller
   * maps the throw, never silently ignores it.
   */
  transition(
    attemptId: string,
    to: ProvisioningState,
    opts: { txHash?: string; reason?: string; detail?: string; nowSec?: number } = {},
  ): ProvisioningAttempt {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getAttempt(attemptId);
      if (!current) throw new Error(`provisioning attempt not found: ${attemptId}`);
      if (!allowedTransition(current.state, to)) {
        throw new Error(`invalid provisioning transition: ${current.state} -> ${to} (attempt ${attemptId})`);
      }
      const next: ProvisioningAttempt = {
        ...current,
        state: to,
        txHash: opts.txHash !== undefined ? opts.txHash : current.txHash,
        failureReason: to === 'failed' || to === 'unknown' ? (opts.reason ?? current.failureReason) : (to === 'prepared' ? null : current.failureReason),
        updatedAt: nowSec,
      };
      this.db
        .prepare(`UPDATE provisioning_attempts SET state = ?, tx_hash = ?, failure_reason = ?, updated_at = ? WHERE attempt_id = ?`)
        .run(next.state, next.txHash, next.failureReason, next.updatedAt, attemptId);
      this.appendEvent(attemptId, current.walletId, `state:${to}`, opts.detail ?? (opts.reason ? `reason=${opts.reason}` : ''));
      this.db.exec('COMMIT');
      return next;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  private appendEvent(attemptId: string, walletId: string, event: string, detail: string): void {
    this.db
      .prepare(`INSERT INTO provisioning_events (at, attempt_id, wallet_id, event, detail) VALUES (?,?,?,?,?)`)
      .run(Math.floor(Date.now() / 1000), attemptId, walletId, event, detail);
  }
}

// ─── build serialization (exact resume of a prepared build) ────────────────

interface SerializedStep1Build {
  credentialIndex: number;
  expiryEpochSeconds: number;
  unsignedCdi: unknown;
  signDigestHex: string;
  expectedAccountAddress: string;
  credentialId: string;
  deploymentJsonBytes: number;
  blockEnergyNRG: string;
  transactionFeeMicroCcd: string;
  maxEnergyNRG: string | null;
  estimatedFeeMicroCcd: string | null;
  randomness: unknown;
}

/** JSON replacer that preserves bigints (the CDI / randomness may contain them). */
function stringifyWithBigint(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v));
}

/** JSON reviver that restores bigints written by stringifyWithBigint. */
function parseWithBigint<T>(json: string): T {
  return JSON.parse(json, (_key, v) => {
    if (isPlainObject(v) && Object.keys(v).length === 1 && typeof v['$bigint'] === 'string' && /^\d+$/.test(v['$bigint'] as string)) {
      return BigInt(v['$bigint'] as string);
    }
    return v;
  }) as T;
}

/** Serialize a step-1 build for durable storage. Bigints become decimal strings. The randomness is stored, never logged. */
export function serializeStep1Build(build: AgentCredentialDeploymentBuild): string {
  const serialized: SerializedStep1Build = {
    credentialIndex: build.credentialIndex,
    expiryEpochSeconds: build.expiryEpochSeconds,
    unsignedCdi: build.deployment.unsignedCdi,
    signDigestHex: build.signDigestHex,
    expectedAccountAddress: build.expectedAccountAddress,
    credentialId: build.credentialId,
    deploymentJsonBytes: build.deploymentJsonBytes,
    blockEnergyNRG: build.blockEnergyNRG.toString(),
    transactionFeeMicroCcd: build.transactionFeeMicroCcd.toString(),
    maxEnergyNRG: build.maxEnergyNRG === null ? null : build.maxEnergyNRG.toString(),
    estimatedFeeMicroCcd: build.estimatedFeeMicroCcd === null ? null : build.estimatedFeeMicroCcd.toString(),
    randomness: build.randomness,
  };
  return stringifyWithBigint(serialized);
}

/** Deserialize a stored step-1 build. Returns null on any malformed input (fail-closed: the caller prepares fresh). */
export function deserializeStep1Build(json: string | null): AgentCredentialDeploymentBuild | null {
  if (typeof json !== 'string' || json.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = parseWithBigint<unknown>(json);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const credentialIndex = parsed['credentialIndex'];
  const expiryEpochSeconds = parsed['expiryEpochSeconds'];
  const unsignedCdi = parsed['unsignedCdi'];
  const signDigestHex = parsed['signDigestHex'];
  const expectedAccountAddress = parsed['expectedAccountAddress'];
  const credentialId = parsed['credentialId'];
  const deploymentJsonBytes = parsed['deploymentJsonBytes'];
  const blockEnergyNRG = parsed['blockEnergyNRG'];
  const transactionFeeMicroCcd = parsed['transactionFeeMicroCcd'];
  const maxEnergyNRG = parsed['maxEnergyNRG'];
  const estimatedFeeMicroCcd = parsed['estimatedFeeMicroCcd'];
  if (
    typeof credentialIndex !== 'number' || !Number.isInteger(credentialIndex) ||
    typeof expiryEpochSeconds !== 'number' || !Number.isInteger(expiryEpochSeconds) ||
    !isPlainObject(unsignedCdi) ||
    typeof signDigestHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(signDigestHex) ||
    typeof expectedAccountAddress !== 'string' || expectedAccountAddress.length === 0 ||
    typeof credentialId !== 'string' || credentialId.length === 0 ||
    typeof deploymentJsonBytes !== 'number' ||
    typeof blockEnergyNRG !== 'string' || !/^\d+$/.test(blockEnergyNRG) ||
    typeof transactionFeeMicroCcd !== 'string' || !/^\d+$/.test(transactionFeeMicroCcd) ||
    !(maxEnergyNRG === null || typeof maxEnergyNRG === 'string') ||
    !(estimatedFeeMicroCcd === null || (typeof estimatedFeeMicroCcd === 'string' && /^\d+$/.test(estimatedFeeMicroCcd)))
  ) {
    return null;
  }
  let maxEnergy: bigint | null;
  let blockEnergy: bigint;
  let transactionFee: bigint;
  let estimatedFee: bigint | null;
  try {
    if (typeof maxEnergyNRG === 'string') {
      if (!/^\d+$/.test(maxEnergyNRG)) return null;
      maxEnergy = BigInt(maxEnergyNRG);
    } else {
      maxEnergy = null;
    }
    blockEnergy = BigInt(blockEnergyNRG);
    transactionFee = BigInt(transactionFeeMicroCcd);
    estimatedFee = estimatedFeeMicroCcd === null ? null : BigInt(estimatedFeeMicroCcd);
  } catch {
    return null;
  }
  return {
    credentialIndex,
    expiryEpochSeconds,
    deployment: { expiry: TransactionExpiry.fromEpochSeconds(expiryEpochSeconds), unsignedCdi: unsignedCdi as never },
    signDigestHex,
    expectedAccountAddress,
    credentialId,
    deploymentJsonBytes,
    blockEnergyNRG: blockEnergy,
    transactionFeeMicroCcd: transactionFee,
    maxEnergyNRG: maxEnergy,
    estimatedFeeMicroCcd: estimatedFee,
    randomness: parsed['randomness'] ?? null,
  };
}

/** A prepared build is reusable only while its expiry is still safely in the future. */
export function isPreparedBuildUsable(build: AgentCredentialDeploymentBuild, nowSec: number): boolean {
  return build.expiryEpochSeconds > nowSec + PREPARED_BUILD_MIN_LEAD_SECONDS;
}

// ─── identity credential index allocation ───────────────────────────────────

/**
 * The next unused identity credential number (0..25) for a new agent
 * account: the smallest index not in `usedIndexes`. Each agent consumes
 * TWO identity numbers over its full provisioning (account + recovery
 * credential), so the operator's used list MUST include recovery
 * credential numbers, or an account deployment will collide with an
 * earlier recovery credential (same identity + number → same credId).
 * Returns an error when every number 0..25 is used (identity
 * exhausted) or when the used list itself is malformed. A gap in the
 * used list is filled (the smallest unused number wins) — the list is
 * the operator's claim about the chain, and the node is the final
 * authority (a stale list fails at submission, never silently).
 *
 * NOTE: this is the single-number primitive. Provisioning must use
 * `allocateAgentIdentityPair` instead: it reserves the agent AND the
 * recovery number together, so an account is never deployed whose
 * recovery slot is already taken.
 */
export function nextIdentityCredentialIndex(
  usedIndexes: unknown,
): { ok: true; index: IdentityCredentialNumber } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  if (!Array.isArray(usedIndexes)) return { ok: false, reason: 'credential_index_invalid' };
  const used = new Set<number>();
  for (const u of usedIndexes) {
    if (typeof u !== 'number' || !Number.isInteger(u) || u < 0 || u > MAX_CREDENTIAL_INDEX) {
      return { ok: false, reason: 'credential_index_invalid', detail: `used index ${String(u)} is not an integer in 0..${MAX_CREDENTIAL_INDEX}` };
    }
    used.add(u);
  }
  for (let i = 0; i <= MAX_CREDENTIAL_INDEX; i++) {
    if (!used.has(i)) return { ok: true, index: i as IdentityCredentialNumber };
  }
  return { ok: false, reason: 'credential_index_out_of_range', detail: `all identity credential indexes 0..${MAX_CREDENTIAL_INDEX} are used` };
}

/** A reserved identity-number pair for one fully-provisioned agent: the agent number and its recovery number (agent + 1). */
export interface AgentIdentityPair {
  agentIdentityNumber: IdentityCredentialNumber;
  recoveryIdentityNumber: IdentityCredentialNumber;
}

/**
 * Allocate the next identity-number PAIR for a new fully-provisioned
 * agent: the smallest agent number N (0..24) such that BOTH N and N+1
 * are unused. Reserving the two numbers together is what makes
 * allocation safe: an account is never deployed whose recovery slot is
 * already taken, and two agents can never collide on either number.
 *
 * Capacity: 26 identity numbers / 2 per agent = at most 13
 * fully-provisioned agents per identity
 * (`MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY`). When no pair is free
 * the identity is exhausted for provisioning — the caller must use a
 * different identity (or accept an account without recovery, which can
 * never become payment-ready). A gap in the used list is filled (the
 * smallest free pair wins); pairs need not be even-aligned — any N with
 * N and N+1 free is a valid pair. Returns an error when the used list
 * itself is malformed.
 */
export function allocateAgentIdentityPair(
  usedIndexes: unknown,
): { ok: true; pair: AgentIdentityPair } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  if (!Array.isArray(usedIndexes)) return { ok: false, reason: 'credential_index_invalid' };
  const used = new Set<number>();
  for (const u of usedIndexes) {
    if (typeof u !== 'number' || !Number.isInteger(u) || u < 0 || u > MAX_CREDENTIAL_INDEX) {
      return { ok: false, reason: 'credential_index_invalid', detail: `used index ${String(u)} is not an integer in 0..${MAX_CREDENTIAL_INDEX}` };
    }
    used.add(u);
  }
  for (let n = 0; n < MAX_CREDENTIAL_INDEX; n++) {
    if (!used.has(n) && !used.has(n + 1)) {
      return {
        ok: true,
        pair: { agentIdentityNumber: n as IdentityCredentialNumber, recoveryIdentityNumber: (n + 1) as IdentityCredentialNumber },
      };
    }
  }
  return {
    ok: false,
    reason: 'identity_number_pair_unavailable',
    detail: `no free identity-number pair (agent N, recovery N+1) remains on this identity — at most ${MAX_FULLY_PROVISIONED_AGENTS_PER_IDENTITY} fully-provisioned agents per identity (26 identity numbers / 2 per agent)`,
  };
}

/** Whether a given agent identity number can be provisioned with its recovery number (both free). */
export function isIdentityNumberPairAvailable(usedIndexes: unknown, agentIdentityNumber: number): boolean {
  if (!Array.isArray(usedIndexes)) return false;
  const used = new Set(usedIndexes);
  return (
    Number.isInteger(agentIdentityNumber) &&
    agentIdentityNumber >= 0 &&
    agentIdentityNumber < MAX_CREDENTIAL_INDEX &&
    !used.has(agentIdentityNumber) &&
    !used.has(agentIdentityNumber + 1)
  );
}

/**
 * Validate an explicit identity-number pair (agent N, recovery N+1)
 * against the used list. Refuses: a non-integer or out-of-range number,
 * a recovery number that is not agent + 1, or either number already
 * used. The used list is the operator's claim about the chain (merged
 * with the durable provisioning attempts by the caller); the node is
 * the final authority at submission.
 */
export function validateIdentityNumberPair(
  agentIdentityNumber: unknown,
  recoveryIdentityNumber: unknown,
  usedIndexes: unknown,
): { ok: true; pair: AgentIdentityPair } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  const agent = asIdentityCredentialNumber(agentIdentityNumber);
  const recovery = asIdentityCredentialNumber(recoveryIdentityNumber);
  if (agent === null || recovery === null) {
    return { ok: false, reason: 'credential_index_invalid', detail: `identity numbers must be integers in 0..${MAX_CREDENTIAL_INDEX}` };
  }
  if (recovery !== agent + 1) {
    return { ok: false, reason: 'credential_index_invalid', detail: `recovery identity number must be agent identity number + 1 (got agent ${agent}, recovery ${recovery})` };
  }
  if (!Array.isArray(usedIndexes)) return { ok: false, reason: 'credential_index_invalid', detail: 'used identity numbers must be an array' };
  const used = new Set<number>();
  for (const u of usedIndexes) {
    if (typeof u !== 'number' || !Number.isInteger(u) || u < 0 || u > MAX_CREDENTIAL_INDEX) {
      return { ok: false, reason: 'credential_index_invalid', detail: `used index ${String(u)} is not an integer in 0..${MAX_CREDENTIAL_INDEX}` };
    }
    used.add(u);
  }
  if (used.has(agent)) return { ok: false, reason: 'credential_index_already_used', detail: `agent identity number ${agent} is already used on this identity` };
  if (used.has(recovery)) {
    return { ok: false, reason: 'identity_number_pair_unavailable', detail: `recovery identity number ${recovery} is already used on this identity — the account at identity number ${agent} could never get a recovery credential` };
  }
  return { ok: true, pair: { agentIdentityNumber: agent, recoveryIdentityNumber: recovery } };
}

/**
 * The next ACCOUNT credential index for a new credential on an account:
 * max(existing account indexes) + 1 — the node-sdk README's canonical
 * pattern (`nextAvailableIndex = Math.max(...Object.keys(
 * accountInfo.accountCredentials).map(Number)) + 1`). This is the
 * ACCOUNT domain: it is derived from the account's on-chain credential
 * set, never from the identity number used to create the CDI. For a
 * fresh account (indexes {0}) the next index is 1, whatever the
 * identity number is. Gaps in the existing indexes are NOT filled —
 * the next index is always max + 1. Refuses: a malformed list, an
 * empty list, a set with no index 0 (every account has an initial
 * credential at index 0 — its absence means the account info is
 * inconsistent), or a max + 1 above 255 (the payload index is a byte).
 */
export function nextAccountCredentialIndex(
  existingAccountIndexes: unknown,
): { ok: true; index: AccountCredentialIndex } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  if (!Array.isArray(existingAccountIndexes)) return { ok: false, reason: 'account_index_invalid', detail: 'existing account credential indexes must be an array' };
  if (existingAccountIndexes.length === 0) return { ok: false, reason: 'account_index_invalid', detail: 'the account has no credentials' };
  const indexes = new Set<number>();
  for (const i of existingAccountIndexes) {
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i > 255) {
      return { ok: false, reason: 'account_index_invalid', detail: `account credential index ${String(i)} is not an integer in 0..255` };
    }
    indexes.add(i);
  }
  if (!indexes.has(0)) {
    return { ok: false, reason: 'account_index_invalid', detail: 'the account has no credential at index 0 — the account info is inconsistent (every account has an initial credential at index 0)' };
  }
  const next = Math.max(...indexes) + 1;
  if (next > 255) {
    return { ok: false, reason: 'account_index_out_of_range', detail: `the next account credential index ${next} exceeds the payload byte limit (255)` };
  }
  return { ok: true, index: next as AccountCredentialIndex };
}

/**
 * The identity number the recovery credential is expected to use for an
 * account deployed at `identityCredentialIndex` (the existing rule:
 * agent index + 1). Returns null when no recovery credential can be
 * allocated — an account at identity index 25 cannot have a recovery
 * credential (25 + 1 = 26 is out of range), so it can never become
 * payment-ready. This is a hard constraint of the current two-step
 * model, not a bug in the caller.
 */
export function expectedRecoveryIdentityIndex(identityCredentialIndex: number): IdentityCredentialNumber | null {
  if (!Number.isInteger(identityCredentialIndex) || identityCredentialIndex < 0 || identityCredentialIndex > MAX_CREDENTIAL_INDEX) return null;
  const next = identityCredentialIndex + 1;
  return next > MAX_CREDENTIAL_INDEX ? null : (next as IdentityCredentialNumber);
}

// ─── derived effective state ────────────────────────────────────────────────

/**
 * Derive the effective provisioning state from the wallet record, the
 * active attempt, and an optional explicit readiness result (Workstream
 * D's `getPaymentReadiness`, passed in by the caller — never computed
 * here). The address rule: `accountAddress` is non-null ONLY for
 * `confirmed` or `payment_ready`. Every other state reports null,
 * even when a `prepared` attempt carries an expected address or a
 * `submitted` attempt carries a tx hash.
 */
export function deriveProvisioningState(
  wallet: ProvisioningWalletView | null,
  attempt: ProvisioningAttempt | null,
  readiness?: { ready: boolean },
): { state: ProvisioningSummaryState; accountAddress: string | null; detail: string } {
  const walletConfirmed =
    wallet !== null &&
    wallet.accountAddress !== null &&
    (wallet.deploymentStatus === 'step1_deployed' || wallet.deploymentStatus === 'step2_deployed');
  if (walletConfirmed) {
    const address = wallet.accountAddress as string;
    if (readiness?.ready === true) {
      return { state: 'payment_ready', accountAddress: address, detail: 'account confirmed on chain and readiness reports ready' };
    }
    return { state: 'confirmed', accountAddress: address, detail: 'account confirmed on chain (wallet record)' };
  }
  if (attempt !== null && attempt.state === 'confirmed') {
    // The attempt is confirmed but the wallet record has no address:
    // a record inconsistency (the wallet recording must precede the
    // attempt transition). Report the attempt's address — it IS
    // authoritative chain evidence — and flag the repair needed.
    const address = attempt.expectedAccountAddress;
    if (address !== null) {
      if (readiness?.ready === true) {
        return { state: 'payment_ready', accountAddress: address, detail: 'attempt confirmed on chain, but the wallet record has no address — repair the wallet record' };
      }
      return { state: 'confirmed', accountAddress: address, detail: 'attempt confirmed on chain, but the wallet record has no address — repair the wallet record' };
    }
    return { state: 'confirmed', accountAddress: null, detail: 'attempt confirmed but no expected address was recorded — repair the records' };
  }
  if (attempt === null) {
    return { state: 'not_started', accountAddress: null, detail: 'no provisioning attempt recorded and no account on the wallet record' };
  }
  switch (attempt.state) {
    case 'prepared':
      return {
        state: 'prepared',
        accountAddress: null,
        detail: `build prepared (identity credential number ${attempt.identityCredentialIndex}, reserved recovery identity number ${attempt.recoveryIdentityCredentialIndex ?? 'none — identity number 25 has no recovery number'}, expected account ${attempt.expectedAccountAddress ?? 'unknown'}), nothing submitted`,
      };
    case 'submitted':
      return { state: 'submitted', accountAddress: null, detail: `deployment submitted (tx ${attempt.txHash ?? 'unknown'}), finalization not confirmed — outcome unknown` };
    case 'unknown':
      return { state: 'unknown', accountAddress: null, detail: 'submission outcome could not be determined — resolve before any further action' };
    case 'failed':
      return { state: 'failed', accountAddress: null, detail: `provisioning failed (${attempt.failureReason ?? 'no reason recorded'}) — a retry is possible with a fresh attempt` };
    case 'confirmed':
      return { state: 'confirmed', accountAddress: null, detail: 'attempt confirmed but no expected address was recorded — repair the records' };
    default:
      return { state: 'unknown', accountAddress: null, detail: 'unrecognized attempt state' };
  }
}

// ─── prepare (step 1) ───────────────────────────────────────────────────────

export interface PrepareStep1Args {
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  buildInput: AgentCredentialDeploymentInput;
  buildDeps?: CredentialDeploymentDeps;
  now?: () => number;
}

export type PrepareStep1Result =
  | { ok: true; attempt: ProvisioningAttempt; reused: boolean; build: AgentCredentialDeploymentBuild }
  | { ok: false; reason: ProvisioningFailureReason; detail?: string };

/**
 * Prepare a step-1 deployment for a wallet: build (via the existing
 * step-1 builder) and record a `prepared` attempt — or reuse a
 * matching, unexpired `prepared` attempt. Refuses when the wallet is
 * already confirmed, when a submission is in flight, or when an
 * `unknown` attempt needs operator resolution first. A build failure
 * records NOTHING (there is nothing to resume). The caller (deploy
 * script) records a wallet-level `failed` status in broadcast mode,
 * as it does today.
 */
export function prepareStep1Attempt(store: ProvisioningStore, args: PrepareStep1Args): PrepareStep1Result {
  const nowSec = Math.floor((args.now ?? (() => Date.now()))() / 1000);
  if (store.getConfirmedAttempt(args.walletId) !== null) {
    return { ok: false, reason: 'already_confirmed', detail: `wallet ${args.walletId} already has a confirmed provisioning attempt` };
  }
  const active = store.getActiveAttempt(args.walletId);
  if (active !== null) {
    if (active.state === 'submitted') {
      return { ok: false, reason: 'active_submission_exists', detail: `wallet ${args.walletId} has a submitted attempt ${active.attemptId} (tx ${active.txHash ?? 'unknown'}) — resolve it before preparing again` };
    }
    if (active.state === 'unknown') {
      return { ok: false, reason: 'active_unknown_attempt_exists', detail: `wallet ${args.walletId} has an attempt ${active.attemptId} in state 'unknown' — resolve it before preparing again` };
    }
    // active.state === 'prepared': reuse it only when it is the SAME
    // provisioning (same credential index, same agent key, same recovery
    // key, same owner, same network) AND its build is still unexpired.
    // A prepared build is a function of (identity, index, agent key);
    // the recovery key is not in the step-1 CDI, so it is checked
    // against the attempt record instead. Any mismatch → supersede
    // (old attempt → failed) and build fresh.
    const existingBuild = deserializeStep1Build(active.buildJson);
    const sameInvocation =
      existingBuild !== null &&
      active.identityCredentialIndex === args.buildInput.credentialIndex &&
      active.agentPublicKeyHex !== null &&
      active.agentPublicKeyHex.toLowerCase() === args.buildInput.agentPublicKeyHex.toLowerCase() &&
      active.recoveryPublicKeyHex !== null &&
      active.recoveryPublicKeyHex.toLowerCase() === args.buildInput.recoveryPublicKeyHex.toLowerCase() &&
      active.ownerWalletAddress === args.ownerWalletAddress &&
      active.network === args.network;
    if (existingBuild !== null && sameInvocation && isPreparedBuildUsable(existingBuild, nowSec)) {
      return { ok: true, attempt: active, reused: true, build: existingBuild };
    }
    // Mismatched or expired prepared build: supersede it, then build fresh.
    try {
      store.transition(active.attemptId, 'failed', {
        reason: 'prepared_superseded',
        detail: existingBuild === null ? 'stored build unreadable' : !isPreparedBuildUsable(existingBuild, nowSec) ? 'prepared build expired' : 'prepared build does not match this invocation',
        nowSec,
      });
    } catch (e) {
      return { ok: false, reason: 'storage_unavailable', detail: `could not supersede the stale prepared attempt: ${(e as Error).message}` };
    }
  }
  const built = buildAgentCredentialDeployment(args.buildInput, args.buildDeps ?? {});
  if (!built.ok) {
    return { ok: false, reason: built.reason, detail: built.detail };
  }
  const build = built.build;
  // The builder validated the identity number (0..25); brand it at
  // this boundary so the two index domains cannot be confused downstream.
  const identityNumber = asIdentityCredentialNumber(build.credentialIndex);
  if (identityNumber === null) {
    return { ok: false, reason: 'credential_index_invalid', detail: `the step-1 build carries an invalid identity credential index: ${String(build.credentialIndex)}` };
  }
  let attempt: ProvisioningAttempt;
  try {
    attempt = store.createPreparedAttempt({
      walletId: args.walletId,
      agentId: args.agentId,
      ownerWalletAddress: args.ownerWalletAddress,
      network: args.network,
      identityCredentialIndex: identityNumber,
      agentPublicKeyHex: args.buildInput.agentPublicKeyHex,
      recoveryPublicKeyHex: args.buildInput.recoveryPublicKeyHex,
      build,
      nowSec,
    });
  } catch (e) {
    return { ok: false, reason: 'storage_unavailable', detail: `could not record the prepared attempt: ${(e as Error).message}` };
  }
  return { ok: true, attempt, reused: false, build };
}

/**
 * Record a submission: transition a `prepared` attempt to `submitted`
 * with the tx hash. This MUST be called immediately after the submit
 * call returns, before waiting for finalization — so a crash or a
 * timeout never loses the hash. Only a `prepared` attempt can be
 * submitted; anything else is refused (no double submission).
 */
export function submitStep1Attempt(
  store: ProvisioningStore,
  attemptId: string,
  txHash: string,
  nowSec?: number,
): { ok: true; attempt: ProvisioningAttempt } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  let attempt: ProvisioningAttempt;
  try {
    attempt = store.transition(attemptId, 'submitted', { txHash, detail: `submitted tx ${txHash}`, nowSec });
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes('attempt not found')) return { ok: false, reason: 'attempt_not_found', detail: message };
    if (message.includes('invalid provisioning transition')) {
      return { ok: false, reason: 'invalid_transition', detail: message };
    }
    return { ok: false, reason: 'storage_unavailable', detail: message };
  }
  return { ok: true, attempt };
}

// ─── confirmation (step 1) ─────────────────────────────────────────────────

export interface Step1ChainClient {
  /** `getBlockItemStatus` — returns the SDK BlockItemStatus, or undefined when the tx is unknown to the node. Throws when the node is unreachable. */
  getBlockItemStatus(txHash: string): Promise<unknown>;
  /** `getAccountInfo` — returns the account info object, or a non-object when the account does not exist. Throws when the node is unreachable. */
  getAccountInfo(address: string): Promise<unknown>;
}

export type Step1ConfirmationValue = 'confirmed' | 'pending' | 'failed' | 'unknown';

export interface Step1ConfirmationOutcome {
  outcome: Step1ConfirmationValue;
  reason?: string;
  detail: string;
  /** Block hash of the finalized block, when the tx finalized. */
  blockHash: string | null;
  /** Account address from the finalized AccountCreation summary, when present. */
  finalizedAddress: string | null;
}

function accountAddressFromInfo(info: unknown, expectedAddress: string): { matches: boolean; address: string | null; reason?: string } {
  if (!isPlainObject(info)) return { matches: false, address: null, reason: 'account_not_found' };
  const returnedAddress = info['accountAddress'];
  if (returnedAddress === undefined || returnedAddress === null) {
    return { matches: false, address: null, reason: 'ambiguous_account_info' };
  }
  // The translated SDK shape carries the address as a string; tolerate
  // an AccountAddress object by stringifying through base58 when needed.
  // (The web-sdk `AccountAddress` type is a string alias in v12, so the
  // string branch is the live one; the object branch is defensive.)
  let returnedBase58: string | null = null;
  if (typeof returnedAddress === 'string') {
    returnedBase58 = returnedAddress;
  } else if (isPlainObject(returnedAddress) && typeof returnedAddress['address'] === 'string') {
    returnedBase58 = returnedAddress['address'] as string;
  }
  if (returnedBase58 === null) return { matches: false, address: null, reason: 'ambiguous_account_info' };
  return { matches: returnedBase58 === expectedAddress, address: returnedBase58, reason: returnedBase58 === expectedAddress ? undefined : 'account_mismatch' };
}

/**
 * Confirm a submitted step-1 deployment against the chain. PURE: it
 * reads the chain and reports an outcome; it never mutates state. The
 * caller transitions the attempt (and records the wallet address)
 * based on the outcome.
 *
 *   - `confirmed`: the tx finalized with a successful AccountCreation
 *     outcome AND `getAccountInfo` returns the account at the expected
 *     address. Only this outcome authorizes recording the address.
 *   - `pending`: received / committed / not yet visible — the tx may
 *     still finalize. The attempt stays `submitted`.
 *   - `failed`: the tx finalized as rejected, the finalized tx is not
 *     an account creation, or the finalized account is not on chain.
 *     (A `getAccountInfo` THROW is `unknown`, not `failed` — a transient
 *     node error at that moment must not be misread as a missing account.)
 *   - `unknown`: the node could not be reached, or the finalized
 *     outcome could not be interpreted. Never claim confirmed, never
 *     claim failed, never re-broadcast.
 */
export async function confirmStep1Attempt(
  client: Step1ChainClient,
  attempt: ProvisioningAttempt,
): Promise<Step1ConfirmationOutcome> {
  const txHash = attempt.txHash;
  const expectedAddress = attempt.expectedAccountAddress;
  if (typeof txHash !== 'string' || txHash.length === 0) {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: 'attempt has no tx hash to confirm', blockHash: null, finalizedAddress: null };
  }
  if (typeof expectedAddress !== 'string' || expectedAddress.length === 0) {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: 'attempt has no expected account address', blockHash: null, finalizedAddress: null };
  }
  let status: unknown;
  try {
    status = await client.getBlockItemStatus(txHash);
  } catch {
    return { outcome: 'unknown', reason: 'confirmation_unavailable', detail: `getBlockItemStatus(${txHash}) threw — node unreachable or request failed`, blockHash: null, finalizedAddress: null };
  }
  if (status === undefined || status === null) {
    return { outcome: 'pending', detail: `tx ${txHash} is not known to the node yet`, blockHash: null, finalizedAddress: null };
  }
  if (!isPlainObject(status)) {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: 'getBlockItemStatus returned an uninterpretable value', blockHash: null, finalizedAddress: null };
  }
  const state = status['status'];
  if (state === 'received' || state === 'committed') {
    return { outcome: 'pending', detail: `tx ${txHash} is ${String(state)} — not finalized yet`, blockHash: null, finalizedAddress: null };
  }
  if (state !== 'finalized') {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: `getBlockItemStatus returned an unknown status: ${String(state)}`, blockHash: null, finalizedAddress: null };
  }
  // Finalized: read the outcome summary.
  const outcomeBlock = status['outcome'];
  const blockHash = isPlainObject(outcomeBlock) && typeof outcomeBlock['blockHash'] === 'string' ? (outcomeBlock['blockHash'] as string) : null;
  const summary = isPlainObject(outcomeBlock) ? outcomeBlock['summary'] : undefined;
  if (summary === null || summary === undefined) {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: `tx ${txHash} finalized but its outcome summary is uninterpretable (upward-incompatible)`, blockHash, finalizedAddress: null };
  }
  if (!isPlainObject(summary)) {
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: `tx ${txHash} finalized but its outcome summary is not an object`, blockHash, finalizedAddress: null };
  }
  // A rejected transaction: type 'accountTransaction', transactionType 'failed'.
  if (summary['type'] === 'accountTransaction' && summary['transactionType'] === 'failed') {
    const rejectReason = isPlainObject(summary['rejectReason']) ? JSON.stringify(summary['rejectReason']) : String(summary['rejectReason'] ?? 'unknown');
    return { outcome: 'failed', reason: 'deployment_rejected_on_chain', detail: `tx ${txHash} finalized as rejected: ${rejectReason}`.slice(0, 300), blockHash, finalizedAddress: null };
  }
  if (summary['type'] !== 'accountCreation') {
    // Forward-compatible node summaries must never be treated as a
    // definitive failure: that would free the identity number and permit
    // a second deployment while the original may have succeeded.
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: `tx ${txHash} finalized with an unrecognized summary type ${String(summary['type'])} — outcome not determined`, blockHash, finalizedAddress: null };
  }
  // AccountCreation summary: cross-check its address against the expected address.
  const finalizedAddress = typeof summary['address'] === 'string' ? (summary['address'] as string) : null;
  if (finalizedAddress !== null && finalizedAddress !== expectedAddress) {
    return { outcome: 'failed', reason: 'account_not_found_after_finalization', detail: `tx ${txHash} finalized an account creation for ${finalizedAddress}, not the expected ${expectedAddress}`, blockHash, finalizedAddress };
  }
  // Authoritative confirmation: the account must exist on chain at the expected address.
  let info: unknown;
  try {
    info = await client.getAccountInfo(expectedAddress);
  } catch {
    return { outcome: 'unknown', reason: 'account_info_unavailable', detail: `tx ${txHash} finalized, but getAccountInfo(${expectedAddress}) threw — node unreachable; the account may exist, do not assume either way`, blockHash, finalizedAddress };
  }
  const accountCheck = accountAddressFromInfo(info, expectedAddress);
  if (!accountCheck.matches) {
    if (accountCheck.reason === 'account_not_found') {
      return { outcome: 'failed', reason: 'account_not_found_after_finalization', detail: `tx ${txHash} finalized but account ${expectedAddress} is not on chain`, blockHash, finalizedAddress };
    }
    return { outcome: 'unknown', reason: 'ambiguous_confirmation', detail: `tx ${txHash} finalized but the account info is ambiguous (${accountCheck.reason ?? 'unknown'})`, blockHash, finalizedAddress };
  }
  return { outcome: 'confirmed', detail: `tx ${txHash} finalized; account ${expectedAddress} exists on chain`, blockHash, finalizedAddress };
}
