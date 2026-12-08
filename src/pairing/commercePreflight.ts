/**
 * Read-only commerce preflight.
 *
 * Computes whether ONE autonomous paid task could proceed today, from live
 * evidence only: the sender wallet record, its chain balance, the spending
 * permission (limits + allowlist), and the facilitator's announced support.
 * It never signs, never broadcasts, never reserves capacity, and never
 * touches the vault. The output is a transaction PLAN for operator review,
 * with explicit blockers when any gate is unmet.
 */

export interface PreflightPermission {
  exists: boolean;
  enabled: boolean;
  paused: boolean;
  revoked: boolean;
  expired: boolean;
  policy: string | null;
  perTxMicroCcd: string | null;
  dailyMicroCcd: string | null;
  periodMicroCcd: string | null;
  periodSeconds: number | null;
  recipientAllowlist: string[] | null;
}

export interface PreflightInput {
  /** True when the sponsor (fee payer) covers the network fee, as x402's
      `extra.feePayer` does by default: the sender is debited the amount
      only, and the fee is shown separately as sponsor cost. */
  agentId: string;
  network: string;
  /** On-chain lot: requirement amount must be microCCD. */
  amountMicroCcd: string;
  recipient: string;
  senderAccount: string | null;
  /** Sender balance in microCCD (chain read), null when unavailable. */
  senderBalanceMicroCcd: string | null;
  /** Estimated network fee in microCCD for the settlement transaction. */
  estimatedFeeMicroCcd: string;
  sponsorPaysFee?: boolean;
  permission: PreflightPermission;
  /** True when the facilitator supports the exact scheme for this network. */
  facilitatorSupports: boolean | null;
  /** True only when an ACTIVE payment.authorize policy exists for the agent. */
  policyBoundaryConfigured: boolean;
}

export interface CommercePreflightPlan {
  /** Amount the SENDER is debited (fee excluded when the sponsor pays). */
  senderDebitMicroCcd: string;
  /** Network fee borne by the sponsor when sponsorPaysFee, else by the sender. */
  sponsorFeeMicroCcd: string | null;
  verdict: 'READY' | 'BLOCKED';
  network: string;
  agentId: string;
  sender: string | null;
  recipient: string;
  amountMicroCcd: string;
  estimatedFeeMicroCcd: string;
  totalDebitMicroCcd: string;
  balanceAfterMicroCcd: string | null;
  blockers: string[];
  notes: string[];
}

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** Pure plan computation. Every unmet gate is a named blocker; nothing is assumed. */
export function buildCommercePreflight(input: PreflightInput): CommercePreflightPlan {
  const blockers: string[] = [];
  const notes: string[] = [];
  if (input.network !== TESTNET) blockers.push(`wrong_network: ${input.network} (commerce is Testnet-only)`);
  if (!input.senderAccount) blockers.push('sender_missing: the agent wallet has no on-chain account bound');
  if (!/^\d+$/.test(input.amountMicroCcd) || BigInt(input.amountMicroCcd) <= 0n) blockers.push('invalid_amount');
  if (!/^\d+$/.test(input.estimatedFeeMicroCcd)) blockers.push('invalid_fee_estimate');
  const p = input.permission;
  if (!p.exists) blockers.push('no_spending_permission: no permission record for this agent');
  else {
    if (p.revoked) blockers.push('permission_revoked');
    if (!p.enabled) blockers.push('permission_disabled');
    if (p.paused) blockers.push('permission_paused');
    if (p.expired) blockers.push('permission_expired');
    if (p.recipientAllowlist !== null && p.recipientAllowlist.length > 0 && !p.recipientAllowlist.includes(input.recipient)) {
      blockers.push('recipient_not_allowed: recipient is outside the allowlist');
    }
    if (p.perTxMicroCcd !== null && /^\d+$/.test(input.amountMicroCcd) && BigInt(input.amountMicroCcd) > BigInt(p.perTxMicroCcd)) {
      blockers.push(`per_tx_limit_exceeded: amount ${input.amountMicroCcd} > cap ${p.perTxMicroCcd}`);
    }
    if (p.policy === 'manual') notes.push('manual approval policy: an approval token bound to this exact request is required before signing');
  }
  if (input.senderBalanceMicroCcd === null) {
    blockers.push('balance_unavailable: chain balance could not be read');
  }
  if (!input.policyBoundaryConfigured) blockers.push('policy_boundary_unconfigured: no active payment.authorize policy for this agent (evaluation denies fail-closed until one is defined)');
  if (input.facilitatorSupports === false) blockers.push('facilitator_does_not_support_exact_ccd_on_testnet');
  else if (input.facilitatorSupports === null) notes.push('facilitator support not probed in this run');

  const sponsorPaysFee = input.sponsorPaysFee === true;
  let senderDebit: string | null = null;
  let totalDebit: string | null = null;
  let balanceAfter: string | null = null;
  if (/^\d+$/.test(input.amountMicroCcd) && /^\d+$/.test(input.estimatedFeeMicroCcd)) {
    const amount = BigInt(input.amountMicroCcd);
    const fee = BigInt(input.estimatedFeeMicroCcd);
    senderDebit = (sponsorPaysFee ? amount : amount + fee).toString();
    totalDebit = senderDebit;
    if (input.senderBalanceMicroCcd !== null && /^\d+$/.test(input.senderBalanceMicroCcd)) {
      const after = BigInt(input.senderBalanceMicroCcd) - BigInt(senderDebit);
      balanceAfter = after >= 0n ? after.toString() : after.toString();
      if (after < 0n) blockers.push(`insufficient_balance: sender debit ${senderDebit} microCCD exceeds balance ${input.senderBalanceMicroCcd} (fee: ${sponsorPaysFee ? 'sponsor-paid' : 'sender-paid'} ${fee} microCCD)`);
    }
    if (sponsorPaysFee && fee > amount * 1000n) {
      notes.push(`fee_economics: the sponsor fee (${fee} microCCD) is >1000x the payment amount (${amount} microCCD); the sender is unaffected, but the sponsor spends ${fee} microCCD per such payment`);
    }
  } else {
    senderDebit = '0';
    totalDebit = '0';
  }
  return {
    verdict: blockers.length === 0 ? 'READY' : 'BLOCKED',
    network: input.network,
    agentId: input.agentId,
    sender: input.senderAccount,
    recipient: input.recipient,
    amountMicroCcd: input.amountMicroCcd,
    estimatedFeeMicroCcd: input.estimatedFeeMicroCcd,
    senderDebitMicroCcd: senderDebit ?? '0',
    sponsorFeeMicroCcd: sponsorPaysFee ? input.estimatedFeeMicroCcd : null,
    totalDebitMicroCcd: totalDebit,
    balanceAfterMicroCcd: balanceAfter,
    blockers,
    notes,
  };
}
