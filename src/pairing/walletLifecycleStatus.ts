/**
 * Wallet lifecycle status: a pure evaluation of the six creation stages
 * for an agent wallet, from the wallet record plus its provisioning
 * summary and an optional live balance.
 *
 * The stages, in order:
 *
 *   KEYPAIR_CREATED     — the record carries a signing public key, so a
 *                         keypair was generated for this wallet.
 *   VAULT_STORED        — the sealed vault holds the signing key for
 *                         this wallet. The caller attests this (the
 *                         vault store's presence check); this module
 *                         performs no vault I/O and never sees key
 *                         material.
 *   ACCOUNT_PROVISIONED — an account address is bound to the record.
 *                         The address is provisioned, not yet proven
 *                         to exist on chain.
 *   ON_CHAIN            — the provisioning state is `confirmed` (or
 *                         `payment_ready`), or the record's deployment
 *                         status is `step1_deployed` / `step2_deployed`.
 *   FUNDED              — a positive balance. A supplied live balance
 *                         (microCCD, from a chain read) decides; when
 *                         none is supplied the record's funding status
 *                         is used and the detail says so.
 *   TRANSACTION_READY   — on chain, funded, the wallet is `active`,
 *                         and the recovery credential is `verified`
 *                         (step 2 installed the recovery credential).
 *
 * A stage is reported only from the inputs named above. Nothing here
 * reads the chain, the vault, or any store.
 */

export type WalletLifecycleStageId =
  | 'KEYPAIR_CREATED'
  | 'VAULT_STORED'
  | 'ACCOUNT_PROVISIONED'
  | 'ON_CHAIN'
  | 'FUNDED'
  | 'TRANSACTION_READY';

export interface WalletLifecycleInput {
  /** Signing public key hex from the wallet record, or null. */
  signingPublicKeyHex: string | null;
  /** Account address bound to the record, or null when not provisioned. */
  accountAddress: string | null;
  /** Wallet record status, e.g. `active`, `provisioned`, `revoked`. */
  status: string;
  /** Record funding status, e.g. `funded`, `unfunded`. */
  fundingStatus: string;
  /** Record deployment status, e.g. `not_deployed`, `step2_deployed`. */
  deploymentStatus: string;
  /** Record recovery credential status, e.g. `verified`, `not_installed`. */
  recoveryCredentialStatus: string;
  /** Derived provisioning state (`confirmed`, `payment_ready`, ...), or null. */
  provisioningState: string | null;
  /** Live chain balance in microCCD, or null when no live read is supplied. */
  balanceMicroCcd: string | null;
  /** Caller attestation that the sealed vault holds this wallet's key. */
  vaultKeyPresent: boolean;
}

export interface WalletLifecycleStage {
  id: WalletLifecycleStageId;
  met: boolean;
  detail: string;
}

export interface WalletLifecycleEvaluation {
  stages: WalletLifecycleStage[];
  /** True only when every stage is met. */
  ready: boolean;
  /** First unmet stage in order, or null when every stage is met. */
  firstUnmet: WalletLifecycleStageId | null;
}

const PUBLIC_KEY_HEX = /^[0-9a-fA-F]{64}$/;

function isNonEmpty(value: string | null): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function evaluateWalletLifecycle(input: WalletLifecycleInput): WalletLifecycleEvaluation {
  const keypairCreated = isNonEmpty(input.signingPublicKeyHex)
    && PUBLIC_KEY_HEX.test(input.signingPublicKeyHex);
  const vaultStored = input.vaultKeyPresent;
  const accountProvisioned = isNonEmpty(input.accountAddress);
  const onChain =
    input.provisioningState === 'confirmed'
    || input.provisioningState === 'payment_ready'
    || input.deploymentStatus === 'step1_deployed'
    || input.deploymentStatus === 'step2_deployed';

  let funded: boolean;
  let fundedDetail: string;
  if (input.balanceMicroCcd !== null) {
    let balance: bigint | null = null;
    try {
      balance = BigInt(input.balanceMicroCcd);
    } catch {
      balance = null;
    }
    funded = balance !== null && balance > 0n;
    fundedDetail = balance === null
      ? 'live balance unreadable — not treated as funded'
      : funded
        ? `live chain balance ${input.balanceMicroCcd} microCCD is positive`
        : `live chain balance ${input.balanceMicroCcd} microCCD is not positive`;
  } else {
    funded = input.fundingStatus === 'funded';
    fundedDetail = funded
      ? 'record funding status is funded (no live balance supplied)'
      : 'record funding status is not funded (no live balance supplied)';
  }

  const transactionReady =
    onChain
    && funded
    && input.status === 'active'
    && input.recoveryCredentialStatus === 'verified';

  const stages: WalletLifecycleStage[] = [
    {
      id: 'KEYPAIR_CREATED',
      met: keypairCreated,
      detail: keypairCreated
        ? 'wallet record carries a signing public key'
        : 'wallet record carries no signing public key',
    },
    {
      id: 'VAULT_STORED',
      met: vaultStored,
      detail: vaultStored
        ? 'sealed vault holds the signing key for this wallet'
        : 'no vault key attested for this wallet',
    },
    {
      id: 'ACCOUNT_PROVISIONED',
      met: accountProvisioned,
      detail: accountProvisioned
        ? `account ${input.accountAddress as string} is bound to the wallet record`
        : 'no account address is bound to the wallet record',
    },
    {
      id: 'ON_CHAIN',
      met: onChain,
      detail: onChain
        ? `provisioning state ${input.provisioningState ?? 'unknown'} / deployment status ${input.deploymentStatus} confirms the account on chain`
        : `provisioning state ${input.provisioningState ?? 'unknown'} / deployment status ${input.deploymentStatus} does not confirm the account on chain`,
    },
    { id: 'FUNDED', met: funded, detail: fundedDetail },
    {
      id: 'TRANSACTION_READY',
      met: transactionReady,
      detail: transactionReady
        ? 'on chain, funded, active, and recovery credential verified'
        : 'not all of on-chain, funded, active, and recovery-verified hold',
    },
  ];

  const firstUnmet = stages.find((s) => !s.met)?.id ?? null;
  return { stages, ready: firstUnmet === null, firstUnmet };
}
