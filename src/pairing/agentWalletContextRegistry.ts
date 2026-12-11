/**
 * Per-session embedded-wallet signing contexts for the pairing server.
 *
 * The pairing server serves many pairings, but one embedded-wallet
 * context is bound to exactly one session and one wallet (session
 * isolation is a context invariant). This registry owns that mapping:
 * one context per pairing id, created on demand from the pairing record
 * and the agent wallet that belongs to it, and cached while the pairing
 * is live.
 *
 * The session id IS the pairing id: the dashboard already knows it
 * (`session.pairingId` in the wallet connection context) and passes it
 * as the parent client's session id, so the approval page, the context,
 * and the pairing all name the same session with no new identifier.
 *
 * Fail-closed at every step: no pairing, an unpaired pairing, no agent
 * wallet for the pairing, or a wallet with no confirmed on-chain
 * account yields no context (`null`) — the agent-wallet routes then
 * answer 503 instead of signing for the wrong wallet. A context is
 * never created for a wallet that does not belong to the pairing.
 */

import {
  createEmbeddedWalletContext,
  managerSignerPort,
  type EmbeddedWalletContext,
  type DecideApprovalResult,
  type ApprovalApprover,
} from './embeddedWalletContext.js';
import type { AgenticWalletManager } from './agenticWallet.js';
import type { PairingStore } from './pairing.js';

export interface AgentWalletContextRegistryOptions {
  /** Agent-wallet manager (signing boundary + wallet records). */
  manager: AgenticWalletManager;
  /** Pairing store (pairing records + state). */
  store: PairingStore;
  /** Origins allowed to ask a context to sign. Exact strings, no wildcard. */
  allowedOrigins: string[];
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
  /** Request/approval-token lifetime (ms). Defaults to 120_000. */
  requestTimeoutMs?: number;
  /** Cap on the SDK-recomputed total energy (NRG). Defaults to 100_000. */
  maxTotalEnergy?: bigint;
  /**
   * Resolve the capacity reservation for a prepared checkout by its
   * signing digest. Forwarded to the contexts the registry builds, so
   * a prepared checkout's signing does not count its own reserved
   * capacity twice.
   */
  resolveReservationId?: (digestHex: string) => string | undefined;
  /** Policy engine forwarded to the contexts (the approve path refuses without it). */
  policy?: unknown;
}

export interface AgentWalletContextRegistry {
  /**
   * Return the context for a pairing id, creating it when the pairing
   * is paired and its agent wallet has a confirmed on-chain account.
   * Returns null when no context can be built (fail closed).
   */
  ensure(sessionId: string): EmbeddedWalletContext | null;
  /**
   * Consume an approval token with an explicit user decision, across
   * all cached contexts. The token names its own context: a context
   * that does not hold the token reports `unknown_approval_token` and
   * the search continues. Returns `unknown_approval_token` only when
   * no cached context holds it.
   */
  decideApproval(args: {
    approvalToken: string;
    decision: 'approve' | 'reject';
    requestHash: string;
    approver: ApprovalApprover;
    origin?: string;
  }): Promise<DecideApprovalResult>;
  /** Number of cached contexts. */
  count(): number;
}

export function createAgentWalletContextRegistry(
  opts: AgentWalletContextRegistryOptions,
): AgentWalletContextRegistry {
  const contexts = new Map<string, { context: EmbeddedWalletContext; walletId: string }>();

  function build(sessionId: string): EmbeddedWalletContext | null {
    const pairing = opts.store.getPairing(sessionId);
    if (!pairing || pairing.state !== 'paired') return null;
    // Wallet resolved by agent, never by the pairing's signer address:
    // the signer and the provisioning authorizer are different roles.
    // An ambiguous mapping yields no context (fail closed).
    const found = opts.manager.findByAgent(pairing.agentId, pairing.network);
    if (!found.ok) return null;
    const wallet = found.wallet;
    if (wallet.accountAddress === null) return null;
    return createEmbeddedWalletContext({
      allowedOrigins: opts.allowedOrigins,
      sessionId,
      walletId: wallet.walletId,
      expectedSender: wallet.accountAddress,
      ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
      agentId: pairing.agentId,
      ownerWalletAddress: wallet.ownerWalletAddress,
      pairingSignerAddress: pairing.walletAddress,
      network: pairing.network,
      signer: managerSignerPort(opts.manager, {
        walletId: wallet.walletId,
        agentId: pairing.agentId,
        ownerWalletAddress: wallet.ownerWalletAddress,
        network: pairing.network,
      }),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.requestTimeoutMs ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
      ...(opts.maxTotalEnergy ? { maxTotalEnergy: opts.maxTotalEnergy } : {}),
      ...(opts.resolveReservationId ? { resolveReservationId: opts.resolveReservationId } : {}),
    });
  }

  function ensure(sessionId: string): EmbeddedWalletContext | null {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    const pairing = opts.store.getPairing(sessionId);
    if (!pairing || pairing.state !== 'paired') {
      contexts.delete(sessionId);
      return null;
    }
    const found = opts.manager.findByAgent(pairing.agentId, pairing.network);
    if (!found.ok || found.wallet.accountAddress === null) {
      contexts.delete(sessionId);
      return null;
    }
    const wallet = found.wallet;
    const cached = contexts.get(sessionId);
    if (cached && cached.walletId === wallet.walletId) return cached.context;
    // The wallet for this pairing changed (re-provision): drop the stale
    // context — its pending requests die with it, never sign for the
    // new wallet.
    const context = build(sessionId);
    if (!context) {
      contexts.delete(sessionId);
      return null;
    }
    contexts.set(sessionId, { context, walletId: wallet.walletId });
    return context;
  }

  async function decideApproval(args: {
    approvalToken: string;
    decision: 'approve' | 'reject';
    requestHash: string;
    approver: ApprovalApprover;
    origin?: string;
  }): Promise<DecideApprovalResult> {
    for (const { context } of contexts.values()) {
      const result = await context.decideApproval(args);
      if (result.ok) return result;
      if (result.reason !== 'unknown_approval_token') return result;
    }
    return { ok: false, reason: 'unknown_approval_token' };
  }

  return {
    ensure,
    decideApproval,
    count: () => contexts.size,
  };
}
