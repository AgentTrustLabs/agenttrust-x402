/**
 * Agent-to-agent x402 payment to an EXTERNAL agent.
 *
 * Wires the paid flow the one-shot proxy (`POST /api/a2a/external`)
 * deliberately does not do: when an agent registered by ANOTHER
 * operator demands payment, this module drives the whole client side
 * of the a2a-x402 standalone flow and stops honestly at the settlement
 * boundary when the settlement backend cannot settle live.
 *
 * Flow:
 *   1. The caller is the configured local agent (default #1004): its
 *      identity is resolved from the registry, never taken from the
 *      request body. The payment sender is that agent's Agent Wallet
 *      (the on-chain account of the agent-wallet record) — never the
 *      owner wallet, never a browser wallet.
 *   2. The external agent is resolved dynamically per call — registry
 *      `agent_of` → registered card URI → the card's A2A service
 *      endpoint — and the expected recipient is the registry owner
 *      for that token. No token, endpoint, or payTo is hardcoded.
 *   3. One `message/send` goes to the endpoint (the injected
 *      `postExternalMessage` transport, the same pinned transport the
 *      proxy route uses). A demand arrives in one of two shapes:
 *        - HTTP 402 carrying an x402 `accepts[]` challenge (v1
 *          `maxAmountRequired` or v2 `amount`), or
 *        - an A2A task in `TASK_STATE_INPUT_REQUIRED` carrying
 *          a2a-x402 `payment-required` metadata.
 *      No demand means the task was free: the upstream answer is
 *      returned verbatim with `paid: false, paymentRequired: false`.
 *   4. The demand is validated against terms known independently of
 *      the demand itself: scheme `exact`, the Testnet network, asset
 *      `CCD`, payTo equal to the registry owner, amount > 0 and at or
 *      below the single-payment ceiling, and equal to the caller's
 *      `expectedAmountMicroCcd` when one was supplied. A demand that
 *      disagrees is refused with a payment-rejected message (sent to
 *      the external agent when a task exists, best-effort) and the
 *      payment executor is never called.
 *   5. Facilitator mode gate — BEFORE any signing. The settlement
 *      backend is probed read-only (`GET /healthz` on the facilitator
 *      URL, via the injected `probeFacilitatorMode`). A facilitator
 *      that reports `mode: mock` — or one whose mode cannot be
 *      established — stops the flow with
 *      `paymentStatus: 'settlement_unavailable'`: the executor is
 *      never called, no signature is produced, no settle is attempted,
 *      and no receipt is fabricated. The validated requirement and
 *      the facilitator's own report are returned so the caller can
 *      see exactly where the flow stopped and why.
 *   6. Real mode only: the demand names no sponsor, so the sponsored
 *      transaction's fee payer is resolved from OUR facilitator's
 *      `/supported` announcement (the injected `resolveFeePayer`) and
 *      added to the requirement's `extra` — never taken from the
 *      external demand, never the payTo. The injected
 *      `A2APaymentExecutor` then builds and signs the payment with
 *      the calling Agent Wallet and settles through the facilitator
 *      (`authorizePayment`, settle: true — the same proven path the
 *      internal A2A client uses). The signed payload is resubmitted
 *      to the external agent (same task id for the task variant; a
 *      fresh payment-submitted message for the HTTP 402 variant).
 *   7. `paid` is true ONLY when the external agent completes the task
 *      AND returns settlement receipts in the final task's metadata.
 *      Receipts are the external agent's own records — asset, amount,
 *      sender, recipient, and transaction hash are reported exactly
 *      as returned, never invented. A payment our facilitator settled
 *      that the external agent does not confirm is reported as
 *      `payment_submitted_unconfirmed` with the payment digest (the
 *      facilitator `/payment/:id` lookup key) — never as paid.
 *
 * This module never broadcasts a transaction itself, never reads a
 * key, and never touches the vault: signing happens inside the
 * injected executor. It never claims a live settlement from a mock
 * facilitator: the mode gate in step 5 is what makes that claim
 * impossible to reach.
 */

import { randomUUID } from 'node:crypto';
import type { PaymentRequirements } from '@x402/core/types';
import { CCD_ASSET, isConcordiumAccount } from '../payments/x402.js';
import {
  exceedsSinglePaymentCeiling,
  resolveMaxSinglePaymentMicroCcd,
} from '../payments/paymentLimits.js';
import {
  buildPaymentRejectedMetadata,
  buildPaymentSubmittedMetadata,
  parsePaymentRequired,
  parseReceipts,
  type X402PaymentReceipt,
} from './x402Extension.js';
import { A2A_CALLER_AGENT_ID_KEY, A2A_SKILL_ID_KEY } from './types.js';
import { a2aPaymentDigest, type A2APaymentExecutor } from './payment.js';
import type { PostJsonResult } from '../verify/crossAgent.js';

/** Registry resolution for one agent token (same shape the pairing server uses). */
export type ExternalPaidTaskResolveAgentOwner = (
  agentId: string,
  network: string,
) => Promise<
  | {
      ok: true;
      ownerAccount: string;
      agentWallet: string | null;
      status: string | null;
      metadataHashHex: string | null;
      agentUri: string | null;
    }
  | { ok: false; reason: string }
>;

/** Registered-card fetch for one agent URI (same shape the pairing server uses). */
export type ExternalPaidTaskFetchCard = (
  agentUri: string,
) => Promise<{ ok: true; rawText: string } | { ok: false; reason: string }>;

/** What the settlement backend reports about itself (facilitator `/healthz`). */
export interface FacilitatorModeInfo {
  /** `real` settles live; `mock` cannot sign or submit; `unknown` could not be established. */
  mode: 'real' | 'mock' | 'unknown';
  canSign: boolean;
  settleAuthConfigured: boolean;
  /** Human-readable source of the verdict (endpoint + fields, or the failure). */
  reason: string;
}

/**
 * Probe a facilitator's `/healthz` (read-only) and report its mode.
 * Pure except for the injected fetch. A facilitator that cannot be
 * reached, answers non-JSON, or names no mode is `unknown` — the
 * caller fails closed on `unknown` exactly as on `mock`.
 */
export async function probeFacilitatorHealth(
  facilitatorUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<FacilitatorModeInfo> {
  const url = `${facilitatorUrl.replace(/\/+$/, '')}/healthz`;
  let res: Response;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      res = await fetchImpl(url, { signal: ac.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return {
      mode: 'unknown',
      canSign: false,
      settleAuthConfigured: false,
      reason: `facilitator /healthz unreachable at ${url}: ${(e as Error)?.message ?? String(e)}`,
    };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return {
      mode: 'unknown',
      canSign: false,
      settleAuthConfigured: false,
      reason: `facilitator /healthz at ${url} answered HTTP ${res.status} with a non-JSON body`,
    };
  }
  const b = body as Record<string, unknown>;
  const mode = b['mode'];
  if (mode !== 'real' && mode !== 'mock') {
    return {
      mode: 'unknown',
      canSign: false,
      settleAuthConfigured: false,
      reason: `facilitator /healthz at ${url} names no usable mode (got ${JSON.stringify(mode)})`,
    };
  }
  return {
    mode,
    canSign: b['canSign'] === true,
    settleAuthConfigured: b['settleAuthConfigured'] === true,
    reason:
      `facilitator ${url} reports mode=${mode}, ` +
      `canSign=${b['canSign'] === true}, settleAuthConfigured=${b['settleAuthConfigured'] === true}`,
  };
}

/**
 * Normalize one HTTP 402 challenge body into v2 `PaymentRequirements`.
 * Accepts the x402 v1 shape (`maxAmountRequired`, no `amount`) the
 * external demo agents serve, and the v2 shape (`amount`). The first
 * `accepts` entry is the demand. Returns null with a reason when the
 * body is not a usable exact-CCD demand — the caller refuses it, it
 * is never reinterpreted into a payment.
 */
export function normalizeExternalChallenge(
  body: unknown,
): { ok: true; requirements: PaymentRequirements } | { ok: false; reason: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'challenge is not an object' };
  }
  const b = body as Record<string, unknown>;
  const accepts = b['accepts'];
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return { ok: false, reason: 'challenge carries no accepts[] demand' };
  }
  const first = accepts[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    return { ok: false, reason: 'challenge accepts[0] is not an object' };
  }
  const a = first as Record<string, unknown>;
  if (a['scheme'] !== 'exact') {
    return { ok: false, reason: `scheme mismatch: external agent demands ${String(a['scheme'])} (expected exact)` };
  }
  if (typeof a['network'] !== 'string' || a['network'].length === 0) {
    return { ok: false, reason: 'challenge names no network' };
  }
  if (a['asset'] !== CCD_ASSET) {
    return { ok: false, reason: `asset mismatch: external agent demands ${String(a['asset'])} (expected ${CCD_ASSET})` };
  }
  if (typeof a['payTo'] !== 'string' || !isConcordiumAccount(a['payTo'])) {
    return { ok: false, reason: 'challenge payTo is not a valid Concordium account' };
  }
  // v2 carries `amount`; v1 carries `maxAmountRequired` (same units,
  // microCCD, for the exact scheme). One of them must be present.
  const rawAmount = a['amount'] ?? a['maxAmountRequired'];
  if (typeof rawAmount !== 'string' || !/^\d+$/.test(rawAmount)) {
    return { ok: false, reason: 'challenge carries no integer microCCD amount (amount / maxAmountRequired)' };
  }
  if (BigInt(rawAmount) <= 0n) {
    return { ok: false, reason: 'challenge amount must be greater than zero' };
  }
  return {
    ok: true,
    requirements: {
      scheme: 'exact',
      network: a['network'] as PaymentRequirements['network'],
      asset: CCD_ASSET,
      amount: rawAmount,
      payTo: a['payTo'] as string,
      maxTimeoutSeconds: typeof a['maxTimeoutSeconds'] === 'number' ? a['maxTimeoutSeconds'] : 300,
      extra: {},
    } as PaymentRequirements,
  };
}

/** Terms the demand is checked against — all from verified sources, never from the demand. */
export interface ExternalRequirementTerms {
  /** Registry owner of the external agent token (the only acceptable recipient). */
  payTo: string;
  network: string;
  asset: string;
  /** Caller-supplied expected amount (microCCD), when the caller knows the price. */
  expectedAmountMicroCcd?: string;
  /** Single-payment ceiling (microCCD). Defaults to the operator-configured ceiling. */
  ceilingMicroCcd?: bigint;
}

/**
 * Validate an external agent's demand against independently known
 * terms. Pure: no I/O, no signing. Every field must match exactly —
 * a demand that asks for a different recipient, network, asset, or an
 * amount above the ceiling is refused with the exact disagreement
 * named. The demand itself is never the source of the expected payTo.
 */
export function validateExternalRequirement(
  requirement: PaymentRequirements,
  expected: ExternalRequirementTerms,
): { ok: true } | { ok: false; reason: string } {
  if (requirement.scheme !== 'exact') {
    return { ok: false, reason: `scheme mismatch: provider demands ${String(requirement.scheme)} (expected exact)` };
  }
  if (requirement.network !== expected.network) {
    return { ok: false, reason: `network mismatch: provider demands ${String(requirement.network)} (expected ${expected.network})` };
  }
  if (requirement.asset !== expected.asset) {
    return { ok: false, reason: `asset mismatch: provider demands ${String(requirement.asset)} (expected ${expected.asset})` };
  }
  if (requirement.payTo !== expected.payTo) {
    return { ok: false, reason: `payTo mismatch: provider demands payment to ${String(requirement.payTo)} (expected registry owner ${expected.payTo})` };
  }
  if (!/^\d+$/.test(String(requirement.amount)) || BigInt(String(requirement.amount)) <= 0n) {
    return { ok: false, reason: `amount invalid: provider demands ${String(requirement.amount)} microCCD` };
  }
  let ceiling: bigint;
  try {
    ceiling = expected.ceilingMicroCcd ?? resolveMaxSinglePaymentMicroCcd();
  } catch {
    return { ok: false, reason: 'amount_ceiling_misconfigured' };
  }
  if (exceedsSinglePaymentCeiling(String(requirement.amount), ceiling)) {
    return {
      ok: false,
      reason: `amount ceiling exceeded: provider demands ${String(requirement.amount)} microCCD (ceiling ${ceiling} microCCD)`,
    };
  }
  if (expected.expectedAmountMicroCcd !== undefined && String(requirement.amount) !== String(expected.expectedAmountMicroCcd)) {
    return {
      ok: false,
      reason: `amount mismatch: provider demands ${String(requirement.amount)} microCCD (expected ${expected.expectedAmountMicroCcd})`,
    };
  }
  return { ok: true };
}

/** One external paid-task attempt: every honest outcome the flow can end in. */
export type ExternalPaidTaskStatus =
  | 'free'
  | 'payment_rejected'
  | 'settlement_unavailable'
  | 'payment_submitted_unconfirmed'
  | 'settled';

export interface ExternalPaidTaskOutcome {
  ok: true;
  /** True only when the external agent completed the task AND returned settlement receipts. */
  paid: boolean;
  paymentRequired: boolean;
  paymentStatus: ExternalPaidTaskStatus;
  /** Null on success; the exact honest reason on every other outcome. */
  reason: string | null;
  tokenId: number;
  endpoint: string;
  externalOwner: string;
  externalName: string;
  requirement: PaymentRequirements | null;
  /** The paying Agent Wallet account (null until a payment is built). */
  sender: string | null;
  walletId: string | null;
  /** sha256 of the signed X-PAYMENT envelope (the facilitator /payment/:id key), once built. */
  paymentDigest: string | null;
  /** Settlement receipts exactly as the external agent returned them (never fabricated). */
  receipts: X402PaymentReceipt[];
  facilitatorMode: FacilitatorModeInfo | null;
  /** True when a payment-rejected message was sent to the external agent. */
  rejectionSent: boolean;
  upstreamStatus: number | null;
  upstreamBody: unknown;
}

export type ExternalPaidTaskResult =
  | ExternalPaidTaskOutcome
  | { ok: false; reason: string };

export interface ExternalPaidTaskDeps {
  /** CAIP-2 the deployment is pinned to (Testnet). */
  network: string;
  /** The calling (local) agent id — the configured default agent, e.g. '1004'. */
  callerAgentId: string;
  resolveAgentOwner: ExternalPaidTaskResolveAgentOwner;
  fetchRegisteredCard: ExternalPaidTaskFetchCard;
  /** Pinned transport for one A2A JSON-RPC POST (same contract as the proxy route). */
  postExternalMessage: (endpoint: string, payloadText: string) => Promise<PostJsonResult>;
  /** The agent payment executor (permission gate + Agent Wallet signing + facilitator settle). */
  payment: A2APaymentExecutor;
  /** Read-only settlement-backend probe (facilitator /healthz). */
  probeFacilitatorMode: () => Promise<FacilitatorModeInfo>;
  /**
   * Resolve OUR facilitator's sponsor (fee payer) from its
   * `/supported` announcement. The external demand never names a
   * sponsor; the sponsored transaction's fee slot is filled from
   * this, never from the demand and never from the payTo.
   */
  resolveFeePayer: () => Promise<{ ok: true; feePayer: string } | { ok: false; reason: string }>;
  /** Single-payment ceiling override (microCCD). Defaults to the operator-configured ceiling. */
  ceilingMicroCcd?: bigint;
}

export interface ExternalPaidTaskArgs {
  tokenId: number;
  /** The user message to the external agent. */
  text: string;
  /** The external agent's skill id (e.g. 'shop'), when the caller knows it. */
  skillId?: string;
  /** Expected price in microCCD, when the caller knows it (checked exactly). */
  expectedAmountMicroCcd?: string;
}

export interface ExternalPaidTaskRunner {
  run(args: ExternalPaidTaskArgs): Promise<ExternalPaidTaskResult>;
}

const MAX_TEXT_CHARS = 2000;

function isTaskLike(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, unknown>)['status'] === 'object';
}

function taskOf(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const result = (body as Record<string, unknown>)['result'];
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  if (isTaskLike(r['task'])) return r['task'] as Record<string, unknown>;
  if (isTaskLike(r)) return r;
  return null;
}

function messageSendEnvelope(args: {
  text: string;
  skillId?: string;
  taskId?: string;
  callerAgentId: string;
  metadata?: Record<string, unknown>;
}): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...(args.metadata ?? {}) };
  if (args.skillId !== undefined) metadata[A2A_SKILL_ID_KEY] = args.skillId;
  metadata[A2A_CALLER_AGENT_ID_KEY] = args.callerAgentId;
  const message: Record<string, unknown> = {
    messageId: randomUUID(),
    role: 'user',
    parts: [{ kind: 'text', text: args.text }],
    metadata,
  };
  if (args.taskId !== undefined) message['taskId'] = args.taskId;
  return {
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'message/send',
    params: { message },
  };
}

export function createExternalPaidTaskRunner(deps: ExternalPaidTaskDeps): ExternalPaidTaskRunner {
  return {
    async run(args: ExternalPaidTaskArgs): Promise<ExternalPaidTaskResult> {
      if (!Number.isSafeInteger(args.tokenId) || args.tokenId < 1 || args.tokenId > 0xffffffff) {
        return { ok: false, reason: 'invalid_token_id' };
      }
      if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > MAX_TEXT_CHARS) {
        return { ok: false, reason: 'invalid_text: text must be non-empty (max 2000 chars)' };
      }
      if (args.skillId !== undefined && (typeof args.skillId !== 'string' || args.skillId.length === 0)) {
        return { ok: false, reason: 'invalid_skill_id' };
      }
      if (
        args.expectedAmountMicroCcd !== undefined &&
        (typeof args.expectedAmountMicroCcd !== 'string' || !/^\d+$/.test(args.expectedAmountMicroCcd))
      ) {
        return { ok: false, reason: 'invalid_expected_amount' };
      }

      // Caller identity from the registry, never from the request.
      let caller: Awaited<ReturnType<typeof deps.resolveAgentOwner>>;
      try {
        caller = await deps.resolveAgentOwner(deps.callerAgentId, deps.network);
      } catch (e) {
        return { ok: false, reason: `registry_unavailable: ${(e as Error)?.message ?? 'caller lookup failed'}` };
      }
      if (!caller.ok) {
        return { ok: false, reason: `registry_unavailable: ${caller.reason}` };
      }

      // External agent: registry record → registered card → A2A endpoint.
      let record: Awaited<ReturnType<typeof deps.resolveAgentOwner>>;
      try {
        record = await deps.resolveAgentOwner(String(args.tokenId), deps.network);
      } catch (e) {
        return { ok: false, reason: `registry_unavailable: ${(e as Error)?.message ?? 'registry lookup failed'}` };
      }
      if (!record.ok) {
        return { ok: false, reason: `registry_unavailable: ${record.reason}` };
      }
      if (typeof record.agentUri !== 'string' || !record.agentUri) {
        return { ok: false, reason: 'card_unavailable: registry record names no agent card URI' };
      }
      let fetched: Awaited<ReturnType<typeof deps.fetchRegisteredCard>>;
      try {
        fetched = await deps.fetchRegisteredCard(record.agentUri);
      } catch (e) {
        return { ok: false, reason: `card_unavailable: ${(e as Error)?.message ?? 'card fetch failed'}` };
      }
      if (!fetched.ok) {
        return { ok: false, reason: `card_unavailable: ${fetched.reason}` };
      }
      let card: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(fetched.rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('card is not an object');
        card = parsed as Record<string, unknown>;
      } catch {
        return { ok: false, reason: 'card_invalid: served bytes are not a valid agent card' };
      }
      const services = card['services'];
      const a2a = Array.isArray(services)
        ? services.find(
            (s: unknown) =>
              !!s &&
              typeof s === 'object' &&
              !Array.isArray(s) &&
              typeof (s as Record<string, unknown>)['name'] === 'string' &&
              ((s as Record<string, unknown>)['name'] as string).toLowerCase() === 'a2a',
          )
        : undefined;
      const endpoint =
        a2a && typeof (a2a as Record<string, unknown>)['endpoint'] === 'string'
          ? ((a2a as Record<string, unknown>)['endpoint'] as string)
          : null;
      if (!endpoint) {
        return { ok: false, reason: 'endpoint_unavailable: registered card names no A2A endpoint' };
      }
      const externalName = typeof card['name'] === 'string' ? card['name'] : '';

      const base: Omit<ExternalPaidTaskOutcome, 'paid' | 'paymentRequired' | 'paymentStatus' | 'reason' | 'requirement' | 'sender' | 'walletId' | 'paymentDigest' | 'receipts' | 'facilitatorMode' | 'rejectionSent' | 'upstreamStatus' | 'upstreamBody'> = {
        ok: true,
        tokenId: args.tokenId,
        endpoint,
        externalOwner: record.ownerAccount,
        externalName,
      };

      // First round trip: the unpaid task.
      let upstream: PostJsonResult;
      try {
        upstream = await deps.postExternalMessage(
          endpoint,
          JSON.stringify(
            messageSendEnvelope({ text: args.text, skillId: args.skillId, callerAgentId: deps.callerAgentId }),
          ),
        );
      } catch (e) {
        return { ok: false, reason: `a2a_unavailable: ${(e as Error)?.message ?? 'upstream request failed'}` };
      }
      if (!upstream.ok) {
        return { ok: false, reason: `a2a_unavailable: ${upstream.error ?? 'upstream unreachable'}` };
      }

      // A payment demand arrives as an HTTP 402 challenge, or as an
      // A2A task in INPUT_REQUIRED with a2a-x402 metadata.
      let requirement: PaymentRequirements | null = null;
      let demandReason: string | null = null;
      let taskId: string | null = null;
      if (upstream.status === 402) {
        const normalized = normalizeExternalChallenge(upstream.body);
        if (!normalized.ok) demandReason = normalized.reason;
        else requirement = normalized.requirements;
      } else {
        const task = taskOf(upstream.body);
        if (task) {
          const state = (task['status'] as Record<string, unknown>)?.['state'];
          const message = (task['status'] as Record<string, unknown>)?.['message'] as Record<string, unknown> | undefined;
          if (typeof task['id'] === 'string') taskId = task['id'];
          if (state === 'TASK_STATE_INPUT_REQUIRED') {
            const parsed = parsePaymentRequired(message?.['metadata']);
            if (!parsed) demandReason = 'task is INPUT_REQUIRED but carries no x402 payment demand';
            else requirement = parsed.requirements;
          } else {
            // The task completed (or failed) without a demand: free outcome.
            return {
              ...base,
              paid: false,
              paymentRequired: false,
              paymentStatus: 'free',
              reason: null,
              requirement: null,
              sender: null,
              walletId: null,
              paymentDigest: null,
              receipts: [],
              facilitatorMode: null,
              rejectionSent: false,
              upstreamStatus: upstream.status,
              upstreamBody: upstream.body,
            };
          }
        } else {
          // A bare message (greeting / refusal) with no task: free outcome.
          return {
            ...base,
            paid: false,
            paymentRequired: false,
            paymentStatus: 'free',
            reason: null,
            requirement: null,
            sender: null,
            walletId: null,
            paymentDigest: null,
            receipts: [],
            facilitatorMode: null,
            rejectionSent: false,
            upstreamStatus: upstream.status,
            upstreamBody: upstream.body,
          };
        }
      }
      if (!requirement) {
        return {
          ...base,
          paid: false,
          paymentRequired: true,
          paymentStatus: 'payment_rejected',
          reason: `payment demand unreadable: ${demandReason ?? 'unknown'}`,
          requirement: null,
          sender: null,
          walletId: null,
          paymentDigest: null,
          receipts: [],
          facilitatorMode: null,
          rejectionSent: false,
          upstreamStatus: upstream.status,
          upstreamBody: upstream.body,
        };
      }

      // Validate the demand against terms known independently of it.
      // The recipient is the registry owner — never the demand's own payTo.
      const check = validateExternalRequirement(requirement, {
        payTo: record.ownerAccount,
        network: deps.network,
        asset: CCD_ASSET,
        ...(args.expectedAmountMicroCcd !== undefined ? { expectedAmountMicroCcd: args.expectedAmountMicroCcd } : {}),
        ...(deps.ceilingMicroCcd !== undefined ? { ceilingMicroCcd: deps.ceilingMicroCcd } : {}),
      });
      const reject = async (reason: string, mode: FacilitatorModeInfo | null): Promise<ExternalPaidTaskOutcome> => {
        let rejectionSent = false;
        if (taskId !== null) {
          try {
            const r = await deps.postExternalMessage(
              endpoint,
              JSON.stringify(
                messageSendEnvelope({
                  text: 'Payment rejected.',
                  skillId: args.skillId,
                  taskId,
                  callerAgentId: deps.callerAgentId,
                  metadata: buildPaymentRejectedMetadata(reason),
                }),
              ),
            );
            rejectionSent = r.ok;
          } catch {
            rejectionSent = false;
          }
        }
        return {
          ...base,
          paid: false,
          paymentRequired: true,
          paymentStatus: 'payment_rejected',
          reason,
          requirement,
          sender: null,
          walletId: null,
          paymentDigest: null,
          receipts: [],
          facilitatorMode: mode,
          rejectionSent,
          upstreamStatus: upstream.status,
          upstreamBody: upstream.body,
        };
      };
      if (!check.ok) return reject(check.reason, null);

      // Settlement-backend gate, BEFORE any signing: a mock facilitator
      // (or an unestablished mode) stops the flow here. The executor is
      // never called, so nothing is signed, nothing is settled, and no
      // receipt exists to fabricate.
      let mode: FacilitatorModeInfo;
      try {
        mode = await deps.probeFacilitatorMode();
      } catch (e) {
        mode = {
          mode: 'unknown',
          canSign: false,
          settleAuthConfigured: false,
          reason: `facilitator mode probe threw: ${(e as Error)?.message ?? String(e)}`,
        };
      }
      if (mode.mode !== 'real') {
        const reason =
          mode.mode === 'mock'
            ? `settlement_unavailable: facilitator_mock — ${mode.reason}`
            : `settlement_unavailable: facilitator_mode_unknown — ${mode.reason}`;
        let rejectionSent = false;
        if (taskId !== null) {
          try {
            const r = await deps.postExternalMessage(
              endpoint,
              JSON.stringify(
                messageSendEnvelope({
                  text: 'Payment rejected.',
                  skillId: args.skillId,
                  taskId,
                  callerAgentId: deps.callerAgentId,
                  metadata: buildPaymentRejectedMetadata(reason),
                }),
              ),
            );
            rejectionSent = r.ok;
          } catch {
            rejectionSent = false;
          }
        }
        return {
          ...base,
          paid: false,
          paymentRequired: true,
          paymentStatus: 'settlement_unavailable',
          reason,
          requirement,
          sender: null,
          walletId: null,
          paymentDigest: null,
          receipts: [],
          facilitatorMode: mode,
          rejectionSent,
          upstreamStatus: upstream.status,
          upstreamBody: upstream.body,
        };
      }

      // Real mode only: resolve OUR facilitator's sponsor for the
      // sponsored transaction's fee slot. The external demand never
      // names one; the fee payer comes from our facilitator's
      // /supported announcement, never from the demand, never the
      // payTo. Without it the factory refuses (missing_fee_payer) —
      // that refusal is surfaced honestly, never papered over.
      let feePayer: Awaited<ReturnType<typeof deps.resolveFeePayer>>;
      try {
        feePayer = await deps.resolveFeePayer();
      } catch (e) {
        feePayer = { ok: false, reason: `fee payer probe threw: ${(e as Error)?.message ?? String(e)}` };
      }
      if (!feePayer.ok) return reject(`fee_payer_unavailable: ${feePayer.reason}`, mode);
      const requirementForPayment: PaymentRequirements = {
        ...requirement,
        maxTimeoutSeconds:
          typeof requirement.maxTimeoutSeconds === 'number' ? requirement.maxTimeoutSeconds : 300,
        extra: { ...((requirement.extra as Record<string, unknown> | undefined) ?? {}), feePayer: feePayer.feePayer },
      };

      // Build + sign with the calling Agent Wallet and settle through
      // the facilitator (the injected executor owns the permission
      // gate, the reservation, the build, the verify, and the settle
      // — this runner adds no second payment path).
      const resourceUrl = taskId !== null ? `${endpoint}/tasks/${taskId}` : endpoint;
      const paid = await deps.payment.pay({
        requirement: requirementForPayment,
        resourceUrl,
        requestId: randomUUID(),
        agent: { agentId: deps.callerAgentId, ownerWalletAddress: caller.ownerAccount, network: deps.network },
      });
      if (!paid.ok) return reject(paid.reason, mode);

      // Resubmit the settled payload to the external agent.
      let submitted: PostJsonResult;
      try {
        submitted = await deps.postExternalMessage(
          endpoint,
          JSON.stringify(
            messageSendEnvelope({
              text: 'Payment submitted.',
              skillId: args.skillId,
              ...(taskId !== null ? { taskId } : {}),
              callerAgentId: deps.callerAgentId,
              metadata: buildPaymentSubmittedMetadata(paid.payload),
            }),
          ),
        );
      } catch (e) {
        return {
          ...base,
          paid: false,
          paymentRequired: true,
          paymentStatus: 'payment_submitted_unconfirmed',
          reason: `payment_submitted_unconfirmed: resubmission failed: ${(e as Error)?.message ?? 'upstream request failed'}`,
          requirement,
          sender: paid.sender,
          walletId: paid.walletId,
          paymentDigest: a2aPaymentDigest(paid.payload),
          receipts: [],
          facilitatorMode: mode,
          rejectionSent: false,
          upstreamStatus: upstream.status,
          upstreamBody: upstream.body,
        };
      }
      if (!submitted.ok) {
        return {
          ...base,
          paid: false,
          paymentRequired: true,
          paymentStatus: 'payment_submitted_unconfirmed',
          reason: `payment_submitted_unconfirmed: resubmission unreachable: ${submitted.error ?? 'upstream unreachable'}`,
          requirement,
          sender: paid.sender,
          walletId: paid.walletId,
          paymentDigest: a2aPaymentDigest(paid.payload),
          receipts: [],
          facilitatorMode: mode,
          rejectionSent: false,
          upstreamStatus: upstream.status,
          upstreamBody: upstream.body,
        };
      }
      const finalTask = taskOf(submitted.body);
      const receipts =
        finalTask !== null
          ? (parseReceipts(
              ((finalTask['status'] as Record<string, unknown>)?.['message'] as Record<string, unknown> | undefined)?.[
                'metadata'
              ],
            ) ?? [])
          : [];
      const completed =
        finalTask !== null && (finalTask['status'] as Record<string, unknown>)?.['state'] === 'TASK_STATE_COMPLETED';
      if (completed && receipts.length > 0) {
        return {
          ...base,
          paid: true,
          paymentRequired: true,
          paymentStatus: 'settled',
          reason: null,
          requirement,
          sender: paid.sender,
          walletId: paid.walletId,
          paymentDigest: a2aPaymentDigest(paid.payload),
          receipts,
          facilitatorMode: mode,
          rejectionSent: false,
          upstreamStatus: submitted.status,
          upstreamBody: submitted.body,
        };
      }
      return {
        ...base,
        paid: false,
        paymentRequired: true,
        paymentStatus: 'payment_submitted_unconfirmed',
        reason:
          'payment_submitted_unconfirmed: the payment settled through the facilitator but the external agent ' +
          'did not complete the task with settlement receipts',
        requirement,
        sender: paid.sender,
        walletId: paid.walletId,
        paymentDigest: a2aPaymentDigest(paid.payload),
        receipts,
        facilitatorMode: mode,
        rejectionSent: false,
        upstreamStatus: submitted.status,
        upstreamBody: submitted.body,
      };
    },
  };
}
