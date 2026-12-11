/**
 * Real agent-wallet sender signing for Concordium x402 sponsored transactions.
 *
 * The agent wallet (a dedicated Concordium account provisioned per agent) is the
 * sender. This module builds the V1 sponsored transaction for an exact x402
 * requirement, computes the signing digest with the same SDK calls
 * `src/x402/localSenderSigning.ts` uses, and signs ONLY the sender part through
 * the agent wallet's `signDigest` boundary (`AgenticWalletManager.signDigest`).
 * The sponsor signature slot stays empty — the facilitator adds it later, during
 * settlement. Only the signed transaction JSON leaves; no key material is ever
 * read, held, logged, or returned by this module.
 *
 * Boundaries:
 *   - No key material. The signer lives behind the injected `AgentWalletSignerPort`
 *     (in production, `AgenticWalletManager.signDigest`; in tests, a test double).
 *     This module depends only on that interface, never on where keys live.
 *   - No facilitator contact, no settlement, no broadcast. This module builds and
 *     signs; the caller decides what to do with the signed payload.
 *   - No network except the injected nonce provider. The production nonce provider
 *     reads the sender's next account nonce from the Testnet node; tests inject a
 *     fixed nonce. A nonce is never invented in production code.
 *
 * Fail-closed: every requirement, wallet, nonce, energy, and expiry check runs
 * BEFORE any signing. A refused payment returns `{ ok: false, reason }` and
 * nothing is signed. The digest is computed from the exact transaction being
 * signed (via `Transaction.preFinalized`, which commits to the SDK-recomputed
 * total energy), so the signature the agent produces is the signature the
 * facilitator's sender verifier checks.
 *
 * Energy semantics (same as `localSenderSigning.ts`, verified against
 * `@concordium/web-sdk` 12.0.2):
 *   - `header.executionEnergyAmount` is the transaction-specific base cost C_t,
 *     NOT the total energy. For a plain transfer C_t = 300.
 *   - The SDK recomputes the TOTAL energy as
 *     `100 * signatureCount + 1 * (headerSize + payloadSize) + C_t`.
 *     For the standard sponsored transfer (1 sender + 1 sponsor signature)
 *     that total is 635 NRG.
 *   - Expiry is `now + maxTimeoutSeconds`, capped at the 600s rule-7 window
 *     (`MAX_EXPIRY_OFFSET_SECONDS`): a transaction expiring later than that
 *     would be rejected by the provider's preflight, so the builder never
 *     produces one.
 */

import { AccountAddress, AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import type { PaymentRequirements } from '@x402/core/types';
import { CCD_TESTNET_CAIP2, MAX_EXPIRY_OFFSET_SECONDS } from '../payments/x402.js';
import {
  exceedsSinglePaymentCeiling,
  resolveMaxSinglePaymentMicroCcd,
} from '../payments/paymentLimits.js';
import {
  validateSenderTransaction,
  SIMPLE_TRANSFER_BASE_COST,
  DEFAULT_MAX_TOTAL_ENERGY,
} from './localSenderSigning.js';
import type { AgenticWalletManager } from '../pairing/agenticWallet.js';

// ─── constants ─────────────────────────────────────────────────────────────

/** Concordium Testnet genesis hash (hex, no `0x`). Testnet only — Mainnet is deliberately absent. */
export const TESTNET_GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
/** Default Testnet node for the nonce provider. */
export const TESTNET_NODE_HOST = 'grpc.testnet.concordium.com';
export const TESTNET_NODE_PORT = 20000;

// ─── agent wallet port (the signDigest boundary) ───────────────────────────

/** Minimal agent-wallet record the builder needs. Mirrors `WalletRecord` fields. */
export interface AgentWalletRecord {
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  network: string;
  accountAddress: string | null;
  status: string;
  fundingStatus: string;
}

/**
 * Payment-readiness report for one agent wallet.
 *
 * A wallet is `payment_ready` only when ALL ten conditions hold:
 * account, agent credential, recovery credential, signing key, signing
 * binding, funded, sponsor, policy, suspension, network — see
 * `getPaymentReadiness` in `src/pairing/agenticWallet.ts` for the
 * authoritative definition. `missing` names every unmet prerequisite in
 * that order, e.g. `['recovery_credential', 'sponsor']`. The builder
 * refuses a not-ready wallet before any nonce fetch, transaction build,
 * or signing. The subset shape here is what the builder reads (`ready`,
 * `missing`, and the summary fields); the manager returns the full
 * 10-condition shape, which is structurally compatible.
 */
export interface PaymentReadiness {
  ready: boolean;
  missing: string[];
  accountAddress: string | null;
  agentCredential: 'deployed' | 'not_deployed' | 'unknown';
  recoveryCredential: 'verified' | 'installed_unverified' | 'not_installed' | 'unknown';
  signingBoundary: 'ok' | 'unavailable' | 'unknown';
  funded: boolean;
}

/** A not-ready readiness report with the given missing prerequisites. */
function notReadyReadiness(missing: string[], accountAddress: string | null): PaymentReadiness {
  return {
    ready: false,
    missing,
    accountAddress,
    agentCredential: 'unknown',
    recoveryCredential: 'unknown',
    signingBoundary: 'unknown',
    funded: false,
  };
}

/** The refusal reason for a not-ready wallet: `wallet_not_payment_ready: a,b`. */
export function paymentReadinessReason(missing: string[]): string {
  const list = (missing ?? []).filter((m) => typeof m === 'string' && m.length > 0);
  return `wallet_not_payment_ready: ${list.length > 0 ? list.join(',') : 'unknown'}`;
}

/**
 * The only wallet operations the builder needs. In production this is backed by
 * `AgenticWalletManager` (see `agentWalletsPort`); the builder never touches a
 * key store, a database, or a key file itself.
 */
/**
 * Agent-keyed wallet lookup result. Fails closed on 0 rows
 * (`wallet_not_found`) and on >1 row (`ambiguous_wallet`): two wallets
 * for one agent are schema-legal, so the lookup must never silently
 * pick the first/oldest row.
 */
export type AgentWalletLookup =
  | { ok: true; wallet: AgentWalletRecord }
  | { ok: false; reason: 'wallet_not_found' | 'ambiguous_wallet' };

export interface AgentWalletSignerPort {
  /**
   * Resolve the agent wallet for (agent, network) — keyed by the stable
   * agent id, never by a presented account. The presented account is
   * validated against the resolved wallet's owner by the caller
   * (`owner_mismatch`), not by this lookup.
   */
  findWallet(agentId: string, network: string): AgentWalletLookup;
  /**
   * Payment readiness for the wallet. The builder
   * refuses a not-ready wallet before any nonce fetch or signing. Optional
   * only so hand-built test doubles may omit it — the builder fails closed
   * (`wallet_not_payment_ready: readiness_unavailable`) when it is absent.
   * The production adapter (`agentWalletsPort`) always provides it.
   * `opts.amountMicroCcd` (the intended payment amount, when known)
   * sharpens the funded + policy-cap conditions for that exact payment;
   * without it the check is the amount-less general state.
   */
  getPaymentReadiness?(
    walletId: string,
    opts?: { amountMicroCcd?: bigint | string | number },
  ): PaymentReadiness | Promise<PaymentReadiness>;
  /** Sign a digest after binding checks — the `AgenticWalletManager.signDigest` contract. */
  signDigest(args: {
    walletId: string;
    agentId: string;
    ownerWalletAddress: string;
    network: string;
    digest: Uint8Array;
    /** The built transfer transaction the digest was recomputed from. */
    transaction: unknown;
    /** Reservation already made for this payment; excludes it from the capacity re-check. */
    reservationId?: string;
    params: { recipient: string; amountMicroCcd: string; context?: string };
  }): { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string };
}

/** Adapt a real `AgenticWalletManager` to the port. Type-only dependency on the manager. */
export function agentWalletsPort(manager: AgenticWalletManager): AgentWalletSignerPort {
  return {
    findWallet(agentId, network) {
      const found = manager.findByAgent(agentId, network);
      if (!found.ok) return { ok: false as const, reason: found.reason };
      return { ok: true as const, wallet: found.wallet };
    },
    getPaymentReadiness(walletId, opts) {
      // Delegates to `AgenticWalletManager.getPaymentReadiness`.
      // The manager method landed with exactly the `PaymentReadiness` shape
      // above, so this is a direct typed call — no cast, no fallback. The
      // builder still fails closed (`readiness_unavailable`) when the port
      // itself is absent (hand-built doubles), never a silent ready.
      // `opts.amountMicroCcd` (when the caller knows the intended amount)
      // is forwarded so funded + policy caps are amount-precise.
      return manager.getPaymentReadiness(walletId, opts);
    },
    signDigest(args) {
      return manager.signDigest(args);
    },
  };
}

// ─── nonce provider ────────────────────────────────────────────────────────

/** Fetch the sender's next account nonce. Must never invent one. */
export type AgentNonceProvider = (senderAddress: string) => Promise<number>;

export interface GrpcNonceProviderOptions {
  host?: string;
  port?: number;
  /** CAIP-2 network this provider is bound to. Must be the Testnet CAIP-2. */
  network?: string;
  useTls?: boolean;
  /** Per-query timeout (ms). Default 10_000. */
  timeoutMs?: number;
  /** Test seam: pre-built client. Production constructs its own. */
  client?: Pick<ConcordiumGRPCNodeClient, 'getAccountInfo' | 'getConsensusStatus'>;
}

/**
 * Production nonce provider: reads the sender's next account nonce from the
 * Concordium Testnet node via the SDK (`getAccountInfo` → `accountNonce`).
 * The node's genesis hash is verified before the first nonce read, so a nonce
 * can never come from a wrong-network node. A missing account, a timeout, or
 * any RPC failure throws — the caller fails closed and nothing is signed.
 */
export function createGrpcNonceProvider(opts: GrpcNonceProviderOptions = {}): AgentNonceProvider {
  const host = opts.host ?? TESTNET_NODE_HOST;
  const port = opts.port ?? TESTNET_NODE_PORT;
  const network = opts.network ?? CCD_TESTNET_CAIP2;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  if (network !== CCD_TESTNET_CAIP2) {
    throw new Error(`nonce provider: unknown network ${network} (Testnet only)`);
  }
  const client: Pick<ConcordiumGRPCNodeClient, 'getAccountInfo' | 'getConsensusStatus'> =
    opts.client ??
    new ConcordiumGRPCNodeClient(
      host,
      port,
      opts.useTls === false ? credentials.createInsecure() : credentials.createSsl(),
    );

  let verified = false;
  const verifyNode = async (): Promise<void> => {
    if (verified) return;
    let consensus: { genesisBlock?: unknown };
    try {
      consensus = await withTimeout(client.getConsensusStatus(), timeoutMs);
    } catch (e) {
      throw new Error(`nonce provider: node unavailable: ${(e as Error)?.message ?? e}`);
    }
    const genesis = normalizeHash(consensus?.genesisBlock);
    if (!genesis) throw new Error('nonce provider: consensus status has no genesisBlock');
    if (genesis !== TESTNET_GENESIS_HASH) {
      throw new Error(`nonce provider: node genesis ${genesis} != Testnet ${TESTNET_GENESIS_HASH}`);
    }
    verified = true;
  };

  return async (senderAddress: string): Promise<number> => {
    let sender: ReturnType<typeof AccountAddress.fromBase58>;
    try {
      sender = AccountAddress.fromBase58(senderAddress);
    } catch {
      throw new Error(`nonce provider: not a valid Concordium address: ${senderAddress}`);
    }
    await verifyNode();
    let info: { accountNonce?: unknown };
    try {
      info = await withTimeout(client.getAccountInfo(sender), timeoutMs);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/NOT_FOUND|not found|does not exist/i.test(msg)) {
        throw new Error(`nonce provider: sender account not found on Testnet: ${senderAddress}`);
      }
      throw new Error(`nonce provider: account query failed: ${msg}`);
    }
    const nonceRaw = info?.accountNonce;
    // SDK v12: accountNonce is a SequenceNumber object ({ value: bigint }),
    // not a raw bigint/number. Unwrap .value so the typeof check below sees it.
    const nonce = (nonceRaw as { value?: unknown })?.value ?? nonceRaw;
    if (typeof nonce !== 'bigint' && typeof nonce !== 'number') {
      throw new Error('nonce provider: accountNonce is missing from the node response');
    }
    const n = Number(nonce);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(`nonce provider: accountNonce is not a safe non-negative integer: ${String(nonce)}`);
    }
    return n;
  };
}

// ─── builder ───────────────────────────────────────────────────────────────

export interface AgentPaymentIdentity {
  agentId: string;
  /**
   * The presented account: the caller claims to be the wallet's
   * provisioning authorizer. It is NOT a lookup key — the wallet is
   * resolved by agent id and this value must equal the resolved
   * wallet's owner (`owner_mismatch` otherwise). It is also never the
   * payment sender; the sender is the wallet's `accountAddress`.
   */
  ownerWalletAddress: string;
  network: string;
  /** Request context bound into the audit trail (e.g. resource URL). */
  context?: string;
  /**
   * Reservation already made for this payment by the caller (the payment
   * pipeline reserves before signing). Threaded to `signDigest` so the
   * signing-time permission re-check does not count this payment's own
   * capacity twice. Optional; absent when no reservation was made.
   */
  reservationId?: string;
}

export interface AgentPaymentFactoryDeps {
  wallets: AgentWalletSignerPort;
  getNextNonce: AgentNonceProvider;
  /** Clock in milliseconds. Defaults to `Date.now`. Injected for tests. */
  now?: () => number;
  /** Cap on the SDK-recomputed total energy (NRG). Defaults to 100_000. */
  maxTotalEnergy?: bigint;
}

export type AgentPaymentBuildResult =
  | {
      ok: true;
      /** Inner x402 payload body: `{ signedTransaction }` (sponsor slot empty). */
      payload: { signedTransaction: Record<string, unknown> };
      /** SDK-recomputed total energy (NRG) of the signed transaction. */
      energy: bigint;
      /** Hex signing digest the agent signed. */
      digest: string;
      /** The agent wallet's on-chain account (the sender). */
      sender: string;
      walletId: string;
      nonce: number;
      expiry: number;
    }
  | { ok: false; reason: string };

/**
 * Recognise the rich build result of the real agent payment factory
 * (`{ ok, payload, walletId, sender }` / `{ ok: false, reason }`).
 * Anything else is a plain inner payload, used as-is: one-argument
 * factories (structural doubles) return the payload directly and carry
 * no `ok` field. Both payment executors use this one recognition so a
 * factory refusal is never mistaken for a signed payload.
 */
export function asAgentPaymentBuildResult(value: unknown): AgentPaymentBuildResult | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v['ok'] !== 'boolean') return null;
  if (v['ok'] === false) {
    return typeof v['reason'] === 'string' ? (v as unknown as AgentPaymentBuildResult) : null;
  }
  if (v['payload'] === undefined || typeof v['walletId'] !== 'string') return null;
  return v as unknown as AgentPaymentBuildResult;
}

/** The agent payment builder: requirements + agent identity → signed payload (or a named refusal). */
export interface AgentPaymentPayloadFactory {
  (requirements: PaymentRequirements, agent: AgentPaymentIdentity): Promise<AgentPaymentBuildResult>;
  /**
   * Readiness pre-check bound to the same wallet port the builder uses.
   * Resolves the wallet for the agent identity and returns its payment
   * readiness, or null when no wallet exists for the agent. The executors
   * call this BEFORE any permission check / reservation, so a not-ready
   * wallet never consumes capacity. Absent on hand-built test doubles —
   * the builder's own gate still runs (after the reservation, which is
   * then released on failure). `opts.amountMicroCcd` (the intended
   * payment amount, when the caller knows it) is forwarded so the funded
   * + policy-cap conditions are amount-precise for that exact payment.
   */
  getPaymentReadiness?(
    agent: AgentPaymentIdentity,
    opts?: { amountMicroCcd?: bigint | string | number },
  ): Promise<PaymentReadiness | null>;
}

/** Bind the builder to its dependencies. The returned factory never throws for a refused payment. */
export function createAgentPaymentPayloadFactory(deps: AgentPaymentFactoryDeps): AgentPaymentPayloadFactory {
  const factory = ((requirements: PaymentRequirements, agent: AgentPaymentIdentity) =>
    buildAgentPaymentPayload(requirements, agent, deps)) as AgentPaymentPayloadFactory;
  factory.getPaymentReadiness = async (agent, opts) => {
    let found: AgentWalletLookup;
    try {
      found = deps.wallets.findWallet(agent.agentId, agent.network);
    } catch {
      return notReadyReadiness(['readiness_unavailable'], null);
    }
    // No wallet → null (the caller reports `wallet_not_found`). An
    // ambiguous mapping has no single wallet to assess → not ready.
    if (!found.ok) {
      return found.reason === 'ambiguous_wallet' ? notReadyReadiness(['readiness_unavailable'], null) : null;
    }
    const wallet = found.wallet;
    const portReadiness = deps.wallets.getPaymentReadiness;
    if (typeof portReadiness !== 'function') {
      return notReadyReadiness(['readiness_unavailable'], wallet.accountAddress);
    }
    try {
      return await portReadiness(wallet.walletId, opts);
    } catch {
      return notReadyReadiness(['readiness_unavailable'], wallet.accountAddress);
    }
  };
  return factory;
}

// ─── validation helpers ────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    AccountAddress.fromBase58(value);
    return true;
  } catch {
    return false;
  }
}

function normalizeHash(h: unknown): string | null {
  if (!h) return null;
  const s = typeof h === 'string' ? h : String((h as { toString(): string }).toString?.() ?? '');
  if (!s) return null;
  return s.replace(/^0x/, '').toLowerCase();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DEADLINE_EXCEEDED: client timeout')), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Unwrap the SDK's `Energy` value to a plain bigint (NRG). Mirrors
 * `localSenderSigning.ts:energyToBigint` — the SDK returns an `Energy` class
 * instance (`.value` is the bigint); a plain bigint or number is accepted too.
 */
function energyToBigint(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  if (value && typeof value === 'object') {
    const v = (value as { value?: unknown }).value;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string' || typeof v === 'number') {
      try {
        return BigInt(v);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Validate an x402 requirement for an agent payment. Returns an error reason,
 * or null when the requirement may be built. Pure function — no signing, no I/O.
 *
 * Besides the structural checks, the single-payment ceiling applies: an
 * amount above the ceiling is refused here, before any wallet lookup,
 * nonce fetch, or signing. `ceiling` overrides the operator-configured
 * value (tests pass it explicitly); otherwise the configured ceiling is
 * resolved on every call. A malformed ceiling configuration refuses the
 * payment instead of paying under a misread limit.
 */
export function validateAgentRequirement(
  requirements: unknown,
  agentNetwork: string,
  ceiling?: bigint,
): string | null {
  if (!isPlainObject(requirements)) return 'malformed_requirement';
  if (requirements['scheme'] !== 'exact') return 'wrong_scheme';
  if (typeof requirements['network'] !== 'string') return 'wrong_network';
  if (requirements['network'] !== CCD_TESTNET_CAIP2) return 'wrong_network';
  if (agentNetwork !== CCD_TESTNET_CAIP2) return 'wrong_network';
  if (agentNetwork !== requirements['network']) return 'wrong_network';
  if (requirements['asset'] !== 'CCD') return 'wrong_asset';
  const amount = requirements['amount'];
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return 'invalid_amount';
  try {
    if (BigInt(amount) <= 0n) return 'invalid_amount';
  } catch {
    return 'invalid_amount';
  }
  let effectiveCeiling: bigint;
  try {
    effectiveCeiling = ceiling ?? resolveMaxSinglePaymentMicroCcd();
  } catch {
    return 'amount_ceiling_misconfigured';
  }
  if (exceedsSinglePaymentCeiling(amount, effectiveCeiling)) return 'amount_ceiling_exceeded';
  if (!isValidAddress(requirements['payTo'])) return 'invalid_payto';
  const timeout = requirements['maxTimeoutSeconds'];
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
    return 'invalid_timeout';
  }
  const extra = requirements['extra'];
  const feePayer = isPlainObject(extra) ? extra['feePayer'] : undefined;
  if (!isValidAddress(feePayer)) return 'missing_fee_payer';
  if (feePayer === requirements['payTo']) return 'sponsor_is_recipient';
  return null;
}

// ─── the builder ───────────────────────────────────────────────────────────

export interface UnsignedAgentPayment {
  /** The unsigned V1 sponsored transaction JSON (sponsor slot empty, sender slot empty). */
  txJson: Record<string, unknown>;
  /** Hex signing digest the agent signs (the pre-finalized digest). */
  digest: string;
  /** SDK-recomputed total energy (NRG) of the transaction. */
  energy: bigint;
  /** Node-supplied sender account nonce. */
  nonce: number;
  /** Unix-seconds expiry of the transaction. */
  expiry: number;
  /** The agent wallet's on-chain account (the sender). */
  sender: string;
  walletId: string;
}

export type UnsignedAgentPaymentResult =
  | ({ ok: true } & UnsignedAgentPayment)
  | { ok: false; reason: string };

/**
 * Build the unsigned V1 sponsored transaction for an exact x402 requirement,
 * with the dedicated agent wallet as sender — steps 1–5 of
 * `buildAgentPaymentPayload`, without step 6 (signing). Nothing is signed
 * here: the caller signs the returned digest through its own approval
 * path (the embedded-wallet approval page) and assembles the signed
 * transaction from the same `txJson`. The digest commits to the exact
 * transaction being signed, so a signature produced for this digest is
 * the signature the facilitator's sender verifier checks.
 *
 * Order (fail-closed at every step, no nonce is fetched for a refused payment):
 *   1. requirement validation (scheme/network/asset/amount/payTo/timeout/feePayer)
 *   2. agent wallet resolution + funding/lifecycle gates
 *   2b. payment-readiness gate: the 10-condition
 *       `getPaymentReadiness` result must be `ready` — BEFORE any nonce
 *       fetch or transaction build. The intended amount is passed
 *       through, so funded + policy caps are amount-precise.
 *   3. nonce fetch from the node (a failure fails closed, never a guessed nonce)
 *   4. transaction construction + `validateSenderTransaction` (same checks as the
 *      local sender signer: identity, C_t, nonce, expiry, sponsor, empty slots)
 *   5. digest + total-energy computation with the same SDK calls
 *      `localSenderSigning.ts` uses (`signableFromJSON` → `preFinalized` →
 *      `AccountTransactionV1.signDigest`; `getEnergyCost`)
 *
 * Returns `{ ok: false, reason }` on any refusal. Never throws for a refused
 * payment.
 */
export async function buildUnsignedAgentPayment(
  requirements: PaymentRequirements,
  agent: AgentPaymentIdentity,
  deps: AgentPaymentFactoryDeps,
): Promise<UnsignedAgentPaymentResult> {
  // 1. requirement validation
  const invalidReq = validateAgentRequirement(requirements, agent.network);
  if (invalidReq !== null) return { ok: false, reason: invalidReq };
  const req = requirements as unknown as Record<string, unknown>;
  const payTo = req['payTo'] as string;
  const amount = req['amount'] as string;
  const maxTimeoutSeconds = req['maxTimeoutSeconds'] as number;
  const feePayer = (req['extra'] as Record<string, unknown>)['feePayer'] as string;

  // 2. agent wallet resolution + funding/lifecycle gates. The wallet is
  // resolved by agent id alone; the presented account is then validated
  // against the resolved wallet's owner — the pairing's challenge signer
  // and the provisioning authorizer are different roles and must never
  // be equated. A presenter who is not the authorizer fails closed here,
  // before any nonce fetch, transaction build, or signing.
  let found: AgentWalletLookup;
  try {
    found = deps.wallets.findWallet(agent.agentId, agent.network);
  } catch (e) {
    return { ok: false, reason: `wallet_lookup_failed: ${(e as Error)?.message ?? e}` };
  }
  if (!found.ok) return { ok: false, reason: found.reason };
  const wallet = found.wallet;
  if (wallet.ownerWalletAddress !== agent.ownerWalletAddress) {
    return { ok: false, reason: 'owner_mismatch' };
  }
  if (wallet.accountAddress === null) return { ok: false, reason: 'wallet_not_funded' };
  if (wallet.status === 'revoked') return { ok: false, reason: 'wallet_revoked' };
  if (wallet.status === 'paused') return { ok: false, reason: 'wallet_paused' };
  if (wallet.status === 'recovery_required') return { ok: false, reason: 'wallet_recovery_required' };
  if (wallet.fundingStatus !== undefined && wallet.fundingStatus !== 'funded') {
    return { ok: false, reason: 'wallet_not_funded' };
  }
  const sender = wallet.accountAddress;
  if (feePayer === sender) return { ok: false, reason: 'sponsor_is_sender' };

  // 2b. payment-readiness gate — AFTER the wallet gates, BEFORE any nonce
  // fetch, transaction build, or signing. A not-ready wallet does no work:
  // no node call, no digest, no signature. A missing readiness provider or
  // a throwing provider fails closed, never silently ready. The intended
  // amount is passed through, so the funded + policy-cap conditions are
  // evaluated for THIS payment (a balance that covers 1 µCCD but not 2
  // refuses a 2 µCCD payment here, not only at the permission check).
  const portReadiness = deps.wallets.getPaymentReadiness;
  if (typeof portReadiness !== 'function') {
    return { ok: false, reason: 'wallet_not_payment_ready: readiness_unavailable' };
  }
  let readiness: PaymentReadiness;
  try {
    readiness = await portReadiness(wallet.walletId, { amountMicroCcd: amount });
  } catch {
    return { ok: false, reason: 'wallet_not_payment_ready: readiness_unavailable' };
  }
  if (!readiness.ready) {
    return { ok: false, reason: paymentReadinessReason(readiness.missing) };
  }

  // 3. nonce from the node — never invented
  let nonce: number;
  try {
    nonce = await deps.getNextNonce(sender);
  } catch (e) {
    return { ok: false, reason: `nonce_unavailable: ${(e as Error)?.message ?? e}` };
  }
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    return { ok: false, reason: 'nonce_unavailable: nonce is not a safe non-negative integer' };
  }

  // 4. transaction construction + validation (same checks as local sender signing)
  const nowSec = Math.floor((deps.now ?? Date.now)() / 1000);
  // Expiry is the requirement's timeout, capped at the 600s rule-7 window so
  // the built transaction is always preflight-valid at the provider.
  const expiry = nowSec + Math.min(maxTimeoutSeconds, MAX_EXPIRY_OFFSET_SECONDS);
  const txJson = {
    version: 1,
    header: {
      sender,
      nonce,
      expiry,
      // C_t (the transaction-specific base cost), NOT the total energy.
      executionEnergyAmount: Number(SIMPLE_TRANSFER_BASE_COST),
      numSignatures: 1,
      sponsor: { account: feePayer, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: payTo, amount },
    signatures: { sender: {}, sponsor: {} },
  };
  const maxEnergy = deps.maxTotalEnergy ?? DEFAULT_MAX_TOTAL_ENERGY;
  const invalidTx = validateSenderTransaction(txJson, {
    expectedSender: sender,
    maxTotalEnergy: maxEnergy,
    now: deps.now,
  });
  if (invalidTx !== null) {
    return { ok: false, reason: `invalid_transaction: ${invalidTx}` };
  }

  // 5. digest + total energy, with the same SDK calls localSenderSigning uses.
  // The digest commits to the pre-finalized transaction (recomputed energy
  // included) — exactly the digest the facilitator's sender verifier checks.
  let signable: ReturnType<typeof Transaction.signableFromJSON>;
  try {
    signable = Transaction.signableFromJSON(txJson as never);
  } catch (e) {
    return { ok: false, reason: `invalid_transaction: malformed transaction: ${(e as Error)?.message ?? e}` };
  }
  let energy: bigint;
  try {
    const rawEnergy = Transaction.getEnergyCost(signable as never);
    const unwrapped = energyToBigint(rawEnergy);
    if (unwrapped === null) throw new Error('recomputed energy is not a readable energy value');
    energy = unwrapped;
  } catch (e) {
    return { ok: false, reason: `invalid_transaction: cannot compute energy: ${(e as Error)?.message ?? e}` };
  }
  if (energy <= 0n) return { ok: false, reason: 'invalid_transaction: recomputed energy is not positive' };
  if (energy > maxEnergy) {
    return { ok: false, reason: `invalid_transaction: recomputed energy ${energy} exceeds cap ${maxEnergy}` };
  }
  let digestHex: string;
  try {
    const unsigned = Transaction.preFinalized(signable as never);
    digestHex = Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
  } catch (e) {
    return { ok: false, reason: `invalid_transaction: cannot compute signing digest: ${(e as Error)?.message ?? e}` };
  }

  return {
    ok: true,
    txJson,
    digest: digestHex,
    energy,
    nonce,
    expiry,
    sender,
    walletId: wallet.walletId,
  };
}

/**
 * Build and sign a V1 sponsored transaction for an exact x402 requirement,
 * with the dedicated agent wallet as sender.
 *
 * This is `buildUnsignedAgentPayment` (steps 1–5: requirement, wallet,
 * readiness, nonce, transaction, digest, energy) plus step 6: sender-part
 * signing through `wallets.signDigest` (which runs its own binding +
 * permission checks; the caller's permission gate must already have run
 * before this builder is called). Returns `{ ok: false, reason }` on any
 * refusal. Never throws for a refused payment.
 */
export async function buildAgentPaymentPayload(
  requirements: PaymentRequirements,
  agent: AgentPaymentIdentity,
  deps: AgentPaymentFactoryDeps,
): Promise<AgentPaymentBuildResult> {
  const unsigned = await buildUnsignedAgentPayment(requirements, agent, deps);
  if (!unsigned.ok) return unsigned;
  const { txJson, digest: digestHex, energy, nonce, expiry, sender } = unsigned;
  const req = requirements as unknown as Record<string, unknown>;
  const payTo = req['payTo'] as string;
  const amount = req['amount'] as string;

  // 6. sender-part signing only, through the agent wallet's signDigest boundary.
  // signDigest runs its own binding + permission checks; the caller's permission
  // gate (pipeline) must already have run before this builder is called.
  let signed: { ok: true; signature: { 0: { 0: string } }; publicKeyHex: string } | { ok: false; reason: string };
  try {
    signed = deps.wallets.signDigest({
      walletId: unsigned.walletId,
      agentId: agent.agentId,
      ownerWalletAddress: agent.ownerWalletAddress,
      network: agent.network,
      digest: Uint8Array.from(Buffer.from(digestHex, 'hex')),
      transaction: txJson,
      reservationId: agent.reservationId,
      params: { recipient: payTo, amountMicroCcd: amount, context: agent.context ?? '' },
    });
  } catch (e) {
    return { ok: false, reason: `signing_failed: ${(e as Error)?.message ?? e}` };
  }
  if (!signed.ok) return { ok: false, reason: signed.reason };

  // Assemble the signed JSON: sender signature filled, sponsor slot empty.
  const signedTransaction: Record<string, unknown> = {
    ...txJson,
    signatures: { sender: signed.signature, sponsor: {} },
  };
  return {
    ok: true,
    payload: { signedTransaction },
    energy,
    digest: digestHex,
    sender,
    walletId: unsigned.walletId,
    nonce,
    expiry,
  };
}
