/**
 * Agentic wallet manager.
 *
 * Provisions a dedicated, independently-controlled wallet per (owner, agent,
 * network). Owner-authorized via signed challenges. Never creates an
 * on-chain account by itself: the wallet is provisioned with a local signing
 * identity and marked `awaiting_funding`; the on-chain account address is
 * recorded later, after credential deployment
 * (`src/pairing/agentCredentialDeployment.ts`, which builds the deployment and
 * stops before broadcast) and funding observation via `recordFunding()`.
 *
 * Idempotent + concurrency-safe: `provision` returns the existing wallet for
 * the (owner, agent, network) tuple, and an in-flight lock prevents duplicate
 * creation under concurrent requests.
 *
 * Private keys never leave the WalletKeyStore boundary. The manager only stores
 * the public key and a reference to the signer. In production the key store
 * MUST be the out-of-process agent signing service client
 * (`src/pairing/agentSigningService.ts`, `AgentSigningServiceClient`) so the
 * pairing server process holds no key material at all; the durable fallback
 * is `FileWalletKeyStore` via the `keyStoreRoot` option. `InMemoryWalletKeyStore`
 * is tests-only: keys it holds are lost on restart. On the embedded-wallet
 * path the launcher wires `VaultKeyStore` instead (encrypted vault files,
 * operator-unlocked): that still holds key material in the launcher process,
 * which the out-of-process service exists to avoid — the vault is the
 * interim custody for the embedded wallet, not a replacement for the
 * signing service.
 *
 * Lifecycle:
 *   provision → awaiting_funding → (funding observed) → active
 *   pause / resume (permission + key-store side-effects included)
 *   revoke → the key is revoked at the signing boundary and the record is
 *     terminal. A later `provision` for the same tuple RE-PROVISIONS it
 *     with a FRESH keypair (same walletId, so the audit trail stays
 *     attached; the old on-chain account, if any, is retired with the old
 *     key and the wallet starts again as awaiting_funding with no account
 *     address).
 *   rotate → TWO-PHASE. `rotate()` generates a fresh keypair in the
 *     protected boundary and records its public key as PENDING; the OLD
 *     key stays active and keeps signing. The wallet status does NOT
 *     change at rotate time. `confirmKeyRotation()` promotes the pending
 *     key (after the owner has rotated the on-chain credential key, see
 *     RECOVERY below); `cancelKeyRotation()` discards the pending key.
 *     The old key is never silently destroyed and the agent is never left
 *     without a usable key.
 *
 * RECOVERY (lost or compromised agent key) —
 *   PROTOCOL LIMITATION (recovery security; see
 *   `src/pairing/recoveryModel.ts` for the verified findings): Concordium
 *   accounts have a SINGLE account-wide credential threshold that applies
 *   to EVERY transaction type, with no per-credential privilege and no
 *   per-transaction-type authorization scope (web-sdk 12.0.2,
 *   `verifyAccountSignature`, is type-blind; the official multi-sig
 *   documentation states the same). With threshold 1, ANY single
 *   credential can authorize a Transfer or an UpdateCredentials
 *   transaction — but NOT an UpdateCredentialKeys transaction for
 *   another credential: the node requires the credential being rotated
 *   to sign (holder rule). The agent credential can remove the owner
 *   recovery credential (UpdateCredentials, per the threshold), but it
 *   cannot rotate the recovery credential's keys. With threshold 2+,
 *   the agent cannot pay autonomously. NO account configuration can
 *   guarantee
 *   unilateral owner recovery while preserving autonomous payments. The
 *   selected model (threshold 1, agent credential 0 + owner recovery
 *   credential 1) therefore offers BEST-EFFORT recovery — a race the
 *   owner must win — and `getPaymentReadiness()` labels it
 *   `recoveryGuarantee: 'race_based_best_effort'`, never `'guaranteed'`.
 *   The on-chain blast radius of a compromised agent key is the FULL
 *   account balance; the only protocol-level bound is keeping the balance
 *   small. The off-chain pause stops AgentTrust-mediated signing
 *   immediately; it does NOT lock the key out on chain.
 *   1. The owner holds a recovery credential on the agent's on-chain account
 *      (credential 1, deployed after account creation — see
 *      `agentCredentialDeployment.ts`). The agent key is credential 0 and
 *      can never be removed, only rotated.
 *   2. Pause the wallet. The auditable form of an incident is
 *      (`beginRecoveryIncident` → `recordIncidentStep`): pause first,
 *      then the steps of the incident's kind (see
 *      `src/pairing/recoveryModel.ts`). A `planned_rotation` incident
 *      (old key still available) follows rotation_begun →
 *      rotation_built → rotation_submitted → rotation_finalized →
 *      rotation_verified → rotation_confirmed → resumed (or
 *      abandoned). A `containment` incident (lost or compromised key)
 *      follows drain_begun → drain_submitted → drain_finalized →
 *      drain_verified → containment_begun → containment_submitted →
 *      containment_finalized → containment_verified → abandoned, with
 *      a failed stage returning to the stage's start for a retry
 *      (`drain_failed` / `containment_failed`) and `unrecoverable`
 *      recording a verified determination that the recovery
 *      credential is no longer on the account. The old wallet never
 *      resumes from a containment incident; a new wallet comes only
 *      from re-provision after abandonment. `resume()` refuses while
 *      an incident is open (`incident_open`); on-chain revocation is
 *      claimed only with chain evidence, never from the off-chain
 *      pause.
 *   3. For a compromised or lost agent key, the owner does NOT rotate
 *      credential 0: the node rejects a recovery-key-signed
 *      UpdateCredentialKeys (CredentialHolderDidNotSign). The owner
 *      contains the account instead — race-drain the balance (Transfer
 *      signed by the recovery credential), then one UpdateCredentials
 *      adding credential 2 and raising the threshold to 2 (signed by
 *      the recovery credential), then abandon the account and
 *      re-provision a new one. A rotation of credential 0’s keys is
 *      possible ONLY as a PLANNED rotation while the old agent key is
 *      still available: `rotate()` prepares a fresh keypair (stored as
 *      PENDING — the old key keeps signing until the rotation is
 *      confirmed) and the digest is signed by the OLD agent key
 *      (e.g. `concordium-client account update-keys <file> --credId 0
 *      --sender <agent-account>`). This is an on-chain transaction the
 *      owner performs out of band; this manager never submits it.
 *   4. `confirmKeyRotation()` (planned rotation only): the pending key
 *      becomes the active key and the wallet returns to active (or
 *      awaiting_funding when unfunded) with the SAME account address. A
 *      wallet rotated under the old contract that is stuck in
 *      `recovery_required` is confirmed by the legacy fallback in
 *      `confirmKeyRotation()` (no pending key needed). This step does
 *      not apply to a compromised-key incident — that ends in
 *      abandonment and re-provision of a new account (the address
 *      changes).
 *   A lost key with NO on-chain account yet needs no on-chain step:
 *   revoke + re-provision, or rotate, is enough. A key that is missing for a
 *   live (non-revoked) wallet is never silently re-keyed by `provision` —
 *   that would orphan the on-chain account bound to the old key — it fails
 *   closed as `signing_identity_missing` and the owner recovers via
 *   revoke + re-provision or rotate. A locked vault is a different failure
 *   and is never reported as a missing key: it fails closed as
 *   `vault_locked` (see `loadSigner`).
 *
 * Revocation is enforced at two layers: this manager sets the wallet status
 * to `revoked` (checked by `signDigest` and readiness), and the key store's
 * own custody state is set to `revoked` (checked by the signing service
 * BEFORE loading any signer). Off-chain revocation is recorded immediately;
 * ON-CHAIN credential revocation is a separate path (the credential-update
 * flow) and is NOT claimed here — the store's `onChainRevocation` stays
 * `'not_confirmed'` unless that path records it.
 */

import { randomBytes, createHash } from 'node:crypto';
import type { AccountInfo } from '@concordium/web-sdk';
import { verifyOwnership, type OwnershipVerification } from './pairing.js';
import { WalletStore, type WalletRecord } from './walletStore.js';
import { FileWalletKeyStore, keyStoreErrorCode, type KeyCustodyState, type WalletKeyStore, type WalletSigner } from './walletSigner.js';
import { vaultErrorCode } from './embeddedVault.js';
import { PermissionManager, type AgentPermission } from './permissions.js';
import { validateTransactionSigningIntent } from './transactionSigningIntent.js';
import type { PairingStore } from './pairing.js';
import { TESTNET_GENESIS_HASH } from './walletSession.js';
import { X402_VERSION } from '../payments/x402.js';
import {
  AGENT_ACCOUNT_CREDENTIAL_INDEX,
  deriveProvisioningState,
  expectedRecoveryIdentityIndex,
  type ProvisioningStore,
  type ProvisioningSummaryState,
} from './agentProvisioning.js';
import {
  RecoveryIncidentStore,
  deriveIncidentState,
  incidentBlocksResume,
  recoveryGuaranteeFor,
  type RecoveryGuarantee,
  type RecoveryIncident,
  type RecoveryIncidentKind,
  type RecoveryIncidentStepName,
} from './recoveryModel.js';

export interface AgenticWalletManagerOptions {
  store: WalletStore;
  /** Key store. When omitted, `keyStoreRoot` must be set. */
  keyStore?: WalletKeyStore;
  /**
   * Root directory for the durable file-backed key store (`FileWalletKeyStore`,
   * 0o700 dir / 0o600 files). Used only when `keyStore` is not provided.
   * Production passes the state directory's `agent-keys` sub-directory
   * (`agentKeyStoreDir(stateDir)`). The out-of-process agent signing service
   * (`AgentSigningServiceClient`) replaces this in the full production setup.
   */
  keyStoreRoot?: string;
  permissions?: PermissionManager;
  pairingStore?: PairingStore;
  /**
   * Sponsor / facilitator readiness provider. A synchronous
   * callback the integrator wires to the facilitator liveness probe: it
   * must return `'ready'` only from fresh evidence that the real
   * facilitator (sponsor) can settle, `'unavailable'` when the
   * facilitator is known down, and `'unknown'` when there is no fresh
   * evidence. When omitted, the sponsor condition is `'unknown'` — the
   * wallet is never payment-ready without a sponsor signal. The pairing
   * server launcher and the A2A runner wire this to their facilitator
   * probe; the payment pipeline's own facilitator check still runs at
   * payment time and is not replaced by this.
   */
  sponsorReadiness?: SponsorReadinessProvider;
  /**
   * Provisioning attempts store. When provided,
   * `getProvisioningState()` joins the wallet record + the active /
   * confirmed attempt with the real readiness result. When omitted,
   * the join still works from the wallet record alone (attempt null).
   */
  provisioningStore?: ProvisioningStore;
  /**
   * Compromise-incident store (recovery security). When omitted, incidents
   * are kept in memory only — the audit trail is process-local and is
   * lost on restart. The launcher SHOULD pass a durable store:
   * `new RecoveryIncidentStore({ filePath: join(stateDir, 'recovery-incidents.jsonl') })`
   * (0o700 dir / 0o600 file; append-only, history never rewritten).
   * The store cannot be derived from the wallet DB path inside this
   * manager: `WalletStore` does not expose its path. See
   * `src/pairing/recoveryModel.ts`.
   */
  incidentStore?: RecoveryIncidentStore;
  now?: () => number;
}

/** Sponsor / facilitator readiness: fresh probe evidence, or its absence. */
export type SponsorReadinessState = 'ready' | 'unavailable' | 'unknown';
/** Synchronous sponsor-readiness provider (see `AgenticWalletManagerOptions`). */
export type SponsorReadinessProvider = () => SponsorReadinessState;

/**
 * Derive the sponsor leg of payment readiness from fresh probe evidence
 * plus the configured sponsor account.
 *
 * The caller probes the facilitator it actually settles through
 * (`getSupported()`) and passes the announced kinds here, together with
 * the configured sponsor (fee-payer) account. The result is 'ready'
 * only when BOTH hold: the facilitator announces an `exact` payment
 * kind for x402Version 2 on this network, AND a sponsor account is
 * configured. Anything else is 'unavailable': a failed probe (null)
 * means the facilitator is known down, a missing kind means it cannot
 * serve this payment, and an empty fee payer means no sponsor exists
 * to pay the fee. 'unknown' is never returned: the probe ran and the
 * configuration was read, so the state is determined, not unevidenced.
 * A non-empty fee payer alone never yields 'ready' — the facilitator
 * leg is probed evidence, not a string-presence check. A malformed fee
 * payer is refused earlier, when the launcher builds the 402
 * requirement (`buildPaymentRequirements` rejects a fee payer that is
 * not a valid Concordium account), so it cannot reach this check.
 */
export function resolveSponsorReadiness(opts: {
  /** Announced `/supported` kinds, or null when the probe failed. */
  supported: { kinds?: Array<{ x402Version?: unknown; scheme?: unknown; network?: unknown }> } | null;
  network: string;
  /** Configured sponsor (fee-payer) account; '' when unset. */
  feePayer: string;
}): SponsorReadinessState {
  if (opts.supported === null) return 'unavailable';
  const announcesExact = (opts.supported.kinds ?? []).some(
    (k) => k.network === opts.network && k.scheme === 'exact' && k.x402Version === X402_VERSION,
  );
  if (!announcesExact) return 'unavailable';
  if (opts.feePayer === '') return 'unavailable';
  return 'ready';
}
/** Independent signing key present in the protected signing service. */
export type SigningKeyState = 'stored' | 'absent' | 'unavailable' | 'unknown';
/** The boundary key bound to this exact agent / account. */
export type SigningBindingState = 'verified' | 'mismatch' | 'rotation_pending' | 'unavailable' | 'unknown';
/** Owner-defined automatic payment policy for this agent. */
export type PolicyReadinessState = 'allowed' | 'denied' | 'unknown';
/** Suspension / revocation state (record + key-store custody). */
export type SuspensionState = 'clear' | 'suspended' | 'revoked' | 'recovery_required' | 'unknown';
/** Network selection, from the record's genesis hash (authoritative). */
export type NetworkReadinessState = 'testnet' | 'wrong_network' | 'unknown';

export interface ProvisionInput {
  ownerWalletAddress: string;
  agentId: string;
  network: string;
  genesisHash: string;
  pairingId: string; // active agent pairing that authorizes this provisioning
  challenge: { id: string; message: string; network: string; expiresAt: number; used: boolean; ownerWalletAddress: string; agentId: string; action: string };
  signature: unknown;
  accountInfo: Pick<AccountInfo, 'accountThreshold' | 'accountCredentials' | 'accountAddress'> | null;
  /**
   * The HTTP owner-authorization route has already proven an active owner
   * authorization for this (wallet, agent, network). When true the legacy
   * provider-pairing prerequisite is replaced by that independent grant.
   * Direct manager callers omit it and keep the pairing requirement.
   */
  ownerAuthorized?: boolean;
}

export type ProvisionResult =
  | { ok: true; wallet: WalletRecord; created: boolean; signer: WalletSigner }
  | { ok: false; reason: string };

/**
 * Payment readiness for one agent wallet. The 10-condition model:
 * `ready` is true ONLY when ALL ten hold:
 *
 *   1. `account` — the on-chain account exists (address recorded after
 *      authoritative confirmation) — `accountAddress !== null`.
 *   2. `agent_credential` — the agent credential is deployed and bound
 *      to that account (`deploymentStatus` step1/step2 + address).
 *   3. `signing_key` — an independent signing key is stored in the
 *      protected signing service (`keyStore.has(walletId)`).
 *   4. `signing_binding` — the boundary key is the key this record binds
 *      to this account (key-store public key matches the record's
 *      `signingPublicKeyHex`, an account address is present, no rotation
 *      is pending).
 *   5. `recovery_credential` — the owner recovery credential is VERIFIED
 *      on chain (`installed` without verification is NOT enough), and the
 *      credential index leaves room for one (index 25 can never hold a
 *      recovery credential — `expectedRecoveryIdentityIndex(25)` is null).
 *      The guarantee this buys is HONESTLY LABELLED, never overstated:
 *      `recoveryGuarantee` is `'race_based_best_effort'` when the
 *      recovery credential is verified AND the account threshold is 1,
 *      else `'none'`. There is no `'guaranteed'` value — Concordium's
 *      single account-wide threshold applies to every transaction type,
 *      so a threshold-1 agent credential can remove the recovery
 *      credential itself (UpdateCredentials, per the threshold) — but it
 *      cannot rotate the recovery credential's keys (see
 *      `src/pairing/recoveryModel.ts`).
 *      The guarantee field is informational: `ready` still requires
 *      `recovery_credential: verified` (fail-closed without it), and no
 *      configuration can ever yield `'guaranteed'`.
 *   6. `funded` — the account is funded (`fundingStatus === 'funded'`;
 *      with an `amountMicroCcd` the observed balance must cover it).
 *   7. `sponsor` — the sponsor / facilitator readiness provider reports
 *      `'ready'` (no provider → `'unknown'`, never ready).
 *   8. `policy` — an owner-defined automatic (`bounded_auto`) payment
 *      permission exists and is enabled / unpaused / unrevoked (a
 *      `manual` policy can never be satisfied by the autonomous path,
 *      which carries no approval token; no permission provider →
 *      `'unknown'`). With an amount, the permission's per-tx / daily /
 *      period caps must also admit it (recipient allowlist is NOT
 *      checked here — there is no recipient in this call; the payment
 *      pipeline checks it at payment time).
 *   9. `suspension` — the agent is not suspended or revoked (wallet
 *      record status AND key-store custody state must both allow
 *      signing).
 *  10. `network` — the record's genesis hash is the Testnet genesis
 *      hash (the authoritative network evidence).
 *
 * `missing` lists every unmet prerequisite, in exactly this order:
 * `account`, `agent_credential`, `recovery_credential`, `signing_key`,
 * `signing_binding`, `funded`, `sponsor`, `policy`, `suspension`,
 * `network`. The old single `signing_boundary` missing entry is split
 * into `signing_key` + `signing_binding` (it occupies the same slot);
 * `signing_boundary` NEVER appears in `missing` anymore. A revoked /
 * paused / `recovery_required` wallet reports `suspension`, not
 * `signing_boundary`.
 *
 * `signingBoundary` is the DERIVED umbrella over conditions 3+4: it is
 * `'ok'` ONLY when the signing key is stored AND the binding is
 * verified. Otherwise it is `'unavailable'` (a probe failed with a
 * service-unavailable error) or `'unknown'` (a probe failed
 * unexpectedly, could not be evaluated, or was evaluated and the key
 * is not bound — absent, mismatched, or a rotation is pending). The
 * three-value union is unchanged (the pipeline's port type carries the
 * same union); the per-condition fields (`signingKey`,
 * `signingBinding`) are authoritative for the distinction. The field
 * is kept so existing callers that check `=== 'ok'` keep working.
 *
 * A pending key rotation (`pendingSigningPublicKeyHex` set) makes
 * `signing_binding` `'rotation_pending'`: the old key keeps signing
 * (see `rotate()`), but the binding is in transition — the on-chain
 * credential still carries the old key and no UpdateCredentialKeys
 * evidence exists yet — so no new payment is authorized until the
 * rotation is confirmed (blind `confirmKeyRotation()` or evidence-gated
 * `confirmKeyRotationVerified()`) or cancelled.
 *
 * `onChainRevocation` (key-store flag) is deliberately NOT a readiness
 * input: it is generation-scoped and is never reset by
 * `confirmRotation()`, so it would permanently block a wallet whose
 * key was legitimately rotated. The live signals are the record
 * status, the pending-rotation flag, and the custody state.
 *
 * Computed at read time from the stored record + probes; nothing about
 * readiness is stored (a stored boolean would go stale).
 */
export type PaymentReadiness = {
  ready: boolean;
  missing: string[];
  accountAddress: string | null;
  agentCredential: 'deployed' | 'not_deployed' | 'unknown';
  recoveryCredential: 'verified' | 'installed_unverified' | 'not_installed' | 'unknown';
  /**
   * The recovery guarantee this wallet can honestly claim
   * (`src/pairing/recoveryModel.ts`): `'race_based_best_effort'` when
   * the recovery credential is verified on chain AND the account
   * threshold is 1, else `'none'`. There is deliberately no
   * `'guaranteed'` value — no Concordium account configuration can
   * guarantee unilateral owner recovery while preserving autonomous
   * agent payments. Serialized through `serialiseWallet` unchanged
   * (the whole `paymentReadiness` object is passed through).
   */
  recoveryGuarantee: RecoveryGuarantee;
  signingBoundary: 'ok' | 'unavailable' | 'unknown';
  funded: boolean;
  signingKey: SigningKeyState;
  signingBinding: SigningBindingState;
  sponsor: SponsorReadinessState;
  policy: PolicyReadinessState;
  suspension: SuspensionState;
  network: NetworkReadinessState;
};

export type DeploymentStatusValue = import('./walletStore.js').DeploymentStatus;
export type RecoveryCredentialStatusValue = import('./walletStore.js').RecoveryCredentialStatus;

export class AgenticWalletManager {
  private readonly store: WalletStore;
  private readonly keyStore: WalletKeyStore;
  private readonly permissions?: PermissionManager;
  private readonly pairingStore?: PairingStore;
  private readonly sponsorReadiness?: SponsorReadinessProvider;
  private readonly provisioningStore?: ProvisioningStore;
  private readonly incidentStore: RecoveryIncidentStore;
  private readonly now: () => number;
  private readonly inFlight = new Set<string>();

  constructor(opts: AgenticWalletManagerOptions) {
    this.store = opts.store;
    const keyStore = opts.keyStore ?? (opts.keyStoreRoot ? new FileWalletKeyStore(opts.keyStoreRoot) : null);
    if (!keyStore) throw new Error('AgenticWalletManager: keyStore or keyStoreRoot is required');
    this.keyStore = keyStore;
    // A signing-capable manager without a permission manager fails open:
    // the permission gate inside signDigest would be skipped.
    if (!opts.permissions) throw new Error('AgenticWalletManager: permissions is required — a signing-capable manager without a permission manager fails open (R-04)');
    this.permissions = opts.permissions;
    this.pairingStore = opts.pairingStore;
    this.sponsorReadiness = opts.sponsorReadiness;
    this.provisioningStore = opts.provisioningStore;
    this.incidentStore = opts.incidentStore ?? new RecoveryIncidentStore({ memory: true });
    this.now = opts.now ?? (() => Date.now());
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  /**
   * Load the signer for a wallet, distinguishing a locked vault from a
   * genuinely absent key. Returns `{ signer, locked }`: `locked` is true
   * only when the store refused with a locked error (or reports locked);
   * `signer` is null only when the store is unlocked and no key exists.
   * Any other store error propagates to the caller.
   */
  private loadSigner(walletId: string): { signer: WalletSigner | null; locked: boolean } {
    try {
      return { signer: this.keyStore.load(walletId), locked: false };
    } catch (e) {
      if (vaultErrorCode(e) === 'vault_locked' || this.keyStore.isUnlocked?.() === false) {
        return { signer: null, locked: true };
      }
      throw e;
    }
  }

  /** Idempotent + concurrency-safe provisioning. */
  async provision(input: ProvisionInput): Promise<ProvisionResult> {
    const { ownerWalletAddress, agentId, network, genesisHash } = input;
    const lockKey = `${ownerWalletAddress}|${agentId}|${network}`;
    if (this.inFlight.has(lockKey)) {
      // Concurrent request for the same tuple: wait for the in-flight one to finish,
      // then return the persisted wallet (idempotent).
      // Simple: spin until lock releases (microtask-based).
      await new Promise<void>((resolve) => {
        const check = () => {
          if (!this.inFlight.has(lockKey)) resolve();
          else setTimeout(check, 5);
        };
        check();
      });
      const found = this.store.findByAgent(agentId, network);
      if (!found.ok) {
        if (found.reason === 'ambiguous_wallet') return { ok: false, reason: 'ambiguous_wallet' };
        return { ok: false, reason: 'provisioning_failed' };
      }
      const existing = found.wallet;
      if (existing.ownerWalletAddress !== ownerWalletAddress) {
        return { ok: false, reason: 'owner_mismatch' };
      }
      const { signer, locked } = this.loadSigner(existing.walletId);
      if (locked) return { ok: false, reason: 'vault_locked' };
      if (!signer) return { ok: false, reason: 'signing_identity_missing' };
      return { ok: true, wallet: existing, created: false, signer };
    }
    this.inFlight.add(lockKey);
    try {
      return await this.provisionInner(input, lockKey);
    } catch (e) {
      // A locked vault is an operator action (unlock it), not a storage
      // failure — report it distinctly so the caller does not treat a
      // locked vault as a missing key or a broken store.
      if (vaultErrorCode(e) === 'vault_locked' || this.keyStore.isUnlocked?.() === false) {
        return { ok: false, reason: 'vault_locked' };
      }
      return { ok: false, reason: 'storage_unavailable' };
    } finally {
      this.inFlight.delete(lockKey);
    }
  }

  private async provisionInner(input: ProvisionInput, lockKey: string): Promise<ProvisionResult> {
    const { ownerWalletAddress, agentId, network, genesisHash } = input;
    {
      // verify ownership
      if (!walletChallengeMatches(input.challenge, ownerWalletAddress, agentId, 'provision')) {
        return { ok: false, reason: 'challenge_action_mismatch' };
      }
      if (input.challenge.network !== network) return { ok: false, reason: 'wrong_network' };
      if (input.challenge.used) return { ok: false, reason: 'challenge_used' };
      if (this.nowSec() > input.challenge.expiresAt) return { ok: false, reason: 'challenge_expired' };

      const ownership: OwnershipVerification = await verifyOwnership({
        walletAddress: ownerWalletAddress,
        challenge: input.challenge as never,
        signature: input.signature,
        accountInfo: input.accountInfo,
        network,
        nowSeconds: this.nowSec(),
      });
      if (!ownership.ok) return { ok: false, reason: ownership.reason ?? 'invalid_signature' };
      if (!this.consumeChallenge(input.challenge)) return { ok: false, reason: 'challenge_used' };

      // Verify authorization to provision this agent. Provider pairing is
      // the legacy path; an independently verified owner authorization is the
      // replacement path and MUST be checked by the caller before setting
      // ownerAuthorized=true (see server.ts /api/wallet/provision).
      if (!input.ownerAuthorized && this.pairingStore) {
        // Pairing gate is existence-only: an ACTIVE pairing for
        // (agent, network). The pairing's signer need not equal the
        // provisioning authorizer — the presenter just proved the
        // provision challenge with the authorizer account above.
        const paired = this.pairingStore.findPaired(agentId, network) !== undefined;
        if (!paired) return { ok: false, reason: 'agent_not_paired' };
      }

      // idempotency: return existing — unless it was revoked, in which case
      // re-provision the same tuple with a FRESH keypair (see reprovision()).
      // Resolved by agent, not by presenter: the wallet belongs to the
      // agent, and a second owner must never silently create a second
      // wallet for the same agent (that would make every agent-keyed
      // lookup ambiguous) nor receive another owner's wallet + signer.
      const found = this.store.findByAgent(agentId, network);
      if (!found.ok) {
        if (found.reason === 'ambiguous_wallet') return { ok: false, reason: 'ambiguous_wallet' };
      } else if (found.wallet.ownerWalletAddress !== ownerWalletAddress) {
        return { ok: false, reason: 'owner_mismatch' };
      }
      const existing = found.ok ? found.wallet : null;
      if (existing) {
        if (existing.status === 'revoked') {
          // A revoked wallet with an open incident must not be
          // re-provisioned until the incident is closed: the
          // incident's abandonment prerequisites (containment
          // verified, or a verified unrecoverable determination)
          // must be met first.
          if (this.incidentStore.getOpenForWallet(existing.walletId)) {
            return { ok: false, reason: 'incident_open' };
          }
          return this.reprovision(existing);
        }
        const { signer, locked } = this.loadSigner(existing.walletId);
        if (locked) return { ok: false, reason: 'vault_locked' };
        if (!signer) return { ok: false, reason: 'signing_identity_missing' };
        return { ok: true, wallet: existing, created: false, signer };
      }

      // provision
      const walletId = 'w_' + createHash('sha256').update(`${ownerWalletAddress}:${agentId}:${network}:${this.nowSec()}`).digest('hex').slice(0, 24);
      const { publicKeyHex, created } = this.keyStore.ensure(walletId);
      if (!created && this.keyStore.has(walletId)) {
        // key already existed for this id — fine, idempotent
      }
      const { signer, locked } = this.loadSigner(walletId);
      if (locked) return { ok: false, reason: 'vault_locked' };
      if (!signer) return { ok: false, reason: 'signing_identity_missing' };

      const now = this.nowSec();
      const wallet: WalletRecord = {
        walletId,
        agentId,
        ownerWalletAddress,
        network,
        genesisHash,
        accountAddress: null, // on-chain address recorded later (credential deployment)
        signingPublicKeyHex: publicKeyHex,
        status: 'awaiting_funding',
        fundingStatus: 'unknown',
        balanceMicroCcd: null,
        createdAt: now,
        updatedAt: now,
        deploymentStatus: 'not_deployed',
        recoveryCredentialStatus: 'not_installed',
        credentialIndex: null,
        threshold: null,
        recoveryPublicKeyHex: null,
        agentCredentialId: null,
        recoveryCredentialId: null,
        pendingSigningPublicKeyHex: null,
      };
      this.store.save(wallet, 'wallet_provisioned', `signingPublicKey=${publicKeyHex.slice(0, 12)}…`);
      return { ok: true, wallet, created: true, signer };
    }
  }

  private consumeChallenge(c: { used: boolean }): boolean {
    if (c.used) return false;
    c.used = true;
    return true;
  }

  get(walletId: string): WalletRecord | null {
    return this.store.get(walletId);
  }

  listByOwner(ownerWalletAddress: string): WalletRecord[] {
    return this.store.listByOwner(ownerWalletAddress);
  }

  listByAgent(agentId: string, network: string): WalletRecord[] {
    return this.store.listByAgent(agentId, network);
  }

  /**
   * The single wallet for (agent, network), or a fail-closed refusal:
   * `wallet_not_found` on 0 rows, `ambiguous_wallet` on >1 row.
   */
  findByAgent(
    agentId: string,
    network: string,
  ): { ok: true; wallet: WalletRecord } | { ok: false; reason: 'wallet_not_found' | 'ambiguous_wallet' } {
    return this.store.findByAgent(agentId, network);
  }

  listAll(): WalletRecord[] {
    return this.store.listAll();
  }

  /** Record funding observation. Does not perform any on-chain call. */
  recordFunding(walletId: string, balanceMicroCcd: bigint, accountAddress?: string): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (accountAddress) w.accountAddress = accountAddress;
    const now = this.nowSec();
    w.balanceMicroCcd = balanceMicroCcd.toString();
    if (balanceMicroCcd > 0n) {
      w.fundingStatus = 'funded';
      if (w.status === 'awaiting_funding' || w.status === 'provisioned') w.status = 'active';
    } else {
      w.fundingStatus = 'unfunded';
    }
    w.updatedAt = now;
    this.store.save(w, 'funding_recorded', `balance=${balanceMicroCcd} status=${w.status}`);
    return { ok: true };
  }

  /**
   * Record a credential deployment state transition durably (upsert +
   * audit event). Called by the deploy script after a broadcast outcome
   * is known: `step1_deployed` / `step2_deployed` on finalization,
   * `failed` on a deployment failure (with the reason — the deployment
   * was NOT assumed to succeed). `failed` is not terminal: a retry is
   * always possible. The recovery public key is the EXPECTED owner
   * recovery PUBLIC key (hex, stored lowercased); the private key is
   * never held here. `agentCredentialId` (96 hex) is the credential id
   * of the agent credential (index 0) from the step-1 build
   * (`credentialId`); `recoveryCredentialId` (96 hex) is the credential
   * id of the owner recovery credential from the step-2 build
   * (`unsignedCdi.credId`). Both are stored lowercased. The recovery
   * credential id is what a later credential update needs to address
   * (replace / remove) the recovery credential and what the
   * recovery-safety check uses to identify it; a rotation builder
   * refuses without the agent credential id and never assumes one.
   * Refuses a revoked wallet.
   */
  recordDeploymentStatus(
    walletId: string,
    status: DeploymentStatusValue,
    opts: { credentialIndex?: number; threshold?: number; recoveryPublicKeyHex?: string; reason?: string; agentCredentialId?: string; recoveryCredentialId?: string } = {},
  ): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (opts.credentialIndex !== undefined) {
      if (!Number.isInteger(opts.credentialIndex) || opts.credentialIndex < 0 || opts.credentialIndex > 25) {
        return { ok: false, reason: 'credential_index_invalid' };
      }
      // Identity-pair guard: `credentialIndex` on the
      // record is the AGENT identity credential number and
      // `recoveryIdentityCredentialIndex` is agent + 1. The pair is
      // immutable once recorded — a different number means a different
      // provisioning and must never silently overwrite this one (the
      // step-2 bug that made an agent at identity 24 look like identity
      // 25). Refuse a value that contradicts either half of the pair.
      if (w.credentialIndex !== null && opts.credentialIndex !== w.credentialIndex) {
        return { ok: false, reason: 'identity_pair_mismatch' };
      }
      if (
        w.recoveryIdentityCredentialIndex !== null &&
        w.recoveryIdentityCredentialIndex !== undefined &&
        opts.credentialIndex + 1 !== w.recoveryIdentityCredentialIndex
      ) {
        return { ok: false, reason: 'identity_pair_mismatch' };
      }
      w.credentialIndex = opts.credentialIndex;
    }
    if (opts.threshold !== undefined) {
      if (!Number.isInteger(opts.threshold) || opts.threshold < 1) return { ok: false, reason: 'threshold_invalid' };
      w.threshold = opts.threshold;
    }
    if (opts.recoveryPublicKeyHex !== undefined) {
      if (!/^[0-9a-fA-F]{64}$/.test(opts.recoveryPublicKeyHex)) return { ok: false, reason: 'recovery_key_invalid' };
      w.recoveryPublicKeyHex = opts.recoveryPublicKeyHex.toLowerCase();
    }
    if (opts.agentCredentialId !== undefined) {
      if (!/^[0-9a-fA-F]{96}$/.test(opts.agentCredentialId)) return { ok: false, reason: 'credential_id_invalid' };
      w.agentCredentialId = opts.agentCredentialId.toLowerCase();
    }
    if (opts.recoveryCredentialId !== undefined) {
      if (!/^[0-9a-fA-F]{96}$/.test(opts.recoveryCredentialId)) return { ok: false, reason: 'credential_id_invalid' };
      w.recoveryCredentialId = opts.recoveryCredentialId.toLowerCase();
    }
    w.deploymentStatus = status;
    w.updatedAt = this.nowSec();
    const detail = [
      `status=${status}`,
      opts.credentialIndex !== undefined ? `credentialIndex=${opts.credentialIndex}` : '',
      opts.threshold !== undefined ? `threshold=${opts.threshold}` : '',
      opts.agentCredentialId !== undefined ? `agentCredId=${opts.agentCredentialId.slice(0, 16)}` : '',
      opts.recoveryCredentialId !== undefined ? `recoveryCredId=${opts.recoveryCredentialId.slice(0, 16)}` : '',
      opts.reason !== undefined ? `reason=${opts.reason}` : '',
    ].filter(Boolean).join(' ');
    this.store.save(w, 'wallet_deployment_status', detail);
    return { ok: true };
  }

  /**
   * Record the owner recovery credential state durably (upsert + audit
   * event). `installed` means the step-2 transaction finalized; `verified`
   * means `verifyRecoveryCredential()` confirmed the credential on chain
   * against the expected public key. Only the deploy script (after an
   * on-chain verification) or an equivalent verified check may record
   * `verified` — this method itself performs no chain call. `verified`
   * requires an account address (there is nothing to verify without one).
   * Refuses a revoked wallet.
   */
  recordRecoveryStatus(
    walletId: string,
    status: RecoveryCredentialStatusValue,
  ): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (status === 'verified' && w.accountAddress === null) return { ok: false, reason: 'no_account' };
    w.recoveryCredentialStatus = status;
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_recovery_status', `status=${status}`);
    return { ok: true };
  }

  /**
   * Payment readiness: the 10-condition model (see `PaymentReadiness`).
   * Computed at read time from the stored record + signing-service
   * probes + the permission store + the sponsor provider; nothing about
   * readiness is stored.
   *
   * Signing probes: `has(walletId)` measures key presence (condition 3)
   * and `keyState(walletId)` measures custody / binding (conditions 4
   * and 9). A throw whose message starts with
   * `signing_service_unavailable` or `agent_signing_rejected` →
   * `unavailable`; any other throw → `unknown`. The probes are
   * independent: a down service can still leave a readable custody
   * state behind (e.g. a test double whose `has()` throws), and the
   * per-condition fields report that truthfully.
   *
   * `opts.amountMicroCcd` (optional, integer microCCD) sharpens
   * conditions 6 and 8 for one intended payment: `funded` then requires
   * the observed balance to cover the amount, and `policy` then also
   * requires the amount to fit the permission's per-tx / daily / period
   * caps. Without it, `funded` is `fundingStatus === 'funded'` and
   * `policy` is the existence of an active auto-policy permission. A
   * non-positive or unparseable amount fails closed (`funded` false).
   *
   * A missing wallet record returns ready:false with every
   * record-dependent prerequisite in `missing` (the probes and the
   * sponsor provider still run — they do not need the record).
   */
  getPaymentReadiness(
    walletId: string,
    opts: { amountMicroCcd?: bigint | string | number } = {},
  ): PaymentReadiness {
    const w = this.store.get(walletId);
    const amount = parseReadinessAmount(opts.amountMicroCcd);
    if (!w) {
      // No record: every prerequisite that depends on the record is unmet.
      const signingKey = this.probeSigningKey(walletId);
      const custody = this.probeCustody(walletId);
      const signingBinding: PaymentReadiness['signingBinding'] =
        custody.state === null ? (custody.error ?? 'unknown') : 'mismatch';
      const sponsor = this.evaluateSponsor();
      const signingBoundary = deriveSigningBoundary(signingKey, signingBinding);
      const missing = ['account', 'agent_credential', 'recovery_credential'];
      if (signingKey !== 'stored') missing.push('signing_key');
      // No record exists, so no key can be bound to it — the binding is
      // never verified here (it is 'mismatch' when the custody state is
      // readable, the probe error kind when it is not).
      missing.push('signing_binding');
      missing.push('funded');
      if (sponsor !== 'ready') missing.push('sponsor');
      // No record → no permission lookup, no suspension state, no network.
      missing.push('policy', 'suspension', 'network');
      return {
        ready: false,
        missing,
        accountAddress: null,
        agentCredential: 'not_deployed',
        recoveryCredential: 'not_installed',
        recoveryGuarantee: 'none',
        signingBoundary,
        funded: false,
        signingKey,
        signingBinding,
        sponsor,
        policy: 'unknown',
        suspension: 'unknown',
        network: 'unknown',
      };
    }

    const accountAddress = w.accountAddress;
    const agentCredential: PaymentReadiness['agentCredential'] =
      (w.deploymentStatus === 'step1_deployed' || w.deploymentStatus === 'step2_deployed') && accountAddress !== null
        ? 'deployed'
        : w.deploymentStatus === 'not_deployed'
          ? 'not_deployed'
          : 'unknown';
    // Index 25 can never hold a recovery credential (the recovery number
    // would be 26, out of range): the wallet can have an account but
    // never be payment-ready. Enforced structurally — even a record
    // that (inconsistently) claims a verified recovery credential at
    // index 25 is not ready.
    const recoveryBlockedByIndex =
      w.credentialIndex !== null && expectedRecoveryIdentityIndex(w.credentialIndex) === null;
    // When the index blocks recovery structurally, the field reports the
    // structural truth ('not_installed'), not the record's inconsistent
    // claim — a field saying 'verified' next to a missing
    // 'recovery_credential' would be a lie.
    const recoveryCredential: PaymentReadiness['recoveryCredential'] =
      recoveryBlockedByIndex
        ? 'not_installed'
        : w.recoveryCredentialStatus === 'verified'
          ? 'verified'
          : w.recoveryCredentialStatus === 'installed' || w.recoveryCredentialStatus === 'pending'
            ? 'installed_unverified'
            : w.recoveryCredentialStatus === 'not_installed'
              ? 'not_installed'
              : 'unknown';
    const signingKey = this.probeSigningKey(walletId);
    const custody = this.probeCustody(walletId);
    const signingBinding = this.evaluateSigningBinding(w, custody);
    const signingBoundary = deriveSigningBoundary(signingKey, signingBinding);
    const funded = this.evaluateFunded(w, amount);
    const sponsor = this.evaluateSponsor();
    const policy = this.evaluatePolicy(w, amount);
    const suspension = this.evaluateSuspension(w, custody);
    const network = this.evaluateNetwork(w);

    const missing: string[] = [];
    if (accountAddress === null) missing.push('account');
    if (agentCredential !== 'deployed') missing.push('agent_credential');
    if (recoveryCredential !== 'verified' || recoveryBlockedByIndex) missing.push('recovery_credential');
    if (signingKey !== 'stored') missing.push('signing_key');
    if (signingBinding !== 'verified') missing.push('signing_binding');
    if (!funded) missing.push('funded');
    if (sponsor !== 'ready') missing.push('sponsor');
    if (policy !== 'allowed') missing.push('policy');
    if (suspension !== 'clear') missing.push('suspension');
    if (network !== 'testnet') missing.push('network');

    const ready =
      accountAddress !== null &&
      agentCredential === 'deployed' &&
      recoveryCredential === 'verified' &&
      !recoveryBlockedByIndex &&
      signingKey === 'stored' &&
      signingBinding === 'verified' &&
      funded &&
      sponsor === 'ready' &&
      policy === 'allowed' &&
      suspension === 'clear' &&
      network === 'testnet';
    return {
      ready, missing, accountAddress, agentCredential, recoveryCredential,
      recoveryGuarantee: recoveryGuaranteeFor({ recoveryCredential, accountThreshold: w.threshold }),
      signingBoundary, funded,
      signingKey, signingBinding, sponsor, policy, suspension, network,
    };
  }

  /**
   * The provisioning join: the wallet's effective provisioning state,
   * with `payment_ready` reported ONLY when the provisioning is
   * `confirmed` AND the real readiness result is `ready` (see
   * `deriveProvisioningState`). The attempt comes from the configured
   * provisioning store (active, else confirmed); without a store the
   * join still works from the wallet record alone (attempt null).
   */
  getProvisioningState(walletId: string): {
    state: ProvisioningSummaryState;
    accountAddress: string | null;
    detail: string;
  } {
    const w = this.store.get(walletId);
    const attempt = this.provisioningStore
      ? (this.provisioningStore.getActiveAttempt(walletId) ??
        this.provisioningStore.getConfirmedAttempt(walletId))
      : null;
    return deriveProvisioningState(w, attempt, this.getPaymentReadiness(walletId));
  }

  /** Condition 3: independent signing key stored in the protected boundary. */
  private probeSigningKey(walletId: string): PaymentReadiness['signingKey'] {
    try {
      // A locked vault holds the key file but serves nothing: report the
      // key as unavailable, never as stored (stored would claim a signing
      // identity that cannot sign) and never as absent (absent would
      // claim no key exists when one does).
      if (this.keyStore.isUnlocked?.() === false) return 'unavailable';
      return this.keyStore.has(walletId) ? 'stored' : 'absent';
    } catch (e) {
      return signingProbeErrorKind(e) === 'unavailable' ? 'unavailable' : 'unknown';
    }
  }

  /** Custody-state probe. Never throws: null state + the error kind when unreadable. */
  private probeCustody(walletId: string): {
    state: KeyCustodyState | null;
    error: 'unavailable' | 'unknown' | null;
  } {
    try {
      return { state: this.keyStore.keyState(walletId), error: null };
    } catch (e) {
      return { state: null, error: signingProbeErrorKind(e) };
    }
  }

  /**
   * Condition 4: the boundary key is bound to this exact agent /
   * account. Verified only when the key-store public key is the
   * record's signing key, an account address is present, and no
   * rotation is pending. A pending rotation is `'rotation_pending'` —
   * the old key keeps signing, but the binding is in transition (the
   * on-chain credential still carries the old key; see the
   * `PaymentReadiness` doc). `onChainRevocation` is deliberately not
   * consulted here (it is generation-scoped and never reset by
   * `confirmRotation()`).
   */
  private evaluateSigningBinding(
    w: WalletRecord,
    custody: { state: KeyCustodyState | null; error: 'unavailable' | 'unknown' | null },
  ): PaymentReadiness['signingBinding'] {
    if (custody.state === null) return custody.error ?? 'unknown';
    if (w.pendingSigningPublicKeyHex !== null) return 'rotation_pending';
    if (w.accountAddress === null) return 'mismatch';
    if (custody.state.publicKeyHex === null) return 'mismatch';
    if (custody.state.publicKeyHex.toLowerCase() !== w.signingPublicKeyHex.toLowerCase()) return 'mismatch';
    return 'verified';
  }

  /** Condition 6: funded — for the intended amount when one is given. */
  private evaluateFunded(w: WalletRecord, amount: bigint | null): boolean {
    if (amount !== null) {
      if (amount <= 0n || w.balanceMicroCcd === null) return false;
      try {
        return BigInt(w.balanceMicroCcd) >= amount;
      } catch {
        return false;
      }
    }
    return w.fundingStatus === 'funded';
  }

  /** Condition 7: sponsor / facilitator readiness from the injected provider. */
  private evaluateSponsor(): PaymentReadiness['sponsor'] {
    if (!this.sponsorReadiness) return 'unknown';
    try {
      const v = this.sponsorReadiness();
      return v === 'ready' || v === 'unavailable' || v === 'unknown' ? v : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Condition 8: an owner-defined automatic payment policy permits the
   * intended payment. Without an amount this is the wallet-level
   * evidence: an enabled, unpaused, unrevoked `bounded_auto`
   * permission for this (owner, agent, network). A `manual` policy is
   * never satisfiable by the autonomous path (it needs an approval
   * token this call cannot supply). With an amount, the permission's
   * per-tx / daily / period caps must also admit it (same limits math
   * as `PermissionManager.authorizePayment`, minus the recipient
   * allowlist — there is no recipient in this call).
   */
  private evaluatePolicy(w: WalletRecord, amount: bigint | null): PaymentReadiness['policy'] {
    if (!this.permissions) return 'unknown';
    const p = this.permissions.getPermission(w.ownerWalletAddress, w.agentId, w.network);
    if (!p) return 'denied';
    if (p.revoked || !p.enabled || p.paused) return 'denied';
    if (p.network !== w.network) return 'denied';
    if (p.policy !== 'bounded_auto') return 'denied';
    if (amount !== null && !this.policyAllowsAmount(p, amount)) return 'denied';
    return 'allowed';
  }

  /** Amount-vs-limits check (mirrors `authorizePayment`'s limits math). */
  private policyAllowsAmount(p: AgentPermission, amount: bigint): boolean {
    if (amount <= 0n) return false;
    if (p.limits.perTxMicroCcd !== null && amount > p.limits.perTxMicroCcd) return false;
    const nowSec = this.nowSec();
    if (p.limits.dailyMicroCcd !== null) {
      const dayKey = readinessUtcDayKey(nowSec);
      const spent = p.dailySpent.get(dayKey) ?? 0n;
      let reserved = 0n;
      for (const r of p.reservations.values()) {
        if ((r.status === 'pending' || r.status === 'retained') && readinessUtcDayKey(r.createdAt) === dayKey) {
          reserved += r.amount;
        }
      }
      if (spent + reserved + amount > p.limits.dailyMicroCcd) return false;
    }
    if (p.limits.periodMicroCcd !== null && p.limits.periodSeconds !== null) {
      const ps = readinessPeriodStart(nowSec, p.limits.periodSeconds);
      const periodSpent = ps !== p.periodStart ? 0n : p.periodSpent;
      let reserved = 0n;
      for (const r of p.reservations.values()) {
        if ((r.status === 'pending' || r.status === 'retained') && r.createdAt >= ps && r.createdAt < ps + p.limits.periodSeconds!) {
          reserved += r.amount;
        }
      }
      if (periodSpent + reserved + amount > p.limits.periodMicroCcd) return false;
    }
    return true;
  }

  /**
   * Condition 9: the agent is not suspended or revoked. The record
   * status and the key-store custody state must BOTH allow signing: a
   * record that says `active` while the key is suspended at the
   * boundary (e.g. a crash between the two writes) is still suspended.
   * A custody state of `absent` is NOT a suspension — it is the
   * signing-key condition's job. An unreadable custody state is
   * `'unknown'` (the signing conditions already fail in that case).
   */
  private evaluateSuspension(
    w: WalletRecord,
    custody: { state: KeyCustodyState | null; error: 'unavailable' | 'unknown' | null },
  ): PaymentReadiness['suspension'] {
    if (w.status === 'paused') return 'suspended';
    if (w.status === 'revoked') return 'revoked';
    if (w.status === 'recovery_required') return 'recovery_required';
    if (custody.state === null) return 'unknown';
    if (custody.state.status === 'suspended') return 'suspended';
    if (custody.state.status === 'revoked') return 'revoked';
    return 'clear';
  }

  /**
   * Condition 10: the correct Testnet network is selected. The
   * record's genesis hash is the authoritative evidence (it is what
   * the chain identity derives from); the `network` label string is
   * not gated (its consistency is enforced at payment time by the
   * `signDigest` / permission network checks).
   */
  private evaluateNetwork(w: WalletRecord): PaymentReadiness['network'] {
    if (!w.genesisHash) return 'unknown';
    return w.genesisHash.toLowerCase() === TESTNET_GENESIS_HASH ? 'testnet' : 'wrong_network';
  }

  /**
   * Pause a wallet: signing is blocked IMMEDIATELY at the AgentTrust
   * policy/signing boundary (the key store suspends the key and the
   * permission is paused), so a compromised agent key cannot sign any
   * new payment through AgentTrust the moment the owner pauses. This is
   * the off-chain suspension — it does NOT touch the on-chain account:
   * the stolen key can still be used directly on chain until the owner
   * completes the on-chain credential update. `opts.reason` and
   * `opts.authorizedBy` (the owner wallet address, or the operator
   * identity that authorized the pause) are recorded in the audit event
   * so every pause names who authorized it and why. Backward
   * compatible: existing one-argument callers are unaffected.
   */
  pause(walletId: string, opts?: { reason?: string; authorizedBy?: string }): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    w.status = 'paused';
    w.updatedAt = this.nowSec();
    const detail = [
      'paused',
      opts?.reason !== undefined ? `reason=${opts.reason}` : '',
      opts?.authorizedBy !== undefined ? `authorizedBy=${opts.authorizedBy}` : '',
    ].filter(Boolean).join(' ');
    this.store.save(w, 'wallet_paused', detail);
    // Suspend at the signing boundary too: the key cannot sign even
    // through a direct service call. A store failure throws (the DB
    // record is already saved; the caller sees the failure).
    this.keyStore.suspend(walletId, opts?.reason ?? 'wallet paused');
    if (this.permissions) {
      this.permissions.pausePermission(w.ownerWalletAddress, w.agentId, w.network);
    }
    return { ok: true };
  }

  resume(walletId: string): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    // Incident guard (recovery security): a wallet with an OPEN
    // incident that does not yet allow resumption must not resume — an
    // accidental resume mid-recovery would re-enable signing with a
    // compromised key. `incidentBlocksResume` is false once a planned
    // rotation is confirmed with chain evidence (incident still open,
    // resumption allowed) or the incident is closed. A containment
    // incident never allows resumption of the old wallet.
    if (incidentBlocksResume(this.incidentStore.getOpenForWallet(walletId))) {
      return { ok: false, reason: 'incident_open' };
    }
    w.status = w.fundingStatus === 'funded' ? 'active' : 'awaiting_funding';
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_resumed', 'resumed');
    // Resume at the signing boundary too. A revoked key store refuses
    // (terminal); the throw propagates — the wallet must not claim to be
    // resumed while its key cannot sign.
    this.keyStore.resume(walletId);
    if (this.permissions) {
      this.permissions.resumePermission(w.ownerWalletAddress, w.agentId, w.network);
    }
    return { ok: true };
  }

  /**
   * Begin an auditable incident procedure (step 1): owner-authorized
   * immediate off-chain pause + incident record of the given kind.
   * `opts.reason` and `opts.authorizedBy` (the owner address) are
   * required and are recorded in the `wallet_paused` audit event AND in
   * the incident record. `opts.kind` selects the lifecycle:
   * `planned_rotation` when the old key is still available,
   * `containment` when the key is lost or compromised. Refuses when
   * the wallet does not exist, is revoked, or already has an open
   * incident (`incident_already_open`). The pause runs first: if it
   * fails, no incident is created. The incident is created with its
   * first step (`paused`); later steps go through
   * `recordIncidentStep`, which enforces the step order and the
   * evidence rules for the incident's kind. The incident log is the
   * store wired in the constructor (durable
   * `<stateDir>/recovery-incidents.jsonl` when the launcher passes
   * one; in-memory only otherwise).
   */
  beginRecoveryIncident(
    walletId: string,
    opts: { reason: string; authorizedBy: string; kind: RecoveryIncidentKind },
  ): { ok: true; incident: RecoveryIncident } | { ok: false; reason: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (!opts.reason || !opts.authorizedBy) return { ok: false, reason: 'incident_authorization_missing' };
    if (this.incidentStore.getOpenForWallet(walletId)) return { ok: false, reason: 'incident_already_open' };
    const paused = this.pause(walletId, { reason: opts.reason, authorizedBy: opts.authorizedBy });
    if (!paused.ok) return { ok: false, reason: paused.reason ?? 'wallet_pause_failed' };
    const incident = this.incidentStore.create({
      kind: opts.kind,
      walletId,
      agentId: w.agentId,
      ownerWalletAddress: w.ownerWalletAddress,
      reason: opts.reason,
      authorizedBy: opts.authorizedBy,
      atSec: this.nowSec(),
    });
    return { ok: true, incident };
  }

  /**
   * Begin a compromise incident (step 1): a containment incident — the
   * key is lost or compromised and the old key cannot sign. Same
   * refuses and pause-first behavior as `beginRecoveryIncident` with
   * kind `containment`.
   */
  beginCompromiseIncident(
    walletId: string,
    opts: { reason: string; authorizedBy: string },
  ): { ok: true; incident: RecoveryIncident } | { ok: false; reason: string } {
    return this.beginRecoveryIncident(walletId, { ...opts, kind: 'containment' });
  }

  /**
   * The compromise incident for a wallet: the open one if any, else the
   * most recent closed one, else null — with its derived state
   * (current step, allowed next steps, whether payments may resume).
   */
  getCompromiseIncident(walletId: string): {
    incident: RecoveryIncident | null;
    state: ReturnType<typeof deriveIncidentState> | null;
  } {
    const incident =
      this.incidentStore.getOpenForWallet(walletId) ??
      this.incidentStore.listForWallet(walletId).at(-1) ??
      null;
    return { incident, state: incident ? deriveIncidentState(incident) : null };
  }

  /**
   * Record one step of the incident procedure (steps 2+). The store
   * enforces the step order for the incident's kind
   * (`incident_step_out_of_order` on a skipped or repeated step); this
   * method additionally validates the step's evidence against the
   * wallet record and the previous step, fail-closed.
   * Planned rotation (`rotation_*`):
   * - `rotation_begun`: `rotate()` must already have run (a pending key exists).
   * - `rotation_built`: evidence must carry the rotation build's digest (`signDigestHex`, 64 hex).
   * - `rotation_submitted` / `rotation_finalized`: evidence must carry the transaction hash (`txHash`, 64 hex).
   * - `rotation_verified`: evidence must be the `verifyCredentialKey` result for the agent credential
   *   index — `verified: 'true'`, the account address, the credential index, and the PENDING public
   *   key (same checks as `confirmKeyRotationVerified`, without promoting).
   * - `rotation_confirmed`: `confirmKeyRotationVerified()` must already have succeeded — no pending
   *   key remains and the active key is the one the evidence names.
   * - `resumed`: `resume()` must already have succeeded (wallet `active` / `awaiting_funding`).
   * - `abandoned`: no evidence required; an explicit owner decision, recorded in the audit trail.
   * Containment (`drain_*` / `containment_*`):
   * - `drain_begun` / `containment_begun`: evidence must carry the stage build's digest (`signDigestHex`, 64 hex).
   * - `drain_submitted` / `containment_submitted`: evidence must carry the transaction hash (`txHash`, 64 hex).
   * - `drain_finalized` / `containment_finalized`: evidence must carry the SAME transaction hash as the
   *   submitted step AND `outcome: 'success'` — any other outcome is recorded as `*_failed` instead.
   * - `drain_failed` / `containment_failed`: evidence must carry the failed transaction's hash AND a
   *   non-empty `reason`; the machine returns to the stage's start for a retry.
   * - `drain_verified`: evidence must be the observed drain outcome — `verified: 'true'`, the account
   *   address, `balanceMicroCcd: '0'`, and the finalized drain hash.
   * - `containment_verified`: evidence must be the observed credential-update outcome — `verified: 'true'`,
   *   the account address, `threshold: '2'`, `credentialCount: '3'`, and the finalized containment hash.
   * - `unrecoverable`: evidence must be the verified determination that the recovery credential is no
   *   longer on the account — `verified: 'true'`, the account address, `recoveryCredentialPresent: 'false'`.
   * - `abandoned`: the wallet must already be revoked (`wallet_not_revoked` otherwise); an explicit owner
   *   decision, recorded in the audit trail.
   * Evidence is string-valued only — never a private key.
   */
  recordIncidentStep(
    walletId: string,
    step: RecoveryIncidentStepName,
    opts: { actor?: string; detail?: string; evidence?: Record<string, string> } = {},
  ): { ok: true; incident: RecoveryIncident } | { ok: false; reason: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    const incident = this.incidentStore.getOpenForWallet(walletId);
    if (!incident) return { ok: false, reason: 'incident_not_found' };
    // Step order first: a skipped or repeated step reports out-of-order,
    // not a confusing evidence error for a step that was never reached.
    if (!deriveIncidentState(incident).nextSteps.includes(step)) {
      return { ok: false, reason: 'incident_step_out_of_order' };
    }
    const evidence = opts.evidence ?? {};
    const check = this.checkIncidentStepEvidence(w, incident, step, evidence);
    if (!check.ok) return check;
    const recorded = this.incidentStore.recordStep(incident.id, {
      step,
      atSec: this.nowSec(),
      actor: opts.actor ?? incident.authorizedBy,
      detail: opts.detail,
      evidence: Object.keys(evidence).length ? evidence : undefined,
    });
    return recorded.ok ? { ok: true, incident: recorded.incident } : { ok: false, reason: recorded.reason };
  }

  /** Step-evidence validation for `recordIncidentStep` (fail-closed). */
  private checkIncidentStepEvidence(
    w: WalletRecord,
    incident: RecoveryIncident,
    step: RecoveryIncidentStepName,
    evidence: Record<string, string>,
  ): { ok: true } | { ok: false; reason: string } {
    const hex64 = /^[0-9a-fA-F]{64}$/;
    // Evidence of the step being transitioned FROM — the previous
    // stage's outcome the new step must be consistent with (the
    // finalized hash must match the submitted hash; verification must
    // name the finalized transaction).
    const prevEvidence = incident.steps[incident.steps.length - 1]?.evidence ?? {};
    const prevTxHash = (prevEvidence.txHash ?? '').toLowerCase();
    switch (step) {
      case 'rotation_begun':
        if (!w.pendingSigningPublicKeyHex) return { ok: false, reason: 'no_pending_rotation' };
        return { ok: true };
      case 'rotation_built':
        if (!evidence.signDigestHex || !hex64.test(evidence.signDigestHex)) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'rotation_submitted':
      case 'rotation_finalized':
        if (!evidence.txHash || !hex64.test(evidence.txHash)) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'rotation_verified':
        if (evidence.verified !== 'true') return { ok: false, reason: 'rotation_not_verified' };
        if (w.accountAddress === null || evidence.accountAddress !== w.accountAddress) {
          return { ok: false, reason: 'account_mismatch' };
        }
        if (!w.pendingSigningPublicKeyHex) return { ok: false, reason: 'no_pending_rotation' };
        if (
          !evidence.expectedPublicKeyHex ||
          evidence.expectedPublicKeyHex.toLowerCase() !== w.pendingSigningPublicKeyHex.toLowerCase()
        ) {
          return { ok: false, reason: 'key_mismatch' };
        }
        // Account-domain check, same as `confirmKeyRotationVerified`:
        // the evidence names the ACCOUNT index (always 0 for the agent
        // credential); the record's `credentialIndex` is the IDENTITY
        // number and must never be compared against it.
        if (evidence.credentialIndex !== String(AGENT_ACCOUNT_CREDENTIAL_INDEX)) {
          return { ok: false, reason: 'credential_index_mismatch' };
        }
        return { ok: true };
      case 'rotation_confirmed':
        if (w.pendingSigningPublicKeyHex) return { ok: false, reason: 'rotation_not_confirmed' };
        if (
          !evidence.expectedPublicKeyHex ||
          evidence.expectedPublicKeyHex.toLowerCase() !== w.signingPublicKeyHex.toLowerCase()
        ) {
          return { ok: false, reason: 'key_mismatch' };
        }
        return { ok: true };
      case 'resumed':
        if (w.status !== 'active' && w.status !== 'awaiting_funding') {
          return { ok: false, reason: 'wallet_not_resumed' };
        }
        return { ok: true };
      case 'paused':
        return { ok: true };
      case 'abandoned':
        // A containment incident may be abandoned only after the wallet
        // is revoked (the old account is terminally retired); a planned
        // rotation may be abandoned at any open step, as before.
        if (incident.kind === 'containment' && w.status !== 'revoked') {
          return { ok: false, reason: 'wallet_not_revoked' };
        }
        return { ok: true };
      case 'drain_begun':
      case 'containment_begun':
        if (!evidence.signDigestHex || !hex64.test(evidence.signDigestHex)) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'drain_submitted':
      case 'containment_submitted':
        if (!evidence.txHash || !hex64.test(evidence.txHash)) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'drain_finalized':
      case 'containment_finalized': {
        if (!evidence.txHash || !hex64.test(evidence.txHash) || evidence.txHash.toLowerCase() !== prevTxHash) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        if (evidence.outcome !== 'success') {
          return { ok: false, reason: step === 'drain_finalized' ? 'drain_not_finalized' : 'containment_not_finalized' };
        }
        return { ok: true };
      }
      case 'drain_failed':
      case 'containment_failed': {
        if (!evidence.txHash || !hex64.test(evidence.txHash) || evidence.txHash.toLowerCase() !== prevTxHash) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        if (!evidence.reason || !evidence.reason.trim()) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      }
      case 'drain_verified':
        if (evidence.verified !== 'true') return { ok: false, reason: 'drain_not_verified' };
        if (w.accountAddress === null || evidence.accountAddress !== w.accountAddress) {
          return { ok: false, reason: 'account_mismatch' };
        }
        if (evidence.balanceMicroCcd !== '0') return { ok: false, reason: 'drain_not_verified' };
        if (!evidence.txHash || !hex64.test(evidence.txHash) || evidence.txHash.toLowerCase() !== prevTxHash) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'containment_verified':
        if (evidence.verified !== 'true') return { ok: false, reason: 'containment_not_verified' };
        if (w.accountAddress === null || evidence.accountAddress !== w.accountAddress) {
          return { ok: false, reason: 'account_mismatch' };
        }
        if (evidence.threshold !== '2' || evidence.credentialCount !== '3') {
          return { ok: false, reason: 'containment_not_verified' };
        }
        if (!evidence.txHash || !hex64.test(evidence.txHash) || evidence.txHash.toLowerCase() !== prevTxHash) {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      case 'unrecoverable':
        if (evidence.verified !== 'true') return { ok: false, reason: 'evidence_invalid' };
        if (w.accountAddress === null || evidence.accountAddress !== w.accountAddress) {
          return { ok: false, reason: 'account_mismatch' };
        }
        if (evidence.recoveryCredentialPresent !== 'false') {
          return { ok: false, reason: 'evidence_invalid' };
        }
        return { ok: true };
      default:
        return { ok: false, reason: 'incident_step_invalid' };
    }
  }

  /**
   * Revoke a wallet TERMINALLY: the status becomes `revoked`, the key is
   * revoked at the signing boundary (kept, marked revoked, for audit —
   * the store keeps recording `revoked` + `onChainRevocation`, so a
   * revoked key can never be silently re-keyed), and the permission is
   * revoked — no new signing through AgentTrust, ever, for this wallet
   * id. The key material itself is purged only when the wallet is
   * re-provisioned (`reprovision()` removes it before generating a fresh
   * key). Like `pause()`, this is off-chain: the on-chain account is NOT
   * changed by it (there is no on-chain account deletion; the
   * credential update is a separate, later step). `opts.reason` and
   * `opts.authorizedBy` are recorded in the audit event. Backward
   * compatible: existing one-argument callers are unaffected.
   */
  revoke(walletId: string, opts?: { reason?: string; authorizedBy?: string }): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    w.status = 'revoked';
    w.updatedAt = this.nowSec();
    const detail = [
      'revoked',
      opts?.reason !== undefined ? `reason=${opts.reason}` : '',
      opts?.authorizedBy !== undefined ? `authorizedBy=${opts.authorizedBy}` : '',
    ].filter(Boolean).join(' ');
    this.store.save(w, 'wallet_revoked', detail);
    // Revoke at the signing boundary (the key file is kept, marked
    // revoked, for audit — the store must keep recording `revoked`, so
    // the wallet can never be silently re-keyed). A store failure
    // throws — the DB record is already saved; the caller sees the
    // failure and the key is not silently left usable.
    this.keyStore.revokeKey(walletId, opts?.reason ?? 'wallet revoked');
    if (this.permissions) {
      this.permissions.revokePermission(w.ownerWalletAddress, w.agentId, w.network);
      this.permissions.invalidateWallet(w.ownerWalletAddress);
    }
    return { ok: true };
  }

  /**
   * Re-provision a revoked wallet with a FRESH keypair. The walletId is reused
   * so the audit trail (`wallet_events`) stays attached to one record; the
   * old on-chain account (if any) is retired with the old key and the wallet
   * starts again as `awaiting_funding` with no account address. The old key
   * was already revoked by `revoke()` (kept, marked revoked, for audit);
   * it is removed again defensively before generating the new one, and any pending rotation
   * is discarded. `createdAt` is kept from the original
   * provisioning (the record's birth); the re-provision time is in the event
   * log. Never called for a live wallet — that path is `rotate()`.
   */
  private reprovision(existing: WalletRecord): ProvisionResult {
    this.keyStore.remove(existing.walletId);
    const { publicKeyHex } = this.keyStore.ensure(existing.walletId);
    const { signer, locked } = this.loadSigner(existing.walletId);
    if (locked) return { ok: false, reason: 'vault_locked' };
    if (!signer) return { ok: false, reason: 'signing_identity_missing' };
    const now = this.nowSec();
    const wallet: WalletRecord = {
      ...existing,
      accountAddress: null,
      signingPublicKeyHex: publicKeyHex,
      status: 'awaiting_funding',
      fundingStatus: 'unknown',
      balanceMicroCcd: null,
      updatedAt: now,
      // The old on-chain account (if any) is retired with the old key:
      // the new wallet has no account, no deployment, and no recovery
      // credential until it is deployed again. Inheriting the old
      // deployment/recovery state would claim a recovery credential the
      // new wallet does not have.
      deploymentStatus: 'not_deployed',
      recoveryCredentialStatus: 'not_installed',
      credentialIndex: null,
      threshold: null,
      recoveryPublicKeyHex: null,
      agentCredentialId: null,
      recoveryCredentialId: null,
      pendingSigningPublicKeyHex: null,
    };
    this.store.save(wallet, 'wallet_reprovisioned', `signingPublicKey=${publicKeyHex.slice(0, 12)}…`);
    return { ok: true, wallet, created: true, signer };
  }

  /**
   * Rotate the signing key of a LIVE wallet — PHASE 1 (begin). The key
   * store generates a fresh keypair in the protected boundary and stores
   * it as PENDING; the OLD key stays active and keeps signing. The wallet
   * status does NOT change and `recovery_required` is NOT set at this
   * point. The pending public key is recorded in the wallet record so the
   * owner can perform the on-chain credential update against it. A revoked
   * wallet cannot be rotated (revoke + re-provision instead); a wallet
   * whose key is missing fails closed as `signing_identity_missing`; a
   * second rotate while one is pending fails as `rotation_pending`
   * (confirm or cancel first). The account address is unchanged by
   * rotation. When there is no on-chain account yet, confirming is still
   * required to promote the pending key — the pending key never signs
   * before confirmation.
   */
  rotate(walletId: string): { ok: true; wallet: WalletRecord; publicKeyHex: string; previousPublicKeyHex: string } | { ok: false; reason: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    let rotated: { publicKeyHex: string; previousPublicKeyHex: string };
    try {
      rotated = this.keyStore.rotate(walletId);
    } catch (e) {
      if (keyStoreErrorCode(e) === 'rotation_pending') return { ok: false, reason: 'rotation_pending' };
      return { ok: false, reason: 'signing_identity_missing' };
    }
    w.pendingSigningPublicKeyHex = rotated.publicKeyHex;
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_key_rotation_begun', `pendingSigningPublicKey=${rotated.publicKeyHex.slice(0, 12)}… previousSigningPublicKey=${rotated.previousPublicKeyHex.slice(0, 12)}…`);
    return { ok: true, wallet: w, publicKeyHex: rotated.publicKeyHex, previousPublicKeyHex: rotated.previousPublicKeyHex };
  }

  /**
   * Confirm a pending rotation — PHASE 2 (promote). The pending key
   * becomes the active key (the old key is retired to the store's audit
   * archive) and the wallet returns to `active` when funded, otherwise
   * `awaiting_funding`, with the SAME account address. Call this AFTER the
   * owner has rotated the on-chain credential key in a planned rotation
   * (UpdateCredentialKeys, signed by the OLD credential being rotated —
   * see the module header) for a wallet with an on-chain account; for a
   * wallet with no on-chain account yet it just promotes the key. A
   * compromised or lost-key incident cannot complete that rotation with
   * the recovery credential — it must use containment, then abandon the
   * account and re-provision a new one. This is an owner attestation —
   * the manager cannot verify the on-chain rotation itself.
   *
   * LEGACY fallback: a wallet rotated under the old contract is stuck in
   * `recovery_required` with no pending key (the old `rotate()` already
   * destroyed the old key and set the status). Confirming such a wallet
   * just clears the status — the new key is already active in the store.
   */
  confirmKeyRotation(walletId: string): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.pendingSigningPublicKeyHex) {
      let confirmed: { publicKeyHex: string; previousPublicKeyHex: string };
      try {
        confirmed = this.keyStore.confirmRotation(walletId);
      } catch {
        return { ok: false, reason: 'no_pending_rotation' };
      }
      w.signingPublicKeyHex = confirmed.publicKeyHex;
      w.pendingSigningPublicKeyHex = null;
      w.status = w.fundingStatus === 'funded' ? 'active' : 'awaiting_funding';
      w.updatedAt = this.nowSec();
      this.store.save(w, 'wallet_key_rotation_confirmed', `signingPublicKey=${confirmed.publicKeyHex.slice(0, 12)}… previousSigningPublicKey=${confirmed.previousPublicKeyHex.slice(0, 12)}…`);
      return { ok: true };
    }
    // Legacy fallback: no pending key. Only a wallet stuck in
    // `recovery_required` by the old contract can be confirmed this way.
    if (w.status !== 'recovery_required') return { ok: false, reason: 'no_pending_rotation' };
    w.status = w.fundingStatus === 'funded' ? 'active' : 'awaiting_funding';
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_key_rotation_confirmed', 'legacy rotation confirmed (no pending key)');
    return { ok: true };
  }

  /**
   * Confirm a pending rotation — PHASE 2 (verified). Same promotion as
   * `confirmKeyRotation()` (the pending key becomes active, the old key
   * is retired to the store's audit archive), but ONLY after chain
   * evidence that the on-chain credential key actually rotated:
   * `evidence` is what `verifyCredentialKey()` returns for the agent
   * credential index — `verified: true`, the account address, the
   * credential index, and the public key the chain now carries. The
   * evidence must match this wallet (account address, credential index,
   * and the PENDING public key — or, for the legacy `recovery_required`
   * fallback, the active signing key). The evidence's credential index
   * is the ACCOUNT index (`AGENT_ACCOUNT_CREDENTIAL_INDEX`, always 0
   * for the agent credential) — NOT the record's `credentialIndex`,
   * which is the agent's IDENTITY credential number (0..25) and is a
   * different number space; comparing the two refused a valid rotation
   * for every agent whose identity number is not 0. Any
   * mismatch refuses with a specific reason and the pending key is NOT
   * promoted. Use this instead of the blind `confirmKeyRotation()`
   * whenever chain evidence is available; the blind method is kept for
   * the no-chain-check path and for backward compatibility. The manager
   * itself makes no chain call — the rotation command verifies via
   * `verifyCredentialKey` first, mirroring `recordRecoveryStatus`'s
   * pattern. The audit event is `wallet_key_rotation_verified`
   * (distinct from the blind `wallet_key_rotation_confirmed`), so a
   * later audit can tell the two apart.
   */
  confirmKeyRotationVerified(
    walletId: string,
    evidence: { accountAddress: string; credentialIndex: number; expectedPublicKeyHex: string; verified: boolean },
  ): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (!evidence.verified) return { ok: false, reason: 'rotation_not_verified' };
    if (w.accountAddress === null || evidence.accountAddress !== w.accountAddress) {
      return { ok: false, reason: 'account_mismatch' };
    }
    if (!Number.isInteger(evidence.credentialIndex) || evidence.credentialIndex < 0 || evidence.credentialIndex > 25) {
      return { ok: false, reason: 'credential_index_mismatch' };
    }
    // Account-domain check: the agent credential always occupies account
    // index 0 (`AGENT_ACCOUNT_CREDENTIAL_INDEX`). The record's
    // `credentialIndex` is the IDENTITY number — a different number
    // space — and must never be compared against this evidence.
    if (evidence.credentialIndex !== AGENT_ACCOUNT_CREDENTIAL_INDEX) {
      return { ok: false, reason: 'credential_index_mismatch' };
    }
    if (!/^[0-9a-fA-F]{64}$/.test(evidence.expectedPublicKeyHex)) {
      return { ok: false, reason: 'key_mismatch' };
    }
    const expected = evidence.expectedPublicKeyHex.toLowerCase();
    if (w.pendingSigningPublicKeyHex) {
      if (expected !== w.pendingSigningPublicKeyHex.toLowerCase()) {
        return { ok: false, reason: 'key_mismatch' };
      }
      let confirmed: { publicKeyHex: string; previousPublicKeyHex: string };
      try {
        confirmed = this.keyStore.confirmRotation(walletId);
      } catch {
        return { ok: false, reason: 'no_pending_rotation' };
      }
      w.signingPublicKeyHex = confirmed.publicKeyHex;
      w.pendingSigningPublicKeyHex = null;
      w.status = w.fundingStatus === 'funded' ? 'active' : 'awaiting_funding';
      w.updatedAt = this.nowSec();
      this.store.save(w, 'wallet_key_rotation_verified', `account=${evidence.accountAddress} credentialIndex=${evidence.credentialIndex} signingPublicKey=${confirmed.publicKeyHex.slice(0, 12)}… previousSigningPublicKey=${confirmed.previousPublicKeyHex.slice(0, 12)}…`);
      return { ok: true };
    }
    // Legacy fallback: no pending key. Only a wallet stuck in
    // `recovery_required` by the old contract can be confirmed this way;
    // the expected key must be the key already active in the store.
    if (w.status !== 'recovery_required') return { ok: false, reason: 'no_pending_rotation' };
    if (expected !== w.signingPublicKeyHex.toLowerCase()) return { ok: false, reason: 'key_mismatch' };
    w.status = w.fundingStatus === 'funded' ? 'active' : 'awaiting_funding';
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_key_rotation_verified', `account=${evidence.accountAddress} credentialIndex=${evidence.credentialIndex} legacy rotation verified (no pending key)`);
    return { ok: true };
  }

  /**
   * Cancel a pending rotation: the pending key is discarded and the old
   * key keeps signing. The wallet status does not change. No pending
   * rotation → `no_pending_rotation`.
   */
  cancelKeyRotation(walletId: string): { ok: boolean; reason?: string } {
    const w = this.store.get(walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (!w.pendingSigningPublicKeyHex) return { ok: false, reason: 'no_pending_rotation' };
    try {
      this.keyStore.cancelRotation(walletId);
    } catch {
      return { ok: false, reason: 'no_pending_rotation' };
    }
    w.pendingSigningPublicKeyHex = null;
    w.updatedAt = this.nowSec();
    this.store.save(w, 'wallet_key_rotation_cancelled', 'pending rotation discarded; old key still active');
    return { ok: true };
  }

  /**
   * Sign one sponsored transfer transaction only after binding checks
   * pass. The transaction is required: the sender must be this wallet's
   * recorded on-chain account, the recipient and amount the permission
   * check evaluates are derived from the transaction payload, and the
   * digest signed is recomputed from the transaction here — a
   * caller-supplied digest or parameter that differs from the
   * transaction is refused. There is no digest-only transfer path.
   */
  signDigest(args: {
    walletId: string;
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    digest: Uint8Array;
    /** The sponsored transfer transaction the digest was computed from. */
    transaction?: unknown;
    /**
     * Reservation already made for this payment by the caller (the payment
     * pipeline reserves before signing). Passed to the permission check so
     * this payment's own capacity is not counted twice. Optional; absent
     * when the signer is called without a prior reservation.
     */
    reservationId?: string;
    /** Caller-asserted parameters; must match the transaction exactly. */
    params: { recipient?: string; amountMicroCcd?: string; context?: string };
  }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string } {
    const w = this.store.get(args.walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.agentId !== args.agentId) return { ok: false, reason: 'agent_mismatch' };
    if (w.ownerWalletAddress !== args.ownerWalletAddress) return { ok: false, reason: 'owner_mismatch' };
    if (w.network !== args.network) return { ok: false, reason: 'wrong_network' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (w.status === 'paused') return { ok: false, reason: 'wallet_paused' };
    if (w.status === 'recovery_required') return { ok: false, reason: 'recovery_required' };

    if (!w.accountAddress) return { ok: false, reason: 'wallet_sender_unavailable' };
    const validated = validateTransactionSigningIntent(args.transaction, w.accountAddress, { now: this.now });
    if (!validated.ok) return { ok: false, reason: validated.reason };
    const intent = validated.intent;
    if (
      !(args.digest instanceof Uint8Array) ||
      Buffer.from(args.digest).toString('hex') !== intent.digestHex ||
      args.params?.recipient !== intent.recipient ||
      args.params?.amountMicroCcd !== intent.amountMicroCcd
    ) {
      return { ok: false, reason: 'transaction_mismatch' };
    }

    // Permission check: the constructor requires a permission manager, so
    // this check is always wired; it evaluates the transaction's own
    // recipient and amount, never caller-asserted copies.
    if (!this.permissions) return { ok: false, reason: 'permission_store_unavailable' };
    let r: { ok: boolean; reason?: string };
    try {
      r = this.permissions.isPaymentAllowed({
        walletAddress: w.ownerWalletAddress,
        agentId: args.agentId,
        network: args.network,
        recipient: intent.recipient,
        amountMicroCcd: intent.amountMicroCcd,
        context: args.params.context ?? '',
        excludeReservationId: args.reservationId,
      });
    } catch {
      return { ok: false, reason: 'permission_store_unavailable' };
    }
    if (!r.ok) return { ok: false, reason: r.reason ?? 'permission_denied' };

    return this.signWithCustodyChecks(w, Buffer.from(intent.digestHex, 'hex'), args.transaction, 'wallet_signed',
      `digest=${intent.digestHex.slice(0, 16)}… sender=${intent.sender} recipient=${intent.recipient} amountMicroCcd=${intent.amountMicroCcd} nonce=${intent.nonce} context=${args.params.context ?? ''}`);
  }

  /**
   * Operator-only signing for credential deployment, where the payload is
   * not a transfer transaction. This is reachable only from operator
   * tooling running in the control-plane process after the operator has
   * unlocked the vault; it is never wired to a runtime, session, or HTTP
   * authorization, and the purpose must name a deployment step. Transfer
   * signing must use `signDigest`, which binds the signature to a
   * validated transaction.
   */
  signOperatorDigest(args: {
    walletId: string;
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    digest: Uint8Array;
    purpose: 'credential-deployment' | 'credential-deployment-step2';
  }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string } {
    if (args.purpose !== 'credential-deployment' && args.purpose !== 'credential-deployment-step2') {
      return { ok: false, reason: 'operator_purpose_not_allowed' };
    }
    if (!(args.digest instanceof Uint8Array) || args.digest.length !== 32) {
      return { ok: false, reason: 'invalid_digest' };
    }
    const w = this.store.get(args.walletId);
    if (!w) return { ok: false, reason: 'wallet_not_found' };
    if (w.agentId !== args.agentId) return { ok: false, reason: 'agent_mismatch' };
    if (w.ownerWalletAddress !== args.ownerWalletAddress) return { ok: false, reason: 'owner_mismatch' };
    if (w.network !== args.network) return { ok: false, reason: 'wrong_network' };
    if (w.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
    if (w.status === 'paused') return { ok: false, reason: 'wallet_paused' };
    if (w.status === 'recovery_required') return { ok: false, reason: 'recovery_required' };
    return this.signWithCustodyChecks(w, args.digest, undefined, 'wallet_signed_operator',
      `digest=${Buffer.from(args.digest).toString('hex').slice(0, 16)}… purpose=${args.purpose}`);
  }

  /**
   * Custody, signing-binding, and vault checks shared by every signing
   * path, then exactly one signature over `digest`. When a transaction is
   * supplied it is forwarded to the signer so an out-of-process signing
   * service can recompute the digest from it as well.
   */
  private signWithCustodyChecks(
    w: WalletRecord,
    digest: Uint8Array,
    transaction: unknown,
    event: string,
    detail: string,
  ): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string } {
    // Custody state at the key store: a suspended or revoked key never
    // signs, even if the DB record says otherwise (e.g. suspended
    // directly at the service). The signing service enforces this too;
    // this check covers the durable file-store fallback, where `load()`
    // is a dumb key-material accessor by design.
    const custody = this.keyStore.keyState(w.walletId);
    if (custody.status === 'suspended') return { ok: false, reason: 'key_suspended' };
    if (custody.status === 'revoked') return { ok: false, reason: 'key_revoked' };
    if (custody.status === 'absent') return { ok: false, reason: 'signing_identity_missing' };

    // Per-call binding (defence in depth): the key store's ACTIVE public
    // key must equal the wallet record's signing key. Readiness
    // (`signing_binding`) proves the same equality, but the payment path
    // must not depend on a readiness check having run first — a key
    // swapped after provisioning must fail here, at the sign call, with
    // no signature produced. During a pending rotation
    // `keyState().publicKeyHex` is still the old (active) key, so the old
    // key keeps signing until `confirmKeyRotationVerified` promotes the
    // new key in the store and the record together; after promotion both
    // name the new key.
    if (custody.publicKeyHex === null || custody.publicKeyHex.toLowerCase() !== w.signingPublicKeyHex.toLowerCase()) {
      return { ok: false, reason: 'signing_binding_mismatch' };
    }

    const { signer, locked } = this.loadSigner(w.walletId);
    if (locked) return { ok: false, reason: 'vault_locked' };
    if (!signer) return { ok: false, reason: 'signing_identity_missing' };
    let signature: { 0: { 0: string } };
    try {
      signature = signer.signDigest(digest, transaction);
    } catch (e) {
      if (vaultErrorCode(e) === 'vault_locked' || this.keyStore.isUnlocked?.() === false) {
        return { ok: false, reason: 'vault_locked' };
      }
      throw e;
    }
    this.store.save(w, event, detail);
    return { ok: true, signature, publicKeyHex: signer.publicKeyHex };
  }

  events(walletId: string, limit = 100): ReturnType<WalletStore['events']> {
    return this.store.events(walletId, limit);
  }
}

// ─── readiness helpers ─────────────────────────────────────────────────────

/**
 * Classify a signing-probe throw: a down / refusing signing service →
 * `'unavailable'`; anything else → `'unknown'`. Same classification
 * the old `probeSigningBoundary` used.
 */
function signingProbeErrorKind(e: unknown): 'unavailable' | 'unknown' {
  const message = (e as Error)?.message ?? '';
  if (message.startsWith('signing_service_unavailable') || message.startsWith('agent_signing_rejected')) {
    return 'unavailable';
  }
  return 'unknown';
}

/** Derived `signingBoundary` umbrella over the signing key + binding. */
function deriveSigningBoundary(
  signingKey: SigningKeyState,
  signingBinding: SigningBindingState,
): PaymentReadiness['signingBoundary'] {
  if (signingKey === 'stored' && signingBinding === 'verified') return 'ok';
  if (signingKey === 'unavailable' || signingBinding === 'unavailable') return 'unavailable';
  return 'unknown';
}

/**
 * Parse an intended payment amount for `getPaymentReadiness`. `null`
 * means no amount was given (wallet-level check only). An unparseable
 * value parses to `0n`, which fails closed (`funded` false, policy
 * denies) rather than silently ignoring the caller's amount.
 */
function parseReadinessAmount(value: bigint | string | number | undefined): bigint | null {
  if (value === undefined) return null;
  try {
    return BigInt(value as never);
  } catch {
    return 0n;
  }
}

/**
 * UTC day key (`YYYY-MM-DD`) for spending-limit accounting. Mirrors the
 * private `utcDayKey` in `permissions.ts` exactly (it is not exported
 * there and this file must not edit it); keep the two in sync.
 */
function readinessUtcDayKey(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Period-start epoch seconds for spending-limit accounting. Mirrors the
 * private `periodStart` in `permissions.ts` exactly; keep in sync.
 */
function readinessPeriodStart(unixSeconds: number, periodSeconds: number): number {
  return Math.floor(unixSeconds / periodSeconds) * periodSeconds;
}

// ─── challenge helper (reuse pairing primitive shape) ──────────────────────

export function createWalletChallenge(opts: {
  ownerWalletAddress: string;
  agentId: string;
  network: string;
  action: string;
  ttlSeconds?: number;
  now?: () => number;
}): {
  id: string;
  message: string;
  network: string;
  ownerWalletAddress: string;
  agentId: string;
  action: string;
  expiresAt: number;
  createdAt: number;
  used: boolean;
} {
  const now = opts.now ?? (() => Date.now());
  const ttl = opts.ttlSeconds ?? 300;
  const nonce = Buffer.from(randomBytes(16)).toString('hex');
  const nowSec = Math.floor(now() / 1000);
  const expiresAt = nowSec + ttl;
  const id = createHash('sha256').update(`${opts.ownerWalletAddress}:${opts.agentId}:${opts.network}:${opts.action}:${nonce}:${expiresAt}`).digest('hex');
  const message = `AgentTrust wallet\nowner=${opts.ownerWalletAddress}\nagent=${opts.agentId}\nnetwork=${opts.network}\naction=${opts.action}\nnonce=${nonce}\nexpires=${expiresAt}`;
  return {
    id,
    message,
    network: opts.network,
    ownerWalletAddress: opts.ownerWalletAddress,
    agentId: opts.agentId,
    action: opts.action,
    expiresAt,
    createdAt: nowSec,
    used: false,
  };
}

/**
 * A provisioning challenge is bound to ONE (owner, agent, action) tuple. The
 * message carries these fields; this helper enforces the binding before the
 * signature check so a challenge minted for owner A cannot be replayed with
 * owner B's wallet/address (even if B signs it).
 */
export function walletChallengeMatches(
  challenge: { ownerWalletAddress?: string; agentId?: string; action?: string },
  ownerWalletAddress: string,
  agentId: string,
  action = 'provision',
): boolean {
  return challenge.ownerWalletAddress === ownerWalletAddress &&
    challenge.agentId === agentId &&
    challenge.action === action;
}
