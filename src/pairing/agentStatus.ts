/**
 * Unified agent status model.
 *
 * One vocabulary for every agent-list consumer. The five evidence channels
 * are kept separate and only then combined into a display state:
 *
 *   registryStatus     active | revoked | unknown  (CIS-8004 record status)
 *   verificationStatus verified | rejected | inconclusive | unknown
 *   walletStatus       provisioned | not_provisioned | unknown
 *   fundingStatus      funded | unfunded | unknown
 *   runtimeStatus      unknown | not_registered  (when no runtime registry is wired)
 *
 * Nothing here is a liveness signal. A registered agent is not online; a
 * funded wallet is not a live runtime; a verified card is not executing
 * tasks. `runtimeStatus` stays `not_registered` until a runtime actually
 * registers (runtime heartbeat) and task execution is reported separately; `overallStatus` never says
 * ONLINE from registry/wallet evidence alone.
 */

export type RegistryStatus = 'active' | 'revoked' | 'unknown';
export type VerificationStatus = 'verified' | 'rejected' | 'inconclusive' | 'unknown';
export type WalletStatus = 'provisioned' | 'not_provisioned' | 'unknown';
export type FundingStatus = 'funded' | 'unfunded' | 'unknown';
export type RuntimeStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED' | 'UNKNOWN' | 'REVOKED' | 'not_registered';
/**
 * Derived display state. Precedence is documented and tested:
 *   MISSING        no wallet record and no registry record for the agent
 *   REVOKED        registry record is revoked
 *   UNVERIFIED     identity verification failed (rejected / inconclusive)
 *   UNKNOWN        a channel could not be read and no stronger state applies
 *   REGISTERED     registry active + verified, but no wallet yet
 *   PROVISIONED    + wallet record exists (funding may still be unknown)
 *   FUNDED         + authoritative funding evidence
 *   ready for runtime: never claimed here (runtimeStatus is not 'registered')
 */
export type OverallStatus =
  | 'MISSING'
  | 'REVOKED'
  | 'UNVERIFIED'
  | 'UNKNOWN'
  | 'REGISTERED'
  | 'PROVISIONED'
  | 'FUNDED';

export interface AgentStatusChannels {
  registryStatus: RegistryStatus;
  verificationStatus: VerificationStatus;
  walletStatus: WalletStatus;
  fundingStatus: FundingStatus;
  runtimeStatus: RuntimeStatus;
}

export interface AgentStatusView extends AgentStatusChannels {
  overallStatus: OverallStatus;
  /** Why the overall state is what it is (short, non-secret, ordered). */
  reasons: string[];
  /** Per-instance runtime evidence (present when a registry is wired). */
  runtimeInstances?: Array<{
    runtimeId: string;
    status: string;
    lastHeartbeatAt: number | null;
    leaseExpiresAt: number | null;
    lastSequence: number | null;
    runtimeVersion: string;
    lastHealth: string | null;
    lastDetail: string | null;
  }>;
  lastHeartbeatAt?: number | null;
}

export interface AgentStatusInputs {
  /** Registry record status, or null when the registry had no record/reason. */
  registry: { status: string | null } | null;
  /** Identity verification result, or null when it could not be attempted. */
  verification: { trusted: boolean; verdict?: 'TRUSTED' | 'REJECTED' | 'INCONCLUSIVE'; reason?: string } | null;
  /** Owner-scoped wallet record, or null when the owner has none for this agent. */
  wallet: { status: string; fundingStatus: string } | null;
  /**
   * Server-derived runtime status from the runtime registry, when the
   * control plane has one wired. Absent = no runtime evidence exists.
   */
  runtime?: RuntimeStatus;
}

/** Map a CIS-8004 record status string to the closed vocabulary. */
export function registryStatusOf(raw: string | null | undefined): RegistryStatus {
  if (typeof raw !== 'string' || raw.trim() === '') return 'unknown';
  const v = raw.trim().toLowerCase();
  if (v === 'active') return 'active';
  if (v === 'revoked') return 'revoked';
  return 'unknown';
}

export function verificationStatusOf(
  v: { trusted: boolean; verdict?: 'TRUSTED' | 'REJECTED' | 'INCONCLUSIVE' } | null,
): VerificationStatus {
  if (!v) return 'unknown';
  if (v.trusted && (v.verdict === undefined || v.verdict === 'TRUSTED')) return 'verified';
  if (v.verdict === 'REJECTED') return 'rejected';
  if (v.verdict === 'INCONCLUSIVE') return 'inconclusive';
  return v.trusted ? 'verified' : 'rejected';
}

/**
 * Derive the five channels + the display state. Pure: every input may be
 * absent, and an absent input is an explicit `unknown`, never a guess.
 */
export function deriveAgentStatus(inputs: AgentStatusInputs): AgentStatusView {
  const registryStatus = registryStatusOf(inputs.registry?.status ?? null);
  const verificationStatus = verificationStatusOf(inputs.verification);
  const walletStatus: WalletStatus = inputs.wallet ? 'provisioned' : 'unknown';
  // Funding is only known from the wallet record's authoritative flag.
  const fundingRaw = inputs.wallet?.fundingStatus;
  const fundingStatus: FundingStatus =
    fundingRaw === 'funded' ? 'funded' : fundingRaw === 'unfunded' ? 'unfunded' : 'unknown';
  // Runtime liveness comes only from the runtime registry's persisted
  // evidence. Without it, no runtime is claimed.
  const runtimeStatus: RuntimeStatus = inputs.runtime ?? 'not_registered';

  const reasons: string[] = [];
  let overallStatus: OverallStatus;
  if (registryStatus === 'revoked') {
    overallStatus = 'REVOKED';
    reasons.push('registry record is revoked');
  } else if (verificationStatus === 'rejected' || verificationStatus === 'inconclusive') {
    overallStatus = 'UNVERIFIED';
    reasons.push(`identity verification ${verificationStatus}`);
  } else if (inputs.wallet === null && inputs.registry === null) {
    overallStatus = 'MISSING';
    reasons.push('no registry record and no wallet record');
  } else if (inputs.wallet !== null && fundingStatus === 'funded') {
    overallStatus = 'FUNDED';
    reasons.push('wallet record exists and funding evidence is present');
  } else if (inputs.wallet !== null) {
    overallStatus = 'PROVISIONED';
    reasons.push(fundingStatus === 'unknown' ? 'wallet record exists; funding evidence unavailable' : 'wallet record exists; not funded');
  } else if (registryStatus === 'active' && verificationStatus === 'verified') {
    overallStatus = 'REGISTERED';
    reasons.push('registry record active and identity verified; no owner wallet yet');
  } else {
    overallStatus = 'UNKNOWN';
    reasons.push(
      registryStatus === 'unknown' ? 'registry status unavailable' : 'no wallet record for the agent',
      verificationStatus === 'unknown' ? 'identity verification unavailable' : '',
    );
  }
  reasons.push(
    inputs.runtime === undefined
      ? 'runtime not registered: no liveness evidence'
      : `runtime evidence: ${inputs.runtime.toLowerCase()}`,
  );
  return {
    registryStatus,
    verificationStatus,
    walletStatus,
    fundingStatus,
    runtimeStatus,
    overallStatus,
    reasons: reasons.filter((r) => r !== ''),
  };
}
