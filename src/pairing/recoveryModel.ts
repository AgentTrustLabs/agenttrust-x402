/**
 * Recovery security model — protocol findings, model comparison, selected
 * model, and the auditable compromise-incident procedure.
 *
 * A1 — VERIFIED PROTOCOL FINDINGS (pinned `@concordium/web-sdk` 12.0.2,
 * executed, not assumed):
 *
 * 1. An account has ONE account-wide credential threshold. The protobuf
 *    definition says it is the "Lower bound on how many credentials must
 *    sign any given transaction from this account"
 *    (`node_modules/@concordium/web-sdk/src/grpc-api/v2/concordium/types.ts`,
 *    `AccountInfo.threshold`, ~line 1154). The official documentation
 *    says the same: "Each account has an `AccountThreshold` (number of
 *    credentials needed to sign the transaction initiated by that
 *    account)" (https://docs.concordium.com/en/mainnet/technical-reference/concordium-client/multi-sig.html).
 *    The threshold applies to EVERY transaction type — there is no
 *    per-transaction-type or per-credential authorization scope.
 *
 * 2. Each credential has its own key threshold (`SignatureThreshold`:
 *    "number of signatures needed for a specific credential so that this
 *    credential is considered to have signed the transaction") — a count
 *    of keys, not a privilege. The Concordium DID specification states
 *    the same nested scheme: "T out of M credentials to sign; each
 *    credential uses its own threshold scheme requiring R_i out of N_i
 *    keys to sign" (https://proposals.concordium.com/ID/concordium-did.html).
 *
 * 3. The SDK's own verifier is type-blind. `verifyAccountSignature`
 *    (`node_modules/@concordium/web-sdk/src/signHelpers.ts:262-307`)
 *    takes only `(digest, signature, accountInfo)`: it counts distinct
 *    credential indexes against `accountThreshold` and checks each
 *    credential's key threshold. It takes NO transaction-type input, so
 *    any credential set meeting the threshold authorizes ANY digest —
 *    transfer, credential update, or credential-key rotation alike.
 *    Executed against the pinned SDK: a signature by the AGENT key
 *    alone verifies for a Transfer, for an UpdateCredentials that
 *    removes the recovery credential, AND for an UpdateCredentialKeys
 *    that rotates the recovery credential's keys (all VALID at
 *    threshold 1); the same single-credential signature is INVALID at
 *    threshold 2 for every transaction type. The node adds a rule the
 *    SDK verifier does not check: for UpdateCredentialKeys the
 *    credential being rotated must sign — a signature by any other
 *    credential is rejected with CredentialHolderDidNotSign (live tx
 *    c54c5c69…, 24 Nov 2026). SDK VALID therefore does not imply
 *    chain acceptance for a key rotation. A grep of the SDK's
 *    credential types finds no authorization-scope, privilege, or role
 *    concept anywhere.
 *
 * 4. The payloads carry no privilege field.
 *    `UpdateCredentialsPayload` is exactly `{ newCredentials,
 *    removeCredentialIds, threshold }` and `UpdateCredentialKeysPayload`
 *    is exactly `{ credId, keys }`
 *    (`node_modules/@concordium/web-sdk/src/types.ts:1479-1490,
 *    1576-1583`). There is nothing to set that would make one
 *    credential transfer-only or recovery-immune.
 *
 * 5. Credential index 0 can never be removed (node-enforced; the
 *    builder refuses it as `credential_zero_immutable`), but it CAN be
 *    rotated — only by itself (the old key must sign; the node rejects
 *    any other signer with CredentialHolderDidNotSign). Any OTHER
 *    credential (including the recovery credential at index 1) can be
 *    removed by any credential set meeting the threshold, and its keys
 *    can be rotated only by that credential itself.
 *
 * CONCLUSION (the theorem this module encodes): autonomy and
 * owner-exclusive credential control are mutually exclusive under one
 * uniform account threshold. With threshold 1, every credential can
 * authorize a Transfer or an UpdateCredentials transaction alone —
 * but no credential can rotate another credential’s keys (the
 * credential being rotated must sign). The agent can remove the
 * recovery credential. With
 * threshold 2 or higher, no single credential (including the agent's)
 * can transact alone — autonomous payments die. No account
 * configuration can simultaneously guarantee unilateral owner recovery
 * AND autonomous agent payments. The selected model is therefore a
 * best-effort race, and it is labelled as such everywhere it appears.
 *
 * SELECTED MODEL: `threshold_1_two_credential` (the current
 * model, unchanged): agent credential index 0, owner recovery
 * credential index 1, account threshold 1. Autonomous payments work;
 * the owner CANNOT rotate a compromised agent credential (UpdateCredentialKeys
 * must be signed by the credential being rotated — a recovery-key
 * signature is rejected with CredentialHolderDidNotSign). The owner can
 * only contain the account — drain the balance (Transfer) and add a
 * credential + raise the threshold (UpdateCredentials) — then abandon
 * the account and re-provision a new one. The owner must win a race
 * against the compromised key, which can remove the recovery credential
 * or drain the balance (but cannot rotate the recovery credential’s
 * keys). The off-chain pause stops AgentTrust-mediated
 * signing immediately; it does NOT lock the key out on chain. The
 * on-chain blast radius of a compromised agent key is the FULL account
 * balance — the only protocol-level bound is keeping the balance small
 * (funding tranches), because any AgentTrust-side spending cap is
 * bypassable with the raw key used directly on chain.
 *
 * INCIDENT PROCEDURE: an auditable, step-ordered incident record
 * (see `RecoveryIncidentStore`) with an explicit kind
 * (`RecoveryIncidentKind`). The kind separates two lifecycles that
 * must never be confused:
 *
 * - `planned_rotation`: the old key is still available. Steps, in
 *   order: paused → rotation_begun → rotation_built →
 *   rotation_submitted → rotation_finalized → rotation_verified →
 *   rotation_confirmed → resumed (or abandoned at any open step).
 *   The incident stays `open` through `rotation_confirmed` — that
 *   step is what makes resumption ALLOWED
 *   (`deriveIncidentState(...).canResume`) — and is `resolved` only
 *   when `resumed` is recorded after the wallet is actually resumed
 *   (or `abandoned`). Payments resume only after the rotation is
 *   confirmed with chain evidence AND all readiness checks pass (the
 *   manager's `resume()` refuses while an incident is open and not yet
 *   confirmed, and readiness is re-evaluated at read time).
 *
 * - `containment`: the key is lost or compromised and the old key
 *   cannot sign. This is NOT a rotation. Steps, in order: paused →
 *   drain_begun → drain_submitted → drain_finalized → drain_verified
 *   → containment_begun → containment_submitted →
 *   containment_finalized → containment_verified → abandoned. Each
 *   stage requires evidence of the previous stage's outcome (the
 *   finalized hash must match the submitted hash; verification
 *   requires the observed on-chain postcondition). A failed,
 *   rejected, timed-out, or unknown-outcome transfer or credential
 *   update is recorded as `drain_failed` / `containment_failed`,
 *   which returns the machine to the stage's start for a retry; it
 *   never produces a success state. When the recovery credential is
 *   verifiably no longer on the account, `unrecoverable` records that
 *   determination (from a failed stage) and `abandoned` may follow.
 *   `abandoned` is the terminal step — reachable only from
 *   `containment_verified` or `unrecoverable`, and only after the
 *   wallet is revoked. The old wallet never resumes (`canResume` is
 *   always false for containment); a new wallet comes only from
 *   re-provision after abandonment.
 *
 * On-chain revocation is claimed only with chain evidence — never
 * from the off-chain pause.
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Pinned SDK version every protocol claim in this module was verified against. */
export const PROTOCOL_SDK_VERSION = '12.0.2';

/** The recovery guarantee a wallet can honestly claim. There is no 'guaranteed' value. */
export type RecoveryGuarantee = 'race_based_best_effort' | 'none';

/**
 * The recovery guarantee for a wallet, from its verified recovery state
 * and its account threshold. `'race_based_best_effort'` ONLY when the
 * recovery credential is verified on chain AND the account threshold is
 * 1 (the owner can contain a compromised agent credential — drain the
 * balance and add a credential + raise the threshold — but only by
 * winning a race — see the module header). Any other state — unverified recovery,
 * no recovery, threshold 2+, or an unknown threshold — is `'none'`
 * (fail-closed on the label: an unknown threshold never yields a
 * best-effort claim).
 */
export function recoveryGuaranteeFor(args: {
  recoveryCredential: 'verified' | 'installed_unverified' | 'not_installed' | 'unknown';
  accountThreshold: number | null;
}): RecoveryGuarantee {
  return args.recoveryCredential === 'verified' && args.accountThreshold === 1
    ? 'race_based_best_effort'
    : 'none';
}

/** The protocol limitation, stated as a product/security decision. */
export const RECOVERY_LIMITATION_STATEMENT =
  'Concordium accounts have a single account-wide credential threshold that applies to every ' +
  'transaction type, with no per-credential privilege and no per-transaction-type authorization ' +
  'scope (web-sdk 12.0.2, verifyAccountSignature; docs.concordium.com multi-sig). With threshold 1, ' +
  'ANY credential can authorize a Transfer or an UpdateCredentials transaction — including removing ' +
  'the owner recovery credential — but no credential can rotate another credential\u2019s keys: ' +
  'UpdateCredentialKeys must be signed by the credential being rotated (a recovery-key signature ' +
  'is rejected with CredentialHolderDidNotSign). With threshold 2 or higher, the agent credential ' +
  'alone cannot authorize a payment, so autonomous x402 payments are impossible. No account ' +
  'configuration can simultaneously guarantee unilateral owner recovery and autonomous agent ' +
  'payments. The selected model (threshold 1, agent credential 0 + owner recovery credential 1) ' +
  'keeps autonomous payments and gives the owner a best-effort containment path that must win a ' +
  'race against a compromised agent key. ' +
  'Owner recovery is therefore a race, not a guarantee, and is labelled as such everywhere it is displayed.';

// ── A2: feasible recovery models ─────────────────────────────────────────────

export type RecoveryModelId =
  | 'threshold_1_two_credential'
  | 'threshold_2_two_credential'
  | 'threshold_2_three_credential'
  | 'single_credential_disposable_account'
  | 'contract_treasury';

export interface RecoveryModelAssessment {
  id: RecoveryModelId;
  name: string;
  credentials: string;
  accountThreshold: number;
  whoCanAuthorizeTransfer: string;
  whoCanUpdateCredentials: string;
  /** Can the agent credential alone remove or rotate the owner recovery authority? */
  agentCanRemoveRecovery: boolean | 'not_applicable';
  /** Can the owner recover the account without the agent key's cooperation? */
  ownerCanRecoverIndependently: boolean;
  autonomousPayments: boolean;
  ifAgentKeyCompromised: string;
  ifOwnerRecoveryKeyUnavailable: string;
  verdict: 'selected' | 'rejected_autonomy' | 'rejected_no_recovery' | 'future_architecture';
  why: string;
}

/**
 * Every candidate model evaluated against the verified protocol rules.
 * A model is only listed as feasible where the protocol supports it;
 * `contract_treasury` is protocol-feasible in principle (smart contracts
 * hold CCD and enforce entrypoint-level access control — see
 * `UpdateContractPayload.amount` and `InstanceInfoCommon.amount` in the
 * SDK) but is NOT implemented: it is a new architecture (contract
 * development + audit + a different payment flow) and is recorded here
 * as the only protocol-supported path to a real guarantee, for a future
 * product decision — not as a completed feature.
 */
export const RECOVERY_MODELS: Record<RecoveryModelId, RecoveryModelAssessment> = {
  threshold_1_two_credential: {
    id: 'threshold_1_two_credential',
    name: 'Threshold 1, agent credential 0 + owner recovery credential 1 (current model)',
    credentials: '0 = agent key (AgentTrust signing service), 1 = owner recovery key (out of band)',
    accountThreshold: 1,
    whoCanAuthorizeTransfer: 'Either credential alone',
    whoCanUpdateCredentials: 'Either credential alone',
    agentCanRemoveRecovery: true,
    ownerCanRecoverIndependently: true,
    autonomousPayments: true,
    ifAgentKeyCompromised:
      'Race: the owner must drain the balance (Transfer, signed by the recovery credential) and ' +
      'finalize one UpdateCredentials adding credential 2 and raising the threshold to 2 (signed ' +
      'by the recovery credential) before the attacker removes the recovery credential or drains ' +
      'the balance. The owner cannot rotate credential 0\u2019s keys \u2014 UpdateCredentialKeys must be ' +
      'signed by the credential being rotated. The off-chain pause stops AgentTrust-mediated ' +
      'signing immediately but does not lock the key out on chain. Blast radius is the full ' +
      'account balance.',
    ifOwnerRecoveryKeyUnavailable:
      'No on-chain recovery is possible; the agent keeps paying (the owner cannot drain or contain ' +
      'the account on chain without the recovery credential). The account must be abandoned via ' +
      'revoke + re-provision.',
    verdict: 'selected',
    why: 'The only model that satisfies all product requirements (autonomous payments + an owner ' +
      'recovery path). Its recovery guarantee is best-effort (a race), not unconditional — see ' +
      'RECOVERY_LIMITATION_STATEMENT.',
  },
  threshold_2_two_credential: {
    id: 'threshold_2_two_credential',
    name: 'Threshold 2, agent credential 0 + owner recovery credential 1',
    credentials: '0 = agent key, 1 = owner recovery key',
    accountThreshold: 2,
    whoCanAuthorizeTransfer: 'Both credentials together',
    whoCanUpdateCredentials: 'Both credentials together',
    agentCanRemoveRecovery: false,
    ownerCanRecoverIndependently: false,
    autonomousPayments: false,
    ifAgentKeyCompromised:
      'Account frozen: the attacker alone cannot transact either. But the owner cannot recover ' +
      'without the compromised/lost key\u2019s signature, so the funds are locked until that key ' +
      'is recovered.',
    ifOwnerRecoveryKeyUnavailable:
      'Funds locked; no unilateral action is possible by anyone.',
    verdict: 'rejected_autonomy',
    why: 'Every payment would need an owner co-signature — autonomous x402 payments are impossible.',
  },
  threshold_2_three_credential: {
    id: 'threshold_2_three_credential',
    name: 'Threshold 2, agent credential 0 + owner recovery 1 + owner backup 2',
    credentials: '0 = agent key, 1 = owner recovery key, 2 = owner backup key',
    accountThreshold: 2,
    whoCanAuthorizeTransfer: 'Any two credentials',
    whoCanUpdateCredentials: 'Any two credentials',
    agentCanRemoveRecovery: false,
    ownerCanRecoverIndependently: true,
    autonomousPayments: false,
    ifAgentKeyCompromised:
      'Attacker (credential 0 alone) cannot transact. The owner recovers with credentials 1 + 2.',
    ifOwnerRecoveryKeyUnavailable:
      'Owner holds only credential 2 = 1 of 2 — cannot recover alone; needs the agent key.',
    verdict: 'rejected_autonomy',
    why: 'Owner recovery is independent, but the agent alone (1 of 2) cannot authorize a payment — ' +
      'autonomous x402 payments are impossible.',
  },
  single_credential_disposable_account: {
    id: 'single_credential_disposable_account',
    name: 'Single-credential agent account, owner-controlled funding (disposable account)',
    credentials: '0 = agent key only; no on-chain recovery credential',
    accountThreshold: 1,
    whoCanAuthorizeTransfer: 'The agent credential alone',
    whoCanUpdateCredentials: 'The agent credential alone',
    agentCanRemoveRecovery: 'not_applicable',
    ownerCanRecoverIndependently: false,
    autonomousPayments: true,
    ifAgentKeyCompromised:
      'Attacker can drain the funded balance; exposure is bounded ONLY by the funding tranche ' +
      '(keep balances small). The off-chain pause stops AgentTrust-mediated signing. The owner ' +
      'abandons the account and provisions a new one — there is no credential recovery.',
    ifOwnerRecoveryKeyUnavailable:
      'Not applicable — there is no recovery key to lose; the owner re-provisions.',
    verdict: 'rejected_no_recovery',
    why: 'Autonomous payments work and the blast radius is bounded by funding, but there is no ' +
      'on-chain recovery at all — the account is disposable. Kept as the funding-discipline ' +
      'insight folded into the selected model (keep agent balances small), not as the model.',
  },
  contract_treasury: {
    id: 'contract_treasury',
    name: 'Contract-held treasury (funds in a smart contract; agent triggers releases; owner pause)',
    credentials: 'Funds in a smart contract instance; agent account triggers releases; owner-only pause/rotate entrypoints',
    accountThreshold: 0,
    whoCanAuthorizeTransfer: 'The contract logic decides (agent-triggered release within caps; owner-only pause)',
    whoCanUpdateCredentials: 'The contract owner controls the contract; the agent account itself needs no recovery credential',
    agentCanRemoveRecovery: false,
    ownerCanRecoverIndependently: true,
    autonomousPayments: true,
    ifAgentKeyCompromised:
      'Attacker can trigger releases only within the contract\u2019s caps; the owner pauses the ' +
      'contract; funds stay in the contract.',
    ifOwnerRecoveryKeyUnavailable:
      'Owner cannot unpause; funds are locked in the contract until the owner key is recovered ' +
      '(or a timelock/backup path executes).',
    verdict: 'future_architecture',
    why: 'Protocol-feasible in principle — Concordium smart contracts hold CCD and enforce ' +
      'entrypoint-level access control — but NOT implemented: it needs a new contract (development ' +
      '+ audit), a different payment flow (the x402 sender would be the contract, not the agent ' +
      'account), and a new deployment. Recorded as the only protocol-supported path to a real ' +
      'guarantee, for a future product decision.',
  },
};

/** The selected recovery model. */
export const SELECTED_RECOVERY_MODEL: RecoveryModelId = 'threshold_1_two_credential';

// ── compromise incident procedure ────────────────────────────────────────────

/**
 * The incident kind — the two lifecycles the procedure separates.
 * `planned_rotation` applies only when the old credential/key is
 * still available; `containment` applies when the key is lost or
 * compromised and the old key cannot sign. A containment incident is
 * never a rotation.
 */
export type RecoveryIncidentKind = 'planned_rotation' | 'containment';

/** Steps of the planned-rotation procedure, in enforced order. */
export type PlannedRotationStepName =
  | 'rotation_begun'
  | 'rotation_built'
  | 'rotation_submitted'
  | 'rotation_finalized'
  | 'rotation_verified'
  | 'rotation_confirmed'
  | 'resumed';

/**
 * Steps of the containment procedure, in enforced order. `drain_*`
 * stages the recovery-signed balance drain; `containment_*` stages
 * the recovery-signed credential update (add a credential, raise the
 * threshold); `*_failed` records a failed, rejected, timed-out, or
 * unknown-outcome transaction and returns the machine to the stage's
 * start for a retry; `unrecoverable` records the verified
 * determination that the recovery credential is no longer on the
 * account; `abandoned` is the terminal step.
 */
export type ContainmentStepName =
  | 'drain_begun'
  | 'drain_submitted'
  | 'drain_finalized'
  | 'drain_verified'
  | 'drain_failed'
  | 'containment_begun'
  | 'containment_submitted'
  | 'containment_finalized'
  | 'containment_verified'
  | 'containment_failed'
  | 'unrecoverable';

/**
 * Steps of either incident procedure, in enforced order. `paused`
 * starts every incident; `abandoned` ends a containment incident.
 */
export type RecoveryIncidentStepName =
  | 'paused'
  | 'abandoned'
  | PlannedRotationStepName
  | ContainmentStepName;

export type RecoveryIncidentStatus = 'open' | 'resolved' | 'abandoned';

export interface RecoveryIncidentStep {
  step: RecoveryIncidentStepName;
  /** Epoch seconds. */
  atSec: number;
  /** Owner address that authorized / performed the step. */
  actor: string;
  detail?: string;
  /** Step evidence (tx hash, digest, verification result — never a private key). */
  evidence?: Record<string, string>;
}

export interface RecoveryIncident {
  id: string;
  /** Which lifecycle this incident follows — never inferred from steps. */
  kind: RecoveryIncidentKind;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  reason: string;
  authorizedBy: string;
  createdAtSec: number;
  status: RecoveryIncidentStatus;
  steps: RecoveryIncidentStep[];
}

/** Allowed next steps from each step of a planned-rotation incident. `rotation_confirmed` is what makes resumption allowed; `resumed` resolves the incident. */
export const NEXT_INCIDENT_STEPS: Record<RecoveryIncidentStepName, RecoveryIncidentStepName[]> = {
  paused: ['rotation_begun', 'abandoned'],
  rotation_begun: ['rotation_built', 'abandoned'],
  rotation_built: ['rotation_submitted', 'abandoned'],
  rotation_submitted: ['rotation_finalized', 'abandoned'],
  rotation_finalized: ['rotation_verified', 'abandoned'],
  rotation_verified: ['rotation_confirmed', 'abandoned'],
  rotation_confirmed: ['resumed'],
  resumed: [],
  abandoned: [],
  // Containment steps are never valid in a planned-rotation incident.
  drain_begun: [],
  drain_submitted: [],
  drain_finalized: [],
  drain_verified: [],
  drain_failed: [],
  containment_begun: [],
  containment_submitted: [],
  containment_finalized: [],
  containment_verified: [],
  containment_failed: [],
  unrecoverable: [],
};

/**
 * Allowed next steps from each step of a containment incident.
 * `abandoned` is the terminal step, reachable only from
 * `containment_verified` (contained) or `unrecoverable` (verified
 * unrecoverable). A failed stage returns to the stage's start for a
 * retry — a failed transaction never produces a success state.
 */
export const NEXT_CONTAINMENT_STEPS: Record<RecoveryIncidentStepName, RecoveryIncidentStepName[]> = {
  paused: ['drain_begun'],
  drain_begun: ['drain_submitted'],
  drain_submitted: ['drain_finalized', 'drain_failed'],
  drain_finalized: ['drain_verified', 'drain_failed'],
  drain_verified: ['containment_begun'],
  drain_failed: ['drain_begun', 'unrecoverable'],
  containment_begun: ['containment_submitted'],
  containment_submitted: ['containment_finalized', 'containment_failed'],
  containment_finalized: ['containment_verified', 'containment_failed'],
  containment_verified: ['abandoned'],
  containment_failed: ['containment_begun', 'unrecoverable'],
  unrecoverable: ['abandoned'],
  abandoned: [],
  // Rotation steps are never valid in a containment incident.
  rotation_begun: [],
  rotation_built: [],
  rotation_submitted: [],
  rotation_finalized: [],
  rotation_verified: [],
  rotation_confirmed: [],
  resumed: [],
};

/** Allowed next steps for an incident of the given kind from the given step. */
export function nextIncidentSteps(
  kind: RecoveryIncidentKind,
  currentStep: RecoveryIncidentStepName,
): RecoveryIncidentStepName[] {
  const table = kind === 'containment' ? NEXT_CONTAINMENT_STEPS : NEXT_INCIDENT_STEPS;
  return table[currentStep] ?? [];
}

export function deriveIncidentState(incident: RecoveryIncident): {
  currentStep: RecoveryIncidentStepName;
  status: RecoveryIncidentStatus;
  nextSteps: RecoveryIncidentStepName[];
  /**
   * Planned rotation: payments may resume only once the rotation is
   * confirmed with chain evidence (`rotation_confirmed`, incident
   * still `open`) or the incident is closed (`resolved` /
   * `abandoned`). An incident open before confirmation blocks
   * resumption. Containment: never — the old account is abandoned,
   * never resumed; a new wallet comes only from re-provision after
   * abandonment.
   */
  canResume: boolean;
} {
  const currentStep = incident.steps[incident.steps.length - 1]?.step ?? 'paused';
  const kind = incident.kind ?? 'planned_rotation';
  return {
    currentStep,
    status: incident.status,
    nextSteps: nextIncidentSteps(kind, currentStep),
    canResume: kind === 'containment' ? false : incident.status !== 'open' || currentStep === 'rotation_confirmed',
  };
}

/** True when an incident exists and resumption is not yet allowed. */
export function incidentBlocksResume(incident: RecoveryIncident | null): boolean {
  return incident !== null && !deriveIncidentState(incident).canResume;
}

/**
 * Durable, append-only compromise-incident store.
 *
 * File mode: one JSON line per event (`incident_created`, then one
 * `step_recorded` per step) in `<stateDir>/recovery-incidents.jsonl`
 * (0o700 dir, 0o600 file). History is never rewritten — a later read
 * folds the lines back into incidents. Memory mode is tests-only (the
 * audit trail is lost on restart) and is used when the wallet DB path
 * is `:memory:`.
 */
export class RecoveryIncidentStore {
  private readonly filePath: string | null;
  private readonly memory: RecoveryIncident[] = [];

  constructor(opts: { filePath: string } | { memory: true }) {
    if ('memory' in opts) {
      this.filePath = null;
    } else {
      this.filePath = opts.filePath;
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    }
  }

  /** Default store for a wallet DB path (`:memory:` → memory mode). */
  static forWalletDbPath(walletDbPath: string): RecoveryIncidentStore {
    if (walletDbPath === ':memory:' || walletDbPath === '') return new RecoveryIncidentStore({ memory: true });
    return new RecoveryIncidentStore({ filePath: join(dirname(walletDbPath), 'recovery-incidents.jsonl') });
  }

  private readAll(): RecoveryIncident[] {
    if (this.filePath === null) return this.memory;
    if (!existsSync(this.filePath)) return [];
    const incidents = new Map<string, RecoveryIncident>();
    for (const line of readFileSync(this.filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let event: { kind?: string; incident?: RecoveryIncident; incidentId?: string; step?: RecoveryIncidentStep };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue;
      }
      if (event.kind === 'incident_created' && event.incident) {
        // Incidents recorded before the kind field existed used the
        // rotation vocabulary only; read them back as planned rotation.
        if (event.incident.kind !== 'planned_rotation' && event.incident.kind !== 'containment') {
          event.incident.kind = 'planned_rotation';
        }
        incidents.set(event.incident.id, event.incident);
      } else if (event.kind === 'step_recorded' && event.incidentId && event.step) {
        const incident = incidents.get(event.incidentId);
        if (!incident) continue;
        incident.steps.push(event.step);
        if (event.step.step === 'resumed') incident.status = 'resolved';
        if (event.step.step === 'abandoned') incident.status = 'abandoned';
      }
    }
    return [...incidents.values()];
  }

  private appendEvent(event: object): void {
    if (this.filePath === null) return;
    const existed = existsSync(this.filePath);
    appendFileSync(this.filePath, JSON.stringify(event) + '\n', { mode: 0o600 });
    // `mode` on append is masked by the umask; force 0o600 on first creation.
    if (!existed) chmodSync(this.filePath, 0o600);
  }

  create(args: {
    kind: RecoveryIncidentKind;
    walletId: string;
    agentId: string;
    ownerWalletAddress: string;
    reason: string;
    authorizedBy: string;
    atSec: number;
  }): RecoveryIncident {
    const incident: RecoveryIncident = {
      id: randomBytes(16).toString('hex'),
      kind: args.kind,
      walletId: args.walletId,
      agentId: args.agentId,
      ownerWalletAddress: args.ownerWalletAddress,
      reason: args.reason,
      authorizedBy: args.authorizedBy,
      createdAtSec: args.atSec,
      status: 'open',
      steps: [{ step: 'paused', atSec: args.atSec, actor: args.authorizedBy, detail: args.reason }],
    };
    if (this.filePath === null) {
      this.memory.push(incident);
    } else {
      this.appendEvent({ kind: 'incident_created', incident });
    }
    return structuredClone(incident);
  }

  recordStep(
    incidentId: string,
    step: RecoveryIncidentStep,
  ): { ok: true; incident: RecoveryIncident } | { ok: false; reason: string } {
    const incident = this.get(incidentId);
    if (!incident) return { ok: false, reason: 'incident_not_found' };
    if (incident.status !== 'open') return { ok: false, reason: 'incident_closed' };
    const current = incident.steps[incident.steps.length - 1]?.step ?? 'paused';
    if (!nextIncidentSteps(incident.kind ?? 'planned_rotation', current).includes(step.step)) {
      return { ok: false, reason: 'incident_step_out_of_order' };
    }
    if (this.filePath === null) {
      incident.steps.push(step);
      if (step.step === 'resumed') incident.status = 'resolved';
      if (step.step === 'abandoned') incident.status = 'abandoned';
      return { ok: true, incident: structuredClone(incident) };
    }
    this.appendEvent({ kind: 'step_recorded', incidentId, step });
    const updated = this.get(incidentId);
    if (!updated) return { ok: false, reason: 'incident_not_found' };
    return { ok: true, incident: updated };
  }

  get(incidentId: string): RecoveryIncident | null {
    return this.readAll().find((i) => i.id === incidentId) ?? null;
  }

  getOpenForWallet(walletId: string): RecoveryIncident | null {
    return this.readAll().find((i) => i.walletId === walletId && i.status === 'open') ?? null;
  }

  listForWallet(walletId: string): RecoveryIncident[] {
    return this.readAll().filter((i) => i.walletId === walletId);
  }
}
