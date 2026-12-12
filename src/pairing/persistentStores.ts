/**
 * Launcher wiring for durable pairing + permission state (T2.1).
 *
 * The local pairing-server launcher calls `createPersistentStores()` instead
 * of constructing `PairingStore` / `PermissionManager` itself, so the running
 * server uses the SQLite-backed stores from T2 rather than silently defaulting
 * to in-memory stores.
 *
 * Fail-closed by construction: `openStateDb` throws when the file cannot be
 * opened or a migration fails, and this module has no in-memory fallback
 * anywhere. A throw aborts server startup (the launcher's `main().catch`
 * logs it and exits 1). The database is never overwritten or deleted: the
 * migration only creates missing tables and leaves existing rows untouched.
 *
 * Both stores share one database file (two connections, one file — the shape
 * T2's concurrency tests prove). Challenges stay in-memory inside the stores
 * by design (T2): a restart invalidates them fail-closed.
 *
 * Path resolution:
 *   - `AGENTTRUST_STATE_DB` (explicit override, resolved against the current
 *     working directory when relative).
 *   - Otherwise `<stateDir>/pairing-permissions.db`, where `stateDir` is the
 *     AgentTrust state directory — the repo root, the same directory that
 *     holds `wallets.db` (see `scripts/pairing-server.mts`).
 * The parent directory is created when needed. A path that names an existing
 * directory is refused with a clear, secret-free error before anything is
 * opened.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PairingStore } from './pairing.js';
import { PermissionManager, type PermissionManagerOptions } from './permissions.js';
import { SqlitePairingBackend } from './pairingSqlite.js';
import { SqlitePermissionBackend } from './permissionsSqlite.js';
import { SessionManager, validateSessionTtl, MIN_SESSION_TTL_SECONDS, MAX_SESSION_TTL_SECONDS } from './sessions.js';
import { SqliteSessionBackend } from './sessionsSqlite.js';
import { OwnerAuthorizationStore } from './ownerAuthorization.js';
import { RuntimeRegistry } from './runtimeRegistry.js';
import { SqliteRuntimeBackend } from './runtimeSqlite.js';
import { SkillRegistry } from './skillRegistry.js';
import { SqliteSkillRegistryBackend } from './skillSqlite.js';
import type { WalletRecord } from './walletStore.js';

/** Environment override for the state-database file. */
export const STATE_DB_ENV = 'AGENTTRUST_STATE_DB';
/** Default file name under the AgentTrust state directory. */
export const STATE_DB_FILE = 'pairing-permissions.db';
/** Environment override for the session TTL, in seconds. */
export const SESSION_TTL_ENV = 'AGENTTRUST_SESSION_TTL';

/**
 * Resolve the state-database path. Throws (before opening anything) when the
 * resolved path names an existing directory, or when the parent directory
 * cannot be created.
 */
export function resolveStateDbPath(stateDir: string): string {
  const override = process.env[STATE_DB_ENV];
  const path =
    override !== undefined && override.trim() !== '' ? resolve(override) : join(stateDir, STATE_DB_FILE);
  if (existsSync(path) && statSync(path).isDirectory()) {
    throw new Error(`${STATE_DB_ENV} points to a directory, not a file: ${path}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

export interface PersistentStores {
  /** The single database file all three stores share. */
  stateDbPath: string;
  store: PairingStore;
  permissions: PermissionManager;
  sessions: SessionManager;
  /** Owner authorization independent from provider pairing. */
  ownerAuthorizations: OwnerAuthorizationStore;
  /** Runtime registry: persistent registration + heartbeat liveness. */
  runtimes: RuntimeRegistry;
  /** Skills registry: versioned manifests, lifecycle and per-agent grants. */
  skills: SkillRegistry;
  /** The TTL the session manager issues sessions with (validated). */
  sessionTtlSeconds: number;
  /** Close all three stores (idempotent; closes each even if another throws). */
  close(): void;
}

/**
 * Source of truth for wallet verification at grant time.
 *
 * Satisfied by `AgenticWalletManager` (`src/pairing/agenticWallet.ts`): the
 * wallet record comes from the durable `WalletStore` (`findByAgent`, keyed
 * by agent id) and the readiness evidence comes from `getPaymentReadiness`,
 * which is computed at read time from the record + signing-service probes +
 * the permission store. The interface is structural so this module does not
 * import the manager (the manager imports `permissions.ts`, and an import
 * the other way would be a cycle).
 */
export interface WalletVerificationSource {
  findByAgent(
    agentId: string,
    network: string,
  ): { ok: true; wallet: WalletRecord } | { ok: false; reason: 'wallet_not_found' | 'ambiguous_wallet' };
  getPaymentReadiness(walletId: string): { ready: boolean; missing: string[] };
}

/**
 * Readiness conditions the grant-time hook enforces. The remaining
 * `PaymentReadiness` conditions are deliberately NOT in this set:
 * - `policy` — the grant itself creates the policy. Requiring a policy
 *   before the first grant would make the first grant impossible.
 * - `sponsor` — a facilitator property, not a wallet property. A
 *   temporarily-down facilitator must not block durable authorization;
 *   payments still fail closed at payment time (facilitator verify/settle).
 * `account` and `agent_credential` share one refusal reason: both mean the
 * agent account is not deployed on chain.
 */
export const WALLET_VERIFICATION_CONDITIONS = [
  'account',
  'agent_credential',
  'recovery_credential',
  'signing_key',
  'signing_binding',
  'suspension',
  'network',
  'funded',
] as const;

const WALLET_VERIFICATION_REASONS: Record<string, string> = {
  account: 'account_not_deployed',
  agent_credential: 'account_not_deployed',
  recovery_credential: 'recovery_credential_not_verified',
  signing_key: 'signing_key_missing',
  signing_binding: 'signing_binding_mismatch',
  suspension: 'wallet_suspended',
  network: 'network_mismatch',
  funded: 'wallet_not_funded',
};

/**
 * Build the production `verifyWallet` hook for a `PermissionManager`.
 * `getSource` is a resolver, not a value: the launcher declares the wallet
 * manager binding before the persistent stores are constructed (the manager
 * needs the factory's `permissions` + pairing store), so the hook reads the
 * binding at grant time, after startup completes. A `null` source, a
 * missing wallet, an unreadable store, or any throw inside the check fails
 * closed with `wallet_verification_unavailable` — an autonomous
 * (`bounded_auto`) policy can never be granted against an unverified agent
 * wallet. The hook never consults the facilitator and never signs anything.
 */
export function createWalletVerificationHook(
  getSource: () => WalletVerificationSource | null,
): NonNullable<PermissionManagerOptions['verifyWallet']> {
  return ({ walletAddress, agentId, network }) => {
    try {
      const source = getSource();
      if (source === null) return { ok: false, reason: 'wallet_verification_unavailable' };
      // Wallet resolved by agent id; the grant-time address must then
      // equal the resolved wallet's owner (the provisioning authorizer).
      // A grantor who is not the authorizer never verifies a wallet.
      const found = source.findByAgent(agentId, network);
      if (!found.ok) return { ok: false, reason: found.reason };
      const wallet = found.wallet;
      if (wallet.ownerWalletAddress !== walletAddress) return { ok: false, reason: 'owner_mismatch' };
      // Record status first: it is the precise refusal (a revoked wallet's
      // readiness would also report a signing-binding mismatch, which is
      // true but less precise than the revocation itself).
      if (wallet.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
      if (wallet.status === 'paused') return { ok: false, reason: 'wallet_suspended' };
      if (wallet.status === 'recovery_required') return { ok: false, reason: 'wallet_recovery_required' };
      const readiness = source.getPaymentReadiness(wallet.walletId);
      for (const condition of WALLET_VERIFICATION_CONDITIONS) {
        if (readiness.missing.includes(condition)) {
          const reason = WALLET_VERIFICATION_REASONS[condition];
          // The map covers every condition by construction; an absent entry
          // would be a code bug, so fail closed rather than grant.
          if (reason === undefined) return { ok: false, reason: 'wallet_verification_unavailable' };
          return { ok: false, reason };
        }
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'wallet_verification_unavailable' };
    }
  };
}

export interface PersistentStoresOptions {
  /** Session TTL in seconds. Default 3600. Invalid values throw. */
  sessionTtlSeconds?: number;
  /**
   * Wallet verification hook for the permission manager.
   * When wired, `grantPermission` / `grantBoundedAutoPolicy` refuse a grant
   * against an unverified agent wallet (missing, wrong owner, revoked,
   * paused, undeployed account, unverified recovery credential, missing
   * signing key, signing-binding mismatch, suspended, network mismatch,
   * unfunded) — see `createWalletVerificationHook`. When omitted the
   * manager keeps its legacy behaviour (no wallet check; the readiness
   * gate remains the backstop) and existing callers are unchanged.
   */
  verifyWallet?: PermissionManagerOptions['verifyWallet'];
  /**
   * Expected owner primary account for the owner-authorization store.
   * When set, only this account may hold an owner authorization grant
   * (the store refuses any other wallet with `owner_account_mismatch`).
   * When unset the store keeps its legacy behaviour (any wallet may be
   * authorized). The launcher passes the configured primary account.
   */
  ownerAuthorizationAllowedOwner?: string;
}

/**
 * Resolve the session TTL in seconds: an explicit option wins, else
 * AGENTTRUST_SESSION_TTL, else undefined (the manager's 3600s default).
 * An invalid value throws — fail fast at startup, consistent with the
 * payTo guard posture. The launcher passes no option, so the environment
 * drives the production TTL.
 */
export function resolveSessionTtlSeconds(opts: PersistentStoresOptions = {}): number | undefined {
  if (opts.sessionTtlSeconds !== undefined) return validateSessionTtl(opts.sessionTtlSeconds);
  const raw = process.env[SESSION_TTL_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    return validateSessionTtl(Number(raw.trim()));
  } catch {
    throw new Error(
      `${SESSION_TTL_ENV} must be an integer number of seconds between ${MIN_SESSION_TTL_SECONDS} and ${MAX_SESSION_TTL_SECONDS} (got '${raw.trim()}')`,
    );
  }
}

/**
 * Open the state database and construct the SQLite-backed stores that share
 * it. Throws when the database cannot be opened or migrated, or when the
 * session TTL is invalid — there is no in-memory fallback. If a later
 * backend fails to open, the earlier ones are closed again before the error
 * propagates.
 */
export function createPersistentStores(stateDir: string, opts: PersistentStoresOptions = {}): PersistentStores {
  const stateDbPath = resolveStateDbPath(stateDir);
  const pairingBackend = new SqlitePairingBackend(stateDbPath);
  let permissionBackend: SqlitePermissionBackend;
  try {
    permissionBackend = new SqlitePermissionBackend(stateDbPath);
  } catch (e) {
    pairingBackend.close();
    throw e;
  }
  let sessionBackend: SqliteSessionBackend;
  try {
    sessionBackend = new SqliteSessionBackend(stateDbPath);
  } catch (e) {
    permissionBackend.close();
    pairingBackend.close();
    throw e;
  }
  const store = new PairingStore({ backend: pairingBackend });
  const permissions = new PermissionManager({ backend: permissionBackend, verifyWallet: opts.verifyWallet });
  let sessions: SessionManager;
  try {
    // Validates the TTL (throws on an invalid value) and binds the manager
    // to the durable backend.
    sessions = new SessionManager({ ttlSeconds: resolveSessionTtlSeconds(opts), backend: sessionBackend });
  } catch (e) {
    sessionBackend.close();
    permissionBackend.close();
    pairingBackend.close();
    throw e;
  }
  let ownerAuthorizations: OwnerAuthorizationStore;
  try {
    ownerAuthorizations = new OwnerAuthorizationStore({
      path: stateDbPath,
      ...(opts.ownerAuthorizationAllowedOwner !== undefined
        ? { allowedOwner: opts.ownerAuthorizationAllowedOwner }
        : {}),
    });
  } catch (e) {
    sessionBackend.close();
    permissionBackend.close();
    pairingBackend.close();
    throw e;
  }
  let runtimeBackend: SqliteRuntimeBackend;
  try {
    runtimeBackend = new SqliteRuntimeBackend(stateDbPath);
  } catch (e) {
    ownerAuthorizations.close();
    sessionBackend.close();
    permissionBackend.close();
    pairingBackend.close();
    throw e;
  }
  const runtimes = new RuntimeRegistry(runtimeBackend);
  let skillBackend: SqliteSkillRegistryBackend;
  try {
    skillBackend = new SqliteSkillRegistryBackend(stateDbPath);
  } catch (e) {
    runtimes.close();
    ownerAuthorizations.close();
    sessionBackend.close();
    permissionBackend.close();
    pairingBackend.close();
    throw e;
  }
  const skills = new SkillRegistry(skillBackend);
  let closed = false;
  return {
    stateDbPath,
    store,
    permissions,
    sessions,
    ownerAuthorizations,
    runtimes,
    skills,
    sessionTtlSeconds: sessions.getTtlSeconds(),
    close(): void {
      if (closed) return;
      closed = true;
      try {
        store.close();
      } finally {
        try {
          permissions.close();
        } finally {
          try {
            sessions.close();
          } finally {
            try {
              ownerAuthorizations.close();
            } finally {
              try {
                runtimes.close();
              } finally {
                skills.close();
              }
            }
          }
        }
      }
    },
  };
}
