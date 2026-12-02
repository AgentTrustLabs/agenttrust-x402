/**
 * Chain-backed recovery execution.
 *
 * Connects the recovery state machine (`recoveryModel.ts`, PR #27) to real
 * Concordium operations. The state machine records *what* must happen and in
 * which order; this module performs the operations and proves each step from
 * an independent chain read — it never accepts a caller-supplied claim as
 * evidence.
 *
 * Testnet only. No signing key is held here: the caller supplies a signer
 * adapter per operation, and the executor verifies — before any broadcast —
 * that the adapter signs as the credential the operation requires, with the
 * key the chain currently carries for that credential, and that the produced
 * signature is valid for the digest. A wrong signer, a stale key, or an
 * invalid signature is refused locally; nothing is submitted.
 *
 * Operation status taxonomy (one meaning each, never conflated):
 *
 *   - `submitted` — the node accepted the transaction and returned a hash.
 *   - `included` — the node reports the transaction received or committed:
 *     in a block, not yet finalized. Known, not final.
 *   - `finalized` — the node reports the transaction finalized with a
 *     success outcome.
 *   - `verified` — finalized AND the expected on-chain postcondition was
 *     observed by an independent read (balance, threshold, credential
 *     keys). Only this status may record a `*_verified` step.
 *   - `failed` — the transaction finalized as rejected, the node
 *     definitively refused it, or the observed postcondition contradicts
 *     the operation. Terminal: the attempt is dead.
 *   - `unknown` — the outcome was not learned (transport threw, the call
 *     timed out, the reply was malformed, the returned hash did not match
 *     the locally computed hash). UNKNOWN IS NEVER SUCCESS. While an
 *     outcome is unknown, only the *identical* signed transaction may be
 *     resubmitted (the node deduplicates by hash); a fresh transaction
 *     with a fresh nonce is built only after the previous attempt is
 *     proven dead — finalized as failed, or the account nonce has advanced
 *     past it. See `RecoveryExecutor.reconcile`.
 *
 * What this module does NOT do: it never calls the incident store and
 * never records steps (the caller sequences `recordIncidentStep` with the
 * evidence returned here); it never provisions, pauses, revokes, or
 * re-provisions a wallet; it never touches a production database, service,
 * or wallet; it never broadcasts without an explicit caller-supplied
 * signer and submitter — with mock adapters, nothing reaches a chain.
 *
 * Chain evidence the executor produces is shaped exactly for
 * `AgenticWalletManager.recordIncidentStep` (`checkIncidentStepEvidence`):
 * step evidence is string-valued, carries the transaction hash, and names
 * the observed postcondition — never a private key.
 */

import { createPublicKey, verify as edVerify } from 'node:crypto';
import {
  AccountAddress,
  AccountTransactionV0,
  CcdAmount,
  Energy,
  Payload,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import {
  buildCredentialKeyRotation,
  buildCredentialUpdate,
  type CredentialKeyRotationBuild,
  type CredentialUpdateBuild,
} from './agentCredentialDeployment.js';
import type { CredentialDeploymentInfo } from '@concordium/web-sdk';

// ─── chain identity (Testnet only) ──────────────────────────────────────────

/** Concordium Testnet, CAIP-2. Must match `agentCredentialDeployment.ts`. */
export const RECOVERY_TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
/** Testnet genesis hash. Must match `agentCredentialDeployment.ts`. */
export const RECOVERY_TESTNET_GENESIS_HASH =
  '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

/** Transaction-specific base cost C_t for a plain CCD transfer (Concordium `Cost.hs`; same value as `localSenderSigning.ts`). */
export const SIMPLE_TRANSFER_BASE_COST_NRG = 300n;
/**
 * Estimated fee, microCCD per NRG. Same value as the facilitator's
 * `ESTIMATED_SPONSOR_FEE_MICROCCD_PER_NRG` (measured Testnet rate
 * ~7939.534, rounded up). The rate is EUR-denominated and drifts with
 * the CCD/EUR exchange rate set by chain updates — the SDK exposes no
 * rate API, so this is an ESTIMATE, never a guaranteed maximum. The
 * drain loop and the containment fee gate treat it as an estimate: a
 * misestimate costs at most one retry, never a false success.
 */
export const ESTIMATED_FEE_MICROCCD_PER_NRG = 8000n;
/** Policy cap on the TOTAL energy (base + 1 signature) of a recovery transaction (NRG). Mirrors the credential-update cap. */
export const MAX_RECOVERY_ENERGY_NRG = 100_000n;
/** Longest a transaction expiry may sit in the future (seconds). Mirrors the credential-update builders. */
export const MAX_EXPIRY_LEAD_SECONDS = 86_400;
/** Default drain attempts (fresh build + fresh chain read each). Budget: one insufficient-funds rejection + one transfer + one exact-fee sweep + one margin. */
export const DEFAULT_MAX_DRAIN_ATTEMPTS = 4;
/** Default poll interval while waiting for finalization (ms). */
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
/** Default time to wait for finalization before reporting the outcome as not-yet-finalized (ms). */
export const DEFAULT_FINALIZATION_TIMEOUT_MS = 120_000;
/** Default time to wait for a submission reply before treating the outcome as unknown (ms). */
export const DEFAULT_SUBMISSION_TIMEOUT_MS = 30_000;
/** Default transaction expiry window (seconds from now). */
export const DEFAULT_EXPIRY_SECONDS = 600;

// ─── taxonomy ───────────────────────────────────────────────────────────────

/** The six operation outcomes. `unknown` is never success. */
export type ChainOperationStatus = 'submitted' | 'included' | 'finalized' | 'verified' | 'failed' | 'unknown';

/** The three operations this layer executes. */
export type RecoveryOperationKind = 'rotate_credential_keys' | 'transfer' | 'update_credentials';

/** Node kind strings, as the chain reports them (`transactionType` in a block-item summary). */
export const CHAIN_KIND_STRINGS: Record<RecoveryOperationKind, string> = {
  rotate_credential_keys: 'updateCredentialKeys',
  transfer: 'transfer',
  update_credentials: 'updateCredentials',
};

// ─── injected chain ports (no concrete node client in this module) ──────────

/** Read-only chain access. The caller injects the real gRPC client or a test double. */
export interface RecoveryChainReader {
  getConsensusStatus(): Promise<unknown>;
  getAccountInfo(address: string): Promise<unknown>;
  getBlockItemStatus(txHash: string): Promise<unknown>;
}

/** Write access: submit one finalized V0 transaction, return the node's transaction hash. */
export interface RecoveryChainSubmitter {
  sendTransaction(finalizedTransaction: unknown): Promise<unknown>;
}

/**
 * A signing boundary for ONE credential. The executor verifies the
 * adapter claims the credential the operation requires, that its key is
 * the key the chain currently carries for that credential, and that the
 * signature it produces verifies for the digest — before any broadcast.
 */
export interface RecoverySigner {
  /** Credential index this signer signs as. */
  credentialIndex: number;
  /** Public key (64 hex) this signer signs with. */
  publicKeyHex: string;
  /** Sign a 64-hex digest; returns the 128-hex ed25519 signature. */
  signDigest(digestHex: string): Promise<string>;
}

// ─── account snapshot (normalized chain read) ───────────────────────────────

export interface AccountCredentialSnapshot {
  index: number;
  /** 96-hex credential id, or null when the chain reply carries no readable id for this credential. */
  credId: string | null;
  /** Public keys (lower-case 64 hex), in key-index order. */
  publicKeys: string[];
}

export interface AccountSnapshot {
  address: string;
  balanceMicroCcd: bigint;
  threshold: number;
  /** Next nonce for the account, from the chain read. */
  nonce: bigint;
  credentials: AccountCredentialSnapshot[];
}

// ─── small helpers ──────────────────────────────────────────────────────────

const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX128 = /^[0-9a-fA-F]{128}$/;
const HEX96 = /^[0-9a-fA-F]{96}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isHex(v: unknown, len: number): v is string {
  return typeof v === 'string' && v.length === len && /^[0-9a-fA-F]+$/.test(v);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Verify an ed25519 signature for a digest against a 64-hex public key (node:crypto). Never throws. */
export function verifyEd25519Signature(digestHex: string, signatureHex: string, publicKeyHex: string): boolean {
  try {
    if (!isHex(digestHex, 64) || !isHex(signatureHex, 128) || !isHex(publicKeyHex, 64)) return false;
    const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const keyObject = createPublicKey({
      key: Buffer.concat([derPrefix, Buffer.from(publicKeyHex, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return edVerify(null, Buffer.from(digestHex, 'hex'), keyObject, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

/** Normalize a node-returned transaction hash (TransactionHash.Type, Uint8Array, or hex string) to lower-case 64 hex, or null. */
export function normalizeTxHash(value: unknown): string | null {
  if (typeof value === 'string') {
    return HEX64.test(value) ? value.toLowerCase() : null;
  }
  if (value instanceof Uint8Array) {
    if (value.length !== 32) return null;
    return Buffer.from(value).toString('hex');
  }
  if (value !== null && typeof value === 'object') {
    const o = value as { toHexString?: unknown; toString?: unknown };
    if (typeof o.toHexString === 'function') {
      const s = String((o as { toHexString: () => string }).toHexString());
      return HEX64.test(s) ? s.toLowerCase() : null;
    }
    if (typeof o.toString === 'function') {
      const s = String(value);
      return HEX64.test(s) ? s.toLowerCase() : null;
    }
  }
  return null;
}

/**
 * Read a microCCD amount from a chain-shaped value (CcdAmount: bigint,
 * `{ microCcdAmount }`, `{ value }`, `toMicroCcd()`, digits string, or
 * safe integer). Mirrors the amount reader in
 * `concordiumChainVerifier.ts`. Returns null when uninterpretable.
 */
export function readMicroCcdAmount(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string') return /^\d+$/.test(value) ? BigInt(value) : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'object') {
    const o = value as { microCcdAmount?: unknown; value?: unknown; toMicroCcd?: unknown };
    if (o.microCcdAmount !== undefined && o.microCcdAmount !== null) {
      const r = readMicroCcdAmount(o.microCcdAmount);
      if (r !== null) return r;
    }
    if (o.value !== undefined && o.value !== null) {
      const r = readMicroCcdAmount(o.value);
      if (r !== null) return r;
    }
    if (typeof o.toMicroCcd === 'function') {
      try {
        return readMicroCcdAmount((o as { toMicroCcd: () => unknown }).toMicroCcd());
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Read a chain nonce (SequenceNumber `{ value }`, bigint, safe integer, or digits string). Null when uninterpretable. */
export function readNonce(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (isPlainObject(value)) return readNonce(value['value']);
  return null;
}

function validateNetwork(network: unknown, genesisHash: unknown): string | null {
  if (network !== RECOVERY_TESTNET_CAIP2) return 'network_mismatch';
  if (typeof genesisHash !== 'string' || genesisHash.toLowerCase() !== RECOVERY_TESTNET_GENESIS_HASH) {
    return 'genesis_mismatch';
  }
  return null;
}

function validateExpiry(expiryEpochSeconds: unknown, nowSec: number): string | null {
  if (typeof expiryEpochSeconds !== 'number' || !Number.isInteger(expiryEpochSeconds)) return 'expiry_invalid';
  if (expiryEpochSeconds <= nowSec) return 'expiry_in_past';
  if (expiryEpochSeconds > nowSec + MAX_EXPIRY_LEAD_SECONDS) return 'expiry_too_far';
  return null;
}

function asBigint(value: unknown): bigint | null {
  try {
    const v = typeof value === 'bigint' ? value : BigInt(value as number | string);
    return v;
  } catch {
    return null;
  }
}

// ─── drain transfer builder (pure: no chain, no signing) ────────────────────

export type DrainBuildFailureReason =
  | 'account_address_invalid'
  | 'recipient_invalid'
  | 'recipient_is_sender'
  | 'amount_invalid'
  | 'amount_zero'
  | 'nonce_invalid'
  | 'expiry_invalid'
  | 'expiry_in_past'
  | 'expiry_too_far'
  | 'network_mismatch'
  | 'genesis_mismatch'
  | 'energy_exceeds_cap'
  | 'transfer_build_failed';

export interface DrainTransferInput {
  /** Base58 address of the account being drained. */
  accountAddress: string;
  /** Owner-controlled safe address receiving the drain. Must differ from the sender. */
  recipientAddress: string;
  /** Amount to transfer, in microCCD. Must be > 0 and leave the fee behind — the caller computes it from a fresh balance read. */
  amountMicroCcd: bigint;
  /** Chain context: nonce + expiry, from a fresh chain read. */
  chain: { nonce: bigint; expiryEpochSeconds: number };
  network: string;
  genesisHash: string;
  /** Optional cap (NRG) on the TOTAL energy. Defaults to `MAX_RECOVERY_ENERGY_NRG`. */
  maxEnergyNRG?: bigint | number;
  now?: () => number;
}

export interface DrainTransferBuild {
  operation: 'transfer';
  accountAddress: string;
  recipientAddress: string;
  amountMicroCcd: bigint;
  nonce: bigint;
  expiryEpochSeconds: number;
  /** Any threshold-meeting credential may sign a transfer; the executor still requires the recovery credential. */
  signingCredentialIndex: null;
  baseEnergyNRG: bigint;
  totalEnergyNRG: bigint;
  signDigestHex: string;
  signableJson: unknown;
  serializedPayloadHex: string;
}

export type DrainTransferResult =
  | { ok: true; build: DrainTransferBuild }
  | { ok: false; reason: DrainBuildFailureReason; detail?: string };

/**
 * Build an unsigned plain-CCD Transfer that drains an account — the
 * on-chain half of the containment drain stage. Same shape and rules as
 * the credential-update builders: Testnet only, unsigned, no sponsor,
 * plain V0 paid by the account itself. The amount is caller-supplied
 * (the executor computes it from a fresh balance read minus a fee
 * reserve); this builder never reads a balance and never guesses one.
 *
 * Refuses: a bad account or recipient address, the recipient equal to
 * the sender, a non-positive amount, a bad nonce/expiry/energy, or a
 * network/genesis mismatch.
 */
export function buildDrainTransfer(input: DrainTransferInput): DrainTransferResult {
  try {
    const networkError = validateNetwork(input.network, input.genesisHash);
    if (networkError) return { ok: false, reason: networkError as DrainBuildFailureReason };
    try {
      AccountAddress.fromBase58(input.accountAddress);
    } catch {
      return { ok: false, reason: 'account_address_invalid' };
    }
    try {
      AccountAddress.fromBase58(input.recipientAddress);
    } catch {
      return { ok: false, reason: 'recipient_invalid' };
    }
    if (input.recipientAddress === input.accountAddress) {
      return { ok: false, reason: 'recipient_is_sender' };
    }
    const amount = asBigint(input.amountMicroCcd);
    if (amount === null) return { ok: false, reason: 'amount_invalid' };
    if (amount <= 0n) return { ok: false, reason: 'amount_zero' };
    const nonce = asBigint(input.chain?.nonce);
    if (nonce === null || nonce < 0n) return { ok: false, reason: 'nonce_invalid' };
    const nowSec = Math.floor((input.now ?? (() => Date.now()))() / 1000);
    const expiryError = validateExpiry(input.chain?.expiryEpochSeconds, nowSec);
    if (expiryError) return { ok: false, reason: expiryError as DrainBuildFailureReason };
    const maxEnergy = asBigint(input.maxEnergyNRG ?? MAX_RECOVERY_ENERGY_NRG);
    if (maxEnergy === null || maxEnergy <= 0n || maxEnergy > MAX_RECOVERY_ENERGY_NRG) {
      return { ok: false, reason: 'energy_exceeds_cap' };
    }
    const payload = Payload.transfer({
      toAddress: AccountAddress.fromBase58(input.recipientAddress),
      amount: CcdAmount.fromMicroCcd(amount),
    });
    const signable = new Transaction.Builder({ executionEnergyAmount: Energy.create(SIMPLE_TRANSFER_BASE_COST_NRG) }, payload)
      .addMetadata({
        sender: AccountAddress.fromBase58(input.accountAddress),
        nonce: SequenceNumber.create(nonce),
        expiry: TransactionExpiry.fromEpochSeconds(input.chain.expiryEpochSeconds),
      })
      .build();
    const totalEnergy = Transaction.getEnergyCost(signable as never).value;
    if (totalEnergy > maxEnergy) return { ok: false, reason: 'energy_exceeds_cap' };
    const unsigned = Transaction.preFinalized(signable) as unknown as AccountTransactionV0.Unsigned;
    const digest = AccountTransactionV0.signDigest(unsigned);
    return {
      ok: true,
      build: {
        operation: 'transfer',
        accountAddress: input.accountAddress,
        recipientAddress: input.recipientAddress,
        amountMicroCcd: amount,
        nonce,
        expiryEpochSeconds: input.chain.expiryEpochSeconds,
        signingCredentialIndex: null,
        baseEnergyNRG: SIMPLE_TRANSFER_BASE_COST_NRG,
        totalEnergyNRG: totalEnergy,
        signDigestHex: Buffer.from(digest).toString('hex'),
        signableJson: Transaction.toJSON(signable),
        serializedPayloadHex: Buffer.from(Payload.serialize(payload)).toString('hex'),
      },
    };
  } catch (e) {
    return { ok: false, reason: 'transfer_build_failed', detail: (e as Error)?.message ?? String(e) };
  }
}

// ─── block-item status taxonomy ─────────────────────────────────────────────

/**
 * Map a `getBlockItemStatus` reply to the operation taxonomy.
 * `received` / `committed` are `pending` (known, not final). `finalized`
 * with a success outcome is `finalized`; finalized as rejected is
 * `failed`. Anything else — an unknown status string, a malformed reply,
 * an RPC throw — is `unknown`. Mirrors `confirmStep1Attempt`
 * (`agentProvisioning.ts`): forward-compatible summaries are never
 * treated as a definitive failure.
 */
export type BlockItemOutcome = 'pending' | 'finalized' | 'failed' | 'unknown';

export function classifyBlockItemStatus(status: unknown): { outcome: BlockItemOutcome; reason?: string; detail: string } {
  if (status === null || status === undefined) {
    return { outcome: 'unknown', reason: 'status_unavailable', detail: 'getBlockItemStatus returned no status' };
  }
  if (!isPlainObject(status)) {
    return { outcome: 'unknown', reason: 'ambiguous_status', detail: 'getBlockItemStatus returned an uninterpretable value' };
  }
  const state = status['status'];
  if (state === 'received' || state === 'committed') {
    return { outcome: 'pending', detail: `transaction is ${String(state)} — not finalized yet` };
  }
  if (state !== 'finalized') {
    return { outcome: 'unknown', reason: 'ambiguous_status', detail: `getBlockItemStatus returned an unknown status: ${String(state)}` };
  }
  const outcomeBlock = status['outcome'];
  if (!isPlainObject(outcomeBlock)) {
    return { outcome: 'unknown', reason: 'ambiguous_summary', detail: 'transaction finalized but its outcome block is uninterpretable' };
  }
  const summary = outcomeBlock['summary'];
  if (summary === null || summary === undefined || !isPlainObject(summary)) {
    return { outcome: 'unknown', reason: 'ambiguous_summary', detail: 'transaction finalized but its outcome summary is uninterpretable' };
  }
  if (summary['transactionType'] === 'failed' || summary['transactionType'] === 'Failed') {
    const reject = summary['rejectReason'];
    const reasonText = isPlainObject(reject)
      ? typeof reject['tag'] === 'string'
        ? reject['tag']
        : JSON.stringify(reject)
      : String(reject ?? 'unknown');
    return { outcome: 'failed', reason: reasonText.slice(0, 200), detail: `transaction finalized as rejected: ${reasonText}`.slice(0, 300) };
  }
  return { outcome: 'finalized', detail: 'transaction finalized with a success outcome' };
}

// ─── independent chain verification (read-only) ─────────────────────────────

export interface TransactionRead {
  txHash: string;
  status: 'pending' | 'finalized' | 'failed' | 'unknown';
  reason?: string;
  blockHash: string | null;
  /** Sender the node reports for this hash, or null when not reported. */
  sender: string | null;
  /** Transaction kind the node reports (`transfer`, `updateCredentials`, `updateCredentialKeys`), or null when unrecognized. */
  transactionKind: string | null;
  /** Transfer recipient the node reports, when the summary carries one. */
  transferTo: string | null;
  /** Transfer amount in microCCD the node reports, when the summary carries one. */
  transferAmountMicroCcd: string | null;
  /** Rejection reason the node reports for a finalized-failed transaction. */
  rejectReason: string | null;
  detail: string;
}

export interface PostconditionResult {
  verified: boolean;
  reason?: string;
  /** Step evidence, shaped for `recordIncidentStep`. */
  evidence: Record<string, string>;
  detail: string;
}

/**
 * Independent chain verification: every claim is re-read from the node
 * — network identity, account address, transaction hash, payload, and
 * account state. A caller-supplied value is an *expectation to check*,
 * never evidence. All reads are fail-closed: an unavailable node, a
 * malformed reply, or an ambiguous field is `verified: false` / an
 * `unknown` read, never a match.
 */
export class RecoveryChainVerifier {
  private readonly network: string;
  private readonly genesisHash: string;
  private readonly reader: RecoveryChainReader;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private nodeVerified = false;

  constructor(opts: {
    network: string;
    genesisHash: string;
    reader: RecoveryChainReader;
    timeoutMs?: number;
    now?: () => number;
  }) {
    if (opts.network !== RECOVERY_TESTNET_CAIP2 || opts.genesisHash.toLowerCase() !== RECOVERY_TESTNET_GENESIS_HASH) {
      throw new Error('RecoveryChainVerifier is Testnet-only: unknown network or genesis hash');
    }
    this.network = opts.network;
    this.genesisHash = opts.genesisHash.toLowerCase();
    this.reader = opts.reader;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.now = opts.now ?? (() => Date.now());
  }

  getNetwork(): string {
    return this.network;
  }

  /** Verify the node's genesis hash matches the configured network. Fails closed on any error. */
  async verifyNode(): Promise<{ ok: true } | { ok: false; reason: string; detail: string }> {
    let consensus: unknown;
    try {
      consensus = await withTimeout(this.reader.getConsensusStatus(), this.timeoutMs, 'getConsensusStatus');
    } catch (e) {
      return { ok: false, reason: 'node_unavailable', detail: `node unavailable: ${(e as Error)?.message ?? e}` };
    }
    const genesis = normalizeHash((consensus as Record<string, unknown> | null)?.['genesisBlock']);
    if (!genesis) {
      return { ok: false, reason: 'ambiguous_consensus', detail: 'malformed consensus status: no genesisBlock' };
    }
    if (genesis !== this.genesisHash) {
      return { ok: false, reason: 'network_mismatch', detail: `network mismatch: node genesis ${genesis} != configured ${this.genesisHash}` };
    }
    this.nodeVerified = true;
    return { ok: true };
  }

  /**
   * Read an account's on-chain state, normalized. Parsing mirrors
   * `verifyCredentialKey` (`agentCredentialDeployment.ts`) exactly: a
   * null or malformed key entry is ambiguous, never a match and never
   * silently skipped; the returned address must equal the requested one.
   */
  async readAccount(
    address: string,
  ): Promise<{ ok: true; snapshot: AccountSnapshot } | { ok: false; reason: string; detail: string }> {
    if (!this.nodeVerified) {
      const node = await this.verifyNode();
      if (!node.ok) return { ok: false, reason: node.reason, detail: node.detail };
    }
    let info: unknown;
    try {
      info = await withTimeout(this.reader.getAccountInfo(address), this.timeoutMs, 'getAccountInfo');
    } catch {
      return { ok: false, reason: 'account_info_unavailable', detail: `getAccountInfo(${address}) threw — node unreachable` };
    }
    return parseAccountSnapshot(info, address);
  }

  /**
   * Read one transaction's chain status, bound to the hash asked about.
   * When `expected` is given, the sender and kind are checked against
   * it: a finalized transaction from another sender is a definitive
   * `failed` (the node is authoritative about who sent this hash); an
   * unrecognized kind is `unknown` (the kind-string mapping is derived
   * from the SDK's JSON kinds and must be confirmed live — see the
   * acceptance doc — so a mapping surprise is never a success).
   */
  async readTransaction(
    txHash: string,
    expected?: { sender?: string; kind?: RecoveryOperationKind; transferTo?: string; transferAmountMicroCcd?: bigint },
  ): Promise<TransactionRead> {
    const hash = typeof txHash === 'string' ? txHash.toLowerCase() : '';
    const base: TransactionRead = {
      txHash: hash,
      status: 'unknown',
      blockHash: null,
      sender: null,
      transactionKind: null,
      transferTo: null,
      transferAmountMicroCcd: null,
      rejectReason: null,
      detail: '',
    };
    if (!HEX64.test(hash)) {
      return { ...base, reason: 'invalid_hash', detail: 'transaction hash is not 64 hex' };
    }
    if (!this.nodeVerified) {
      const node = await this.verifyNode();
      if (!node.ok) return { ...base, reason: node.reason, detail: node.detail };
    }
    let status: unknown;
    try {
      status = await withTimeout(this.reader.getBlockItemStatus(hash), this.timeoutMs, 'getBlockItemStatus');
    } catch {
      return { ...base, reason: 'status_unavailable', detail: `getBlockItemStatus(${hash}) threw — node unreachable or request failed` };
    }
    const classified = classifyBlockItemStatus(status);
    if (classified.outcome === 'pending') {
      return { ...base, status: 'pending', detail: classified.detail };
    }
    if (classified.outcome === 'unknown') {
      return { ...base, status: 'unknown', reason: classified.reason, detail: classified.detail };
    }
    // Finalized (success or rejected): bind the summary to this hash.
    const outcomeBlock = (status as Record<string, unknown>)['outcome'] as Record<string, unknown>;
    const summary = outcomeBlock['summary'] as Record<string, unknown>;
    const blockHash = normalizeHash(outcomeBlock['blockHash']);
    const summaryHash = normalizeHash(summary['hash']);
    if (summaryHash === null || summaryHash !== hash) {
      return { ...base, status: 'unknown', reason: 'hash_mismatch', blockHash, detail: 'the node summary hash does not match the requested transaction hash' };
    }
    // A block item of another family (e.g. an account creation) is not
    // this transaction, even when its hash collides with the request.
    if (typeof summary['type'] === 'string' && summary['type'] !== 'accountTransaction') {
      return { ...base, status: 'unknown', reason: 'ambiguous_summary', blockHash, detail: `the node summary for ${hash} is a ${String(summary['type'])}, not an account transaction` };
    }
    const sender = readAddressString(summary['sender']);
    const kindRaw = typeof summary['transactionType'] === 'string' ? summary['transactionType'] : null;
    const kind = kindRaw !== null && Object.values(CHAIN_KIND_STRINGS).includes(kindRaw) ? kindRaw : null;
    const transfer = isPlainObject(summary['transfer']) ? (summary['transfer'] as Record<string, unknown>) : null;
    const transferTo = transfer ? readAddressString(transfer['to']) : null;
    const transferAmount = transfer ? readMicroCcdAmount(transfer['amount']) : null;
    const read: TransactionRead = {
      ...base,
      status: classified.outcome === 'failed' ? 'failed' : 'finalized',
      reason: classified.reason,
      blockHash,
      sender,
      transactionKind: kind,
      transferTo,
      transferAmountMicroCcd: transferAmount === null ? null : transferAmount.toString(),
      rejectReason: classified.reason ?? null,
      detail: classified.detail,
    };
    if (classified.outcome === 'failed') return read;
    if (expected?.sender !== undefined && sender !== null && sender !== expected.sender) {
      return { ...read, status: 'failed', reason: 'sender_mismatch', detail: `transaction ${hash} finalized from ${sender}, not the expected ${expected.sender}` };
    }
    if (expected?.kind !== undefined) {
      const expectedKind = CHAIN_KIND_STRINGS[expected.kind];
      if (kind === null) {
        return { ...read, status: 'unknown', reason: 'ambiguous_transaction_kind', detail: `transaction ${hash} finalized with an unrecognized kind ${String(kindRaw)} — outcome not determined` };
      }
      if (kind !== expectedKind) {
        return { ...read, status: 'unknown', reason: 'ambiguous_transaction_kind', detail: `transaction ${hash} finalized as ${kind}, not the expected ${expectedKind}` };
      }
    }
    if (expected?.transferTo !== undefined && transferTo !== null && transferTo !== expected.transferTo) {
      return { ...read, status: 'failed', reason: 'transfer_mismatch', detail: `transaction ${hash} finalized to ${transferTo}, not the expected ${expected.transferTo}` };
    }
    if (expected?.transferAmountMicroCcd !== undefined && transferAmount !== null && transferAmount !== expected.transferAmountMicroCcd) {
      return { ...read, status: 'failed', reason: 'transfer_mismatch', detail: `transaction ${hash} finalized for ${transferAmount} microCCD, not the expected ${expected.transferAmountMicroCcd}` };
    }
    return read;
  }

  /**
   * Rotation postcondition: the credential at `credentialIndex` on the
   * account carries `expectedPublicKeyHex`. Evidence is shaped for the
   * `rotation_verified` step.
   */
  async verifyRotation(args: {
    accountAddress: string;
    credentialIndex: number;
    expectedPublicKeyHex: string;
    txHash: string;
  }): Promise<PostconditionResult> {
    const read = await this.readAccount(args.accountAddress);
    const evidence: Record<string, string> = {
      verified: 'false',
      accountAddress: args.accountAddress,
      credentialIndex: String(args.credentialIndex),
      expectedPublicKeyHex: args.expectedPublicKeyHex.toLowerCase(),
      txHash: args.txHash.toLowerCase(),
    };
    if (!read.ok) {
      return { verified: false, reason: read.reason, evidence, detail: read.detail };
    }
    const cred = read.snapshot.credentials.find((c) => c.index === args.credentialIndex);
    if (!cred) {
      return { verified: false, reason: 'credential_missing', evidence, detail: `credential ${args.credentialIndex} is not on account ${args.accountAddress}` };
    }
    const matches = cred.publicKeys.includes(args.expectedPublicKeyHex.toLowerCase());
    if (!matches) {
      return { verified: false, reason: 'key_mismatch', evidence, detail: `credential ${args.credentialIndex} on chain does not carry the expected key` };
    }
    return { verified: true, evidence: { ...evidence, verified: 'true' }, detail: `credential ${args.credentialIndex} carries the expected key on chain` };
  }

  /**
   * Drain postcondition: the account balance is 0. Evidence is shaped
   * for the `drain_verified` step.
   */
  async verifyDrain(args: { accountAddress: string; txHash: string }): Promise<PostconditionResult> {
    const read = await this.readAccount(args.accountAddress);
    const evidence: Record<string, string> = {
      verified: 'false',
      accountAddress: args.accountAddress,
      balanceMicroCcd: '',
      txHash: args.txHash.toLowerCase(),
    };
    if (!read.ok) {
      return { verified: false, reason: read.reason, evidence, detail: read.detail };
    }
    evidence.balanceMicroCcd = read.snapshot.balanceMicroCcd.toString();
    if (read.snapshot.balanceMicroCcd !== 0n) {
      return { verified: false, reason: 'balance_not_zero', evidence, detail: `account balance is ${read.snapshot.balanceMicroCcd} microCCD, not 0` };
    }
    return { verified: true, evidence: { ...evidence, verified: 'true' }, detail: 'account balance is 0 on chain' };
  }

  /**
   * Containment postcondition: the account threshold and credential
   * count are the expected values and the recovery credential is still
   * present. Evidence is shaped for the `containment_verified` step.
   */
  async verifyContainment(args: {
    accountAddress: string;
    txHash: string;
    expectedThreshold: number;
    expectedCredentialCount: number;
    recoveryCredentialIndex: number;
  }): Promise<PostconditionResult> {
    const read = await this.readAccount(args.accountAddress);
    const evidence: Record<string, string> = {
      verified: 'false',
      accountAddress: args.accountAddress,
      threshold: '',
      credentialCount: '',
      txHash: args.txHash.toLowerCase(),
    };
    if (!read.ok) {
      return { verified: false, reason: read.reason, evidence, detail: read.detail };
    }
    evidence.threshold = String(read.snapshot.threshold);
    evidence.credentialCount = String(read.snapshot.credentials.length);
    if (read.snapshot.threshold !== args.expectedThreshold) {
      return { verified: false, reason: 'threshold_mismatch', evidence, detail: `account threshold is ${read.snapshot.threshold}, not ${args.expectedThreshold}` };
    }
    if (read.snapshot.credentials.length !== args.expectedCredentialCount) {
      return { verified: false, reason: 'credential_count_mismatch', evidence, detail: `account holds ${read.snapshot.credentials.length} credentials, not ${args.expectedCredentialCount}` };
    }
    if (!read.snapshot.credentials.some((c) => c.index === args.recoveryCredentialIndex)) {
      return { verified: false, reason: 'recovery_credential_missing', evidence, detail: `recovery credential ${args.recoveryCredentialIndex} is not on the account` };
    }
    return { verified: true, evidence: { ...evidence, verified: 'true' }, detail: `account threshold is ${args.expectedThreshold} with ${args.expectedCredentialCount} credentials, recovery present` };
  }

  /**
   * Unrecoverable determination: the recovery credential is verifiably
   * no longer on the account. Evidence is shaped for the `unrecoverable`
   * step.
   */
  async verifyRecoveryAbsent(args: { accountAddress: string; recoveryCredentialIndex: number }): Promise<PostconditionResult> {
    const read = await this.readAccount(args.accountAddress);
    const evidence: Record<string, string> = {
      verified: 'false',
      accountAddress: args.accountAddress,
      recoveryCredentialPresent: '',
    };
    if (!read.ok) {
      return { verified: false, reason: read.reason, evidence, detail: read.detail };
    }
    const present = read.snapshot.credentials.some((c) => c.index === args.recoveryCredentialIndex);
    evidence.recoveryCredentialPresent = present ? 'true' : 'false';
    if (present) {
      return { verified: false, reason: 'recovery_credential_present', evidence, detail: `recovery credential ${args.recoveryCredentialIndex} is still on the account` };
    }
    return { verified: true, evidence: { ...evidence, verified: 'true' }, detail: `recovery credential ${args.recoveryCredentialIndex} is no longer on the account` };
  }
}

/** Normalize a hash-like value to lower-case 64 hex, or null. */
function normalizeHash(value: unknown): string | null {
  if (typeof value === 'string') {
    return HEX64.test(value.toLowerCase()) ? value.toLowerCase() : null;
  }
  if (value instanceof Uint8Array) {
    if (value.length !== 32) return null;
    return Buffer.from(value).toString('hex');
  }
  if (value !== null && typeof value === 'object') {
    const o = value as { toHexString?: unknown; toString?: unknown };
    if (typeof o.toHexString === 'function') {
      const s = String((o as { toHexString: () => string }).toHexString());
      return HEX64.test(s.toLowerCase()) ? s.toLowerCase() : null;
    }
    if (typeof o.toString === 'function') {
      const s = String(value);
      return HEX64.test(s.toLowerCase()) ? s.toLowerCase() : null;
    }
  }
  return null;
}

/** Read a base58 address from a chain-shaped value (string, or an AccountAddress object). Null when unreadable. */
function readAddressString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    try {
      const s = AccountAddress.toBase58(value as never);
      return typeof s === 'string' ? s : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse a `getAccountInfo` reply into a normalized snapshot.
 * Fail-closed, mirroring `verifyCredentialKey`: the returned address
 * must equal the requested one, the threshold must be a safe integer
 * ≥ 1, credential indexes must be numeric, and every credential key
 * entry must be a well-formed 64-hex verify key — a null or malformed
 * entry is ambiguous, never a match and never silently skipped.
 */
export function parseAccountSnapshot(
  info: unknown,
  expectedAddress: string,
): { ok: true; snapshot: AccountSnapshot } | { ok: false; reason: string; detail: string } {
  if (!isPlainObject(info)) {
    return { ok: false, reason: 'account_not_found', detail: 'getAccountInfo returned no account' };
  }
  const returnedAddress = readAddressString(info['accountAddress']);
  if (returnedAddress === null) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no readable address' };
  }
  if (returnedAddress !== expectedAddress) {
    return { ok: false, reason: 'account_mismatch', detail: `node returned account ${returnedAddress}, not the requested ${expectedAddress}` };
  }
  const threshold = info['accountThreshold'];
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no valid threshold' };
  }
  const balance = readMicroCcdAmount((info['accountAmount'] as Record<string, unknown> | null)?.['microCcdAmount'] ?? info['accountAmount']);
  if (balance === null) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no readable balance' };
  }
  const nonce = readNonce(info['accountNonce']);
  if (nonce === null) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no readable nonce' };
  }
  const creds = info['accountCredentials'];
  if (!isPlainObject(creds)) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no credential set' };
  }
  const credentials: AccountCredentialSnapshot[] = [];
  for (const key of Object.keys(creds).sort((a, b) => Number(a) - Number(b))) {
    if (!/^\d+$/.test(key)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries a non-numeric credential index' };
    }
    const index = Number(key);
    const cred = (creds as Record<string, unknown>)[key];
    const contents = (cred as { value?: { contents?: Record<string, unknown> } } | null)?.value?.contents;
    if (!isPlainObject(contents)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `credential ${index} has no readable contents` };
    }
    const credIdRaw = contents['credId'] ?? contents['regId'];
    const credId = typeof credIdRaw === 'string' && HEX96.test(credIdRaw) ? credIdRaw.toLowerCase() : null;
    const keys = (contents['credentialPublicKeys'] as { keys?: unknown } | null)?.keys;
    if (!isPlainObject(keys)) {
      return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential ${index} has no readable key set` };
    }
    const publicKeys: string[] = [];
    for (const keyIdx of Object.keys(keys).sort((a, b) => Number(a) - Number(b))) {
      if (!/^\d+$/.test(keyIdx)) {
        return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential ${index} has a non-numeric key index` };
      }
      const entry = (keys as Record<string, unknown>)[keyIdx];
      if (!isPlainObject(entry) || typeof entry['verifyKey'] !== 'string' || !isHex(entry['verifyKey'], 64)) {
        return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential ${index} key ${keyIdx} is malformed` };
      }
      publicKeys.push((entry['verifyKey'] as string).toLowerCase());
    }
    if (publicKeys.length === 0) {
      return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential ${index} has no keys` };
    }
    credentials.push({ index, credId, publicKeys });
  }
  if (credentials.length === 0) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'account info carries no credentials' };
  }
  return { ok: true, snapshot: { address: returnedAddress, balanceMicroCcd: balance, threshold, nonce, credentials } };
}

// ─── executor ───────────────────────────────────────────────────────────────

/**
 * An unsigned build ready to sign and submit: a rotation build, a
 * containment build, or a drain build. `signDigestHex` is what the
 * required signer signs; `signableJson` / `serializedPayloadHex` are
 * the two ways to rebuild the finalized transaction.
 */
export type UnsignedBuild = CredentialKeyRotationBuild | CredentialUpdateBuild | DrainTransferBuild;

export interface SubmittedTransaction {
  /** Locally computed hash (the only hash the executor trusts). */
  txHash: string;
  /** Hash the node returned on submission — must equal `txHash`. */
  nodeReturnedHash: string | null;
  /** Nonce the transaction carries. */
  nonce: bigint;
  /** Signed finalized transaction (the serialized block item) — kept in memory only, for identical-resubmission while the outcome is unknown. Never persisted to the incident store. */
  finalizedBlockItemBytes: Buffer;
  /** Credential index that signed. */
  signingCredentialIndex: number;
}

export interface ExecutorFailure {
  ok: false;
  status: 'failed' | 'unknown';
  reason: string;
  detail: string;
}

export interface ExecutorSuccess {
  ok: true;
  status: 'finalized' | 'verified';
  txHash: string;
  blockHash: string | null;
  /** Step evidence, shaped for `recordIncidentStep`. */
  evidence: Record<string, string>;
  detail: string;
}

export type ExecutorResult = ExecutorSuccess | ExecutorFailure;

export interface RecoveryExecutorOpts {
  network: string;
  genesisHash: string;
  reader: RecoveryChainReader;
  submitter: RecoveryChainSubmitter;
  /** Number of times to poll `getBlockItemStatus` for a submitted transaction. */
  maxPollAttempts?: number;
  pollIntervalMs?: number;
  finalizationTimeoutMs?: number;
  submissionTimeoutMs?: number;
  /** Maximum drain attempts (a fresh build + fresh chain read each). */
  maxDrainAttempts?: number;
  now?: () => number;
}

export class RecoveryExecutor {
  private readonly network: string;
  private readonly genesisHash: string;
  private readonly verifier: RecoveryChainVerifier;
  private readonly submitter: RecoveryChainSubmitter;
  private readonly maxPollAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly finalizationTimeoutMs: number;
  private readonly submissionTimeoutMs: number;
  private readonly maxDrainAttempts: number;
  private readonly now: () => number;

  constructor(opts: RecoveryExecutorOpts) {
    if (opts.network !== RECOVERY_TESTNET_CAIP2 || opts.genesisHash.toLowerCase() !== RECOVERY_TESTNET_GENESIS_HASH) {
      throw new Error('RecoveryExecutor is Testnet-only: unknown network or genesis hash');
    }
    this.network = opts.network;
    this.genesisHash = opts.genesisHash.toLowerCase();
    this.verifier = new RecoveryChainVerifier({
      network: opts.network,
      genesisHash: opts.genesisHash,
      reader: opts.reader,
      now: opts.now,
    });
    this.submitter = opts.submitter;
    this.maxPollAttempts = opts.maxPollAttempts ?? 60;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.finalizationTimeoutMs = opts.finalizationTimeoutMs ?? DEFAULT_FINALIZATION_TIMEOUT_MS;
    this.submissionTimeoutMs = opts.submissionTimeoutMs ?? DEFAULT_SUBMISSION_TIMEOUT_MS;
    this.maxDrainAttempts = opts.maxDrainAttempts ?? DEFAULT_MAX_DRAIN_ATTEMPTS;
    this.now = opts.now ?? (() => Date.now());
  }

  getVerifier(): RecoveryChainVerifier {
    return this.verifier;
  }

  /** Verify the node's genesis hash matches the configured network, fail-closed. */
  verifyNode(): Promise<{ ok: true } | { ok: false; reason: string; detail: string }> {
    return this.verifier.verifyNode();
  }

  /** Read an account's on-chain state, normalized. */
  readAccount(address: string): Promise<{ ok: true; snapshot: AccountSnapshot } | { ok: false; reason: string; detail: string }> {
    return this.verifier.readAccount(address);
  }

  // ── fees ──────────────────────────────────────────────────────────────────

  /** Estimated fee for `energyNRG` total energy, in microCCD. An estimate — the rate drifts with the chain's EUR exchange rate. */
  static estimateFeeMicroCcd(energyNRG: bigint): bigint {
    return energyNRG * ESTIMATED_FEE_MICROCCD_PER_NRG;
  }

  /**
   * Fee reserve for a plain transfer: the estimated fee for the total
   * energy, doubled (the measured rate can drift above the estimate).
   * The caller drains `balance − reserve` and keeps the reserve in the
   * account to pay the drain itself.
   */
  static transferFeeReserveMicroCcd(totalEnergyNRG: bigint): bigint {
    return 2n * RecoveryExecutor.estimateFeeMicroCcd(totalEnergyNRG);
  }

  /** Fee gate for a self-paid credential operation: the balance must cover the estimated fee, or the operation refuses before any signing. */
  static checkFeeCoverage(balanceMicroCcd: bigint, totalEnergyNRG: bigint): { ok: true } | { ok: false; reason: 'insufficient_balance_for_fee'; requiredFeeMicroCcd: string; balanceMicroCcd: string } {
    const required = RecoveryExecutor.estimateFeeMicroCcd(totalEnergyNRG);
    if (balanceMicroCcd < required) {
      return { ok: false, reason: 'insufficient_balance_for_fee', requiredFeeMicroCcd: required.toString(), balanceMicroCcd: balanceMicroCcd.toString() };
    }
    return { ok: true };
  }

  // ── signer / holder-rule enforcement (before any signing) ─────────────────

  /**
   * Check the adapter for an operation against the account's current
   * on-chain state. Fail-closed: the adapter must claim the required
   * credential index, its public key must be the key the chain
   * currently carries for that credential, and the account must hold
   * that credential.
   */
  async checkSigner(
    args: { accountAddress: string; requiredCredentialIndex: number; signer: RecoverySigner },
  ): Promise<{ ok: true } | { ok: false; reason: string; detail: string }> {
    const read = await this.verifier.readAccount(args.accountAddress);
    if (!read.ok) return { ok: false, reason: read.reason, detail: read.detail };
    const cred = read.snapshot.credentials.find((c) => c.index === args.requiredCredentialIndex);
    if (!cred) {
      return { ok: false, reason: 'required_credential_missing', detail: `credential ${args.requiredCredentialIndex} is not on account ${args.accountAddress}` };
    }
    if (args.signer.credentialIndex !== args.requiredCredentialIndex) {
      return { ok: false, reason: 'wrong_signer_credential', detail: `signer claims credential ${args.signer.credentialIndex}; operation requires ${args.requiredCredentialIndex}` };
    }
    if (!isHex(args.signer.publicKeyHex, 64)) {
      return { ok: false, reason: 'signer_key_invalid', detail: 'signer public key is not 64 hex' };
    }
    if (!cred.publicKeys.includes(args.signer.publicKeyHex.toLowerCase())) {
      return { ok: false, reason: 'signer_key_mismatch', detail: `signer key is not the key the chain carries for credential ${args.requiredCredentialIndex}` };
    }
    return { ok: true };
  }

  // ── submit + reconcile ────────────────────────────────────────────────────

  /**
   * Sign an unsigned build with the required signer, verify the
   * signature locally, assemble the finalized transaction, and submit
   * it. The node-returned hash is cross-checked against the locally
   * computed hash (`AccountTransactionV0.getAccountTransactionHash` —
   * NOT `sha256(serializeBlockItem)`, which differs for V0): a mismatch
   * is a hard failure, and the outcome is unknown until a reconciliation
   * proves otherwise.
   *
   * For a rotation build (`operation: 'rotate_credential_keys'`), the
   * signable is rebuilt from `serializedPayloadHex` + header — the
   * SDK's `signableFromJSON` cannot read a type-13 signable back
   * (verified SDK gap). For other builds the signable JSON is used
   * directly.
   */
  async submitOne(args: {
    build: UnsignedBuild;
    signer: RecoverySigner;
    /** The credential that must sign. Defaults to the build's named credential; a drain build names none (any threshold-meeting credential may sign a transfer), so its driver supplies the recovery credential here. */
    requiredCredentialIndex?: number;
  }): Promise<
    | { ok: true; submitted: SubmittedTransaction }
    | { ok: false; status: 'failed' | 'unknown'; reason: string; detail: string }
  > {
    const build = args.build;
    const requiredIndex = args.requiredCredentialIndex ?? build.signingCredentialIndex;
    if (requiredIndex === null || requiredIndex === undefined) {
      return { ok: false, status: 'failed', reason: 'signing_credential_unspecified', detail: 'neither the build nor the caller names the credential that must sign it' };
    }
    const check = await this.checkSigner({
      accountAddress: build.accountAddress,
      requiredCredentialIndex: requiredIndex,
      signer: args.signer,
    });
    if (!check.ok) return { ok: false, status: 'failed', reason: check.reason, detail: check.detail };
    let signed: unknown;
    try {
      signed = await this.assembleSignedTransaction(build, args.signer);
    } catch (e) {
      return { ok: false, status: 'failed', reason: 'signing_failed', detail: `signing or assembly failed: ${(e as Error)?.message ?? e}` };
    }
    const { finalized, localHash } = signed as { finalized: unknown; localHash: string };
    if (!HEX64.test(localHash)) {
      return { ok: false, status: 'unknown', reason: 'ambiguous_hash', detail: 'the locally computed transaction hash is not 64 hex' };
    }
    const finalizedBytes = Transaction.serializeBlockItem(finalized as never);
    const submitted: SubmittedTransaction = {
      txHash: localHash,
      nodeReturnedHash: null,
      nonce: build.nonce,
      finalizedBlockItemBytes: Buffer.from(finalizedBytes),
      signingCredentialIndex: args.signer.credentialIndex,
    };
    let nodeHashRaw: unknown;
    try {
      nodeHashRaw = await withTimeout(this.submitter.sendTransaction(finalized), this.submissionTimeoutMs, 'sendTransaction');
    } catch {
      // The node reply was not learned. The transaction may or may not
      // have been accepted — the outcome is unknown. The caller must
      // reconcile `submitted` (same bytes, same hash) before retrying.
      return { ok: false, status: 'unknown', reason: 'submission_outcome_unknown', detail: 'sendTransaction timed out or threw — the submission outcome is unknown; reconcile before retrying' };
    }
    const nodeHash = normalizeTxHash(nodeHashRaw);
    submitted.nodeReturnedHash = nodeHash;
    if (nodeHash === null) {
      return { ok: false, status: 'unknown', reason: 'node_hash_unreadable', detail: 'the node accepted the submission but returned an unreadable hash; reconcile before retrying' };
    }
    if (nodeHash !== localHash) {
      return { ok: false, status: 'unknown', reason: 'hash_mismatch', detail: `the node returned hash ${nodeHash} but the locally computed hash is ${localHash}; reconcile before retrying` };
    }
    return { ok: true, submitted };
  }

  /**
   * Resubmit the IDENTICAL signed transaction (same bytes, same hash)
   * — the only retry allowed while a submission outcome is unknown.
   * The node deduplicates by hash, so this cannot create a duplicate
   * submission.
   */
  async resubmitIdentical(
    submitted: SubmittedTransaction,
  ): Promise<{ ok: true; submitted: SubmittedTransaction } | { ok: false; status: 'failed' | 'unknown'; reason: string; detail: string }> {
    let finalized: unknown;
    try {
      // `serializeBlockItem` prefixes one block-item-kind byte;
      // `deserialize` expects the transaction encoding without it.
      finalized = AccountTransactionV0.deserialize(Buffer.from(submitted.finalizedBlockItemBytes.subarray(1)));
    } catch (e) {
      return { ok: false, status: 'failed', reason: 'resubmission_bytes_invalid', detail: `the stored finalized bytes do not deserialize: ${(e as Error)?.message ?? e}` };
    }
    let nodeHashRaw: unknown;
    try {
      nodeHashRaw = await withTimeout(this.submitter.sendTransaction(finalized), this.submissionTimeoutMs, 'sendTransaction');
    } catch {
      return { ok: false, status: 'unknown', reason: 'submission_outcome_unknown', detail: 'resubmission reply not learned — the outcome is still unknown; reconcile before any fresh transaction' };
    }
    const nodeHash = normalizeTxHash(nodeHashRaw);
    submitted.nodeReturnedHash = nodeHash;
    if (nodeHash === null) {
      return { ok: false, status: 'unknown', reason: 'node_hash_unreadable', detail: 'the node accepted the resubmission but returned an unreadable hash' };
    }
    if (nodeHash !== submitted.txHash) {
      return { ok: false, status: 'unknown', reason: 'hash_mismatch', detail: `the node returned hash ${nodeHash} for a resubmission of ${submitted.txHash}` };
    }
    return { ok: true, submitted };
  }

  /**
   * Reconcile an unknown outcome before any fresh transaction is built:
   *
   *   - finalized with a success outcome → the transaction went
   *     through; report it, do not rebuild.
   *   - finalized as rejected → the attempt is dead; a fresh
   *     transaction may be built.
   *   - pending → still live; do not rebuild.
   *   - unknown AND the account nonce has advanced past the old nonce
   *     → the old transaction is dead (its nonce was consumed or it
   *     expired); a fresh transaction may be built.
   *   - unknown AND the nonce has not advanced → the old transaction
   *     may still be pending; report unknown, do not rebuild.
   *
   * Reconciliation never returns a false success: an `unknown` read
   * stays unknown.
   */
  async reconcile(args: {
    accountAddress: string;
    txHash: string;
    nonce: bigint;
    operationKind: RecoveryOperationKind;
  }): Promise<
    | { ok: true; status: 'finalized'; blockHash: string | null; detail: string }
    | { ok: true; status: 'dead'; detail: string }
    | { ok: true; status: 'pending'; detail: string }
    | { ok: false; status: 'unknown'; reason: string; detail: string }
  > {
    const read = await this.verifier.readTransaction(args.txHash, {
      sender: args.accountAddress,
      kind: args.operationKind,
    });
    if (read.status === 'finalized') {
      return { ok: true, status: 'finalized', blockHash: read.blockHash, detail: read.detail };
    }
    if (read.status === 'failed') {
      return { ok: true, status: 'dead', detail: read.detail };
    }
    if (read.status === 'pending') {
      return { ok: true, status: 'pending', detail: read.detail };
    }
    // Outcome still unknown — check the account nonce.
    const account = await this.verifier.readAccount(args.accountAddress);
    if (!account.ok) {
      return { ok: false, status: 'unknown', reason: account.reason, detail: `reconciliation cannot proceed: ${account.detail}` };
    }
    if (account.snapshot.nonce > args.nonce) {
      return { ok: true, status: 'dead', detail: `account nonce advanced past ${args.nonce} while the outcome of ${args.txHash} is unknown — the old transaction is dead` };
    }
    return { ok: false, status: 'unknown', reason: 'outcome_unknown', detail: `outcome of ${args.txHash} is unknown and the account nonce has not advanced — the transaction may still be pending; do not rebuild` };
  }

  /**
   * Wait for a transaction to finalize. Polls `getBlockItemStatus`
   * until it reports finalized (success or rejected), the timeout
   * elapses, or a poll returns an `unknown` status. `finalized` is
   * returned as the raw chain read; postcondition verification is a
   * separate step (only it may yield `verified`).
   */
  async waitForFinalization(args: { txHash: string; operationKind: RecoveryOperationKind }): Promise<
    | { ok: true; status: 'finalized'; blockHash: string | null; detail: string }
    | { ok: false; status: 'failed' | 'unknown'; reason: string; detail: string }
  > {
    const deadline = this.now() + this.finalizationTimeoutMs;
    let lastRead: TransactionRead | null = null;
    for (let attempt = 0; attempt < this.maxPollAttempts && this.now() < deadline; attempt += 1) {
      lastRead = await this.verifier.readTransaction(args.txHash, { kind: args.operationKind });
      if (lastRead.status === 'finalized') {
        return { ok: true, status: 'finalized', blockHash: lastRead.blockHash, detail: lastRead.detail };
      }
      if (lastRead.status === 'failed') {
        return { ok: false, status: 'failed', reason: lastRead.reason ?? 'transaction_rejected', detail: lastRead.detail };
      }
      if (lastRead.status === 'unknown') {
        return { ok: false, status: 'unknown', reason: lastRead.reason ?? 'ambiguous_status', detail: lastRead.detail };
      }
      await sleep(this.pollIntervalMs);
    }
    return {
      ok: false,
      status: 'unknown',
      reason: 'finalization_timeout',
      detail: `transaction ${args.txHash} did not finalize within ${this.finalizationTimeoutMs}ms (last read: ${lastRead?.detail ?? 'none'}) — reconcile before retrying`,
    };
  }

  // ── shared submit + finalize + postcondition flow ─────────────────────────

  private async submitFinalizeVerify(args: {
    build: UnsignedBuild;
    signer: RecoverySigner;
    kind: RecoveryOperationKind;
    requiredCredentialIndex: number;
    verifyPostcondition: (txHash: string) => Promise<PostconditionResult>;
  }): Promise<ExecutorResult> {
    const submitted = await this.submitOne({ build: args.build, signer: args.signer, requiredCredentialIndex: args.requiredCredentialIndex });
    if (!submitted.ok) {
      return { ok: false, status: submitted.status, reason: submitted.reason, detail: submitted.detail };
    }
    const { txHash } = submitted.submitted;
    const finalized = await this.waitForFinalization({ txHash, operationKind: args.kind });
    if (!finalized.ok) {
      return { ok: false, status: finalized.status, reason: finalized.reason, detail: finalized.detail };
    }
    const post = await args.verifyPostcondition(txHash);
    if (!post.verified) {
      return { ok: false, status: 'failed', reason: post.reason ?? 'postcondition_mismatch', detail: post.detail };
    }
    return {
      ok: true,
      status: 'verified',
      txHash,
      blockHash: finalized.blockHash,
      evidence: post.evidence,
      detail: post.detail,
    };
  }

  // ── planned rotation ──────────────────────────────────────────────────────

  /**
   * Planned rotation: rotate the agent credential's keys, in full.
   * Builds the UpdateCredentialKeys transaction from a fresh chain
   * read, signs it with the rotated credential's OWN key (the holder
   * rule — a recovery-credential signature is rejected on chain with
   * CredentialHolderDidNotSign), submits it, waits for finality, then
   * verifies the credential carries the new key on chain. The caller
   * records `rotation_begun`, `rotation_submitted`,
   * `rotation_finalized`, `rotation_verified` and `rotation_confirmed`
   * from the result returned here — and only resumes after
   * `rotation_verified`.
   */
  async executeRotation(args: {
    walletId: string;
    accountAddress: string;
    credentialIndex: number;
    agentCredentialId: string;
    newPublicKeyHex: string;
    currentPublicKeyHex: string;
    recoveryPublicKeyHex: string;
    signer: RecoverySigner;
    expirySeconds?: number;
  }): Promise<ExecutorResult> {
    const account = await this.verifier.readAccount(args.accountAddress);
    if (!account.ok) {
      return { ok: false, status: 'failed', reason: account.reason, detail: account.detail };
    }
    const cred = account.snapshot.credentials.find((c) => c.index === args.credentialIndex);
    if (!cred) {
      return { ok: false, status: 'failed', reason: 'credential_missing', detail: `credential ${args.credentialIndex} is not on account ${args.accountAddress}` };
    }
    if (!cred.credId || cred.credId.toLowerCase() !== args.agentCredentialId.toLowerCase()) {
      return { ok: false, status: 'failed', reason: 'credential_id_mismatch', detail: `credential ${args.credentialIndex} on chain does not carry the supplied credential id` };
    }
    if (args.signer.credentialIndex !== args.credentialIndex) {
      return { ok: false, status: 'failed', reason: 'wrong_signer_credential', detail: `rotation of credential ${args.credentialIndex} must be signed by that credential, not by credential ${args.signer.credentialIndex}` };
    }
    const build = buildCredentialKeyRotation({
      accountAddress: args.accountAddress,
      agentCredentialId: args.agentCredentialId,
      agentCredentialIndex: args.credentialIndex,
      newAgentPublicKeyHex: args.newPublicKeyHex,
      currentAgentPublicKeyHex: args.currentPublicKeyHex,
      recoveryPublicKeyHex: args.recoveryPublicKeyHex,
      chain: {
        nonce: account.snapshot.nonce,
        expiryEpochSeconds: Math.floor(this.now() / 1000) + (args.expirySeconds ?? DEFAULT_EXPIRY_SECONDS),
        currentNumberOfCredentials: BigInt(account.snapshot.credentials.length),
      },
      network: this.network,
      genesisHash: this.genesisHash,
      now: this.now,
    });
    if (!build.ok) {
      return { ok: false, status: 'failed', reason: build.reason, detail: build.detail ?? `rotation build refused: ${build.reason}` };
    }
    const fee = RecoveryExecutor.checkFeeCoverage(account.snapshot.balanceMicroCcd, build.build.totalEnergyNRG);
    if (!fee.ok) {
      return { ok: false, status: 'failed', reason: fee.reason, detail: `account balance ${fee.balanceMicroCcd} microCCD does not cover the estimated fee ${fee.requiredFeeMicroCcd} microCCD for the rotation transaction` };
    }
    return this.submitFinalizeVerify({
      build: build.build,
      signer: args.signer,
      kind: 'rotate_credential_keys',
      requiredCredentialIndex: args.credentialIndex,
      verifyPostcondition: (txHash) =>
        this.verifier.verifyRotation({
          accountAddress: args.accountAddress,
          credentialIndex: args.credentialIndex,
          expectedPublicKeyHex: args.newPublicKeyHex,
          txHash,
        }),
    });
  }

  // ── containment: drain ────────────────────────────────────────────────────

  /**
   * Drain stage: transfer the account's entire balance (minus a fee
   * reserve) to an owner-controlled safe address, signed by the
   * recovery credential. Each attempt reads a fresh balance and a
   * fresh nonce.
   *
   * The fee is an ESTIMATE (the chain's energy rate drifts and the SDK
   * exposes no rate API), so a fixed reserve can never drain to
   * exactly zero: the first transfer leaves `reserve − actualFee`
   * behind. The drain therefore LEARNS the exact fee from the first
   * observed transfer — `actualFee = balanceBefore − amount −
   * balanceAfter`, read from the chain — and sweeps the remainder with
   * an exact second transfer (`amount = remainder − actualFee`). The
   * first transfer reserves 3× the estimated fee, so the remainder is
   * about two fees and the sweep — which costs exactly one fee — has a
   * positive amount to move. (A 2× reserve would leave about one fee,
   * and sweeping exactly one fee moves zero.) A remainder that is less
   * than or equal to one fee cannot be moved at all (moving it costs
   * more than it holds) and is reported as
   * `insufficient_balance_for_fee`, never silently left as a success.
   *
   * On an insufficient-funds rejection (the estimate was too low) the
   * reserve doubles and the attempt is rebuilt from a fresh read. Any
   * other failure is terminal. A balance of 0 is already drained —
   * verified, not submitted.
   */
  async executeDrain(args: {
    walletId: string;
    accountAddress: string;
    recipientAddress: string;
    recoveryCredentialIndex: number;
    signer: RecoverySigner;
    expirySeconds?: number;
  }): Promise<ExecutorResult> {
    if (args.signer.credentialIndex !== args.recoveryCredentialIndex) {
      return { ok: false, status: 'failed', reason: 'wrong_signer_credential', detail: `the drain must be signed by the recovery credential ${args.recoveryCredentialIndex}, not by credential ${args.signer.credentialIndex}` };
    }
    let reserveMultiplier = 3n;
    let learnedFeeMicroCcd: bigint | null = null;
    let lastFailure: ExecutorFailure | null = null;
    for (let attempt = 0; attempt < this.maxDrainAttempts; attempt += 1) {
      const account = await this.verifier.readAccount(args.accountAddress);
      if (!account.ok) {
        return { ok: false, status: 'failed', reason: account.reason, detail: account.detail };
      }
      if (account.snapshot.balanceMicroCcd === 0n) {
        const evidence: Record<string, string> = {
          verified: 'true',
          accountAddress: args.accountAddress,
          balanceMicroCcd: '0',
          txHash: '',
        };
        return { ok: true, status: 'verified', txHash: '', blockHash: null, evidence, detail: 'account balance is already 0 on chain' };
      }
      const balanceBefore = account.snapshot.balanceMicroCcd;
      const expiryEpochSeconds = Math.floor(this.now() / 1000) + (args.expirySeconds ?? DEFAULT_EXPIRY_SECONDS);
      let amount: bigint;
      if (learnedFeeMicroCcd !== null) {
        // Exact sweep: the fee for a plain transfer is now known from
        // the observed first transfer, and the sweep carries the same
        // energy, so it costs exactly the same fee.
        amount = balanceBefore - learnedFeeMicroCcd;
        if (amount <= 0n) {
          return { ok: false, status: 'failed', reason: 'insufficient_balance_for_fee', detail: `account remainder ${balanceBefore} microCCD does not exceed the transfer fee ${learnedFeeMicroCcd} microCCD — the dust cannot be moved` };
        }
      } else {
        // The transfer's total energy does not depend on the amount, so
        // a probe build with the full balance reads it; the real build
        // then drains balance minus the fee reserve for that energy.
        const probe = buildDrainTransfer({
          accountAddress: args.accountAddress,
          recipientAddress: args.recipientAddress,
          amountMicroCcd: balanceBefore,
          chain: { nonce: account.snapshot.nonce, expiryEpochSeconds },
          network: this.network,
          genesisHash: this.genesisHash,
          now: this.now,
        });
        if (!probe.ok) {
          return { ok: false, status: 'failed', reason: probe.reason, detail: probe.detail ?? `drain build refused: ${probe.reason}` };
        }
        const reserve = reserveMultiplier * RecoveryExecutor.estimateFeeMicroCcd(probe.build.totalEnergyNRG);
        amount = balanceBefore - reserve;
        if (amount <= 0n) {
          return { ok: false, status: 'failed', reason: 'insufficient_balance_for_fee', detail: `account balance ${balanceBefore} microCCD does not cover the drain fee reserve ${reserve} microCCD` };
        }
      }
      const build = buildDrainTransfer({
        accountAddress: args.accountAddress,
        recipientAddress: args.recipientAddress,
        amountMicroCcd: amount,
        chain: { nonce: account.snapshot.nonce, expiryEpochSeconds },
        network: this.network,
        genesisHash: this.genesisHash,
        now: this.now,
      });
      if (!build.ok) {
        return { ok: false, status: 'failed', reason: build.reason, detail: build.detail ?? `drain build refused: ${build.reason}` };
      }
      const result = await this.submitFinalizeVerify({
        build: build.build,
        signer: args.signer,
        kind: 'transfer',
        requiredCredentialIndex: args.recoveryCredentialIndex,
        verifyPostcondition: (txHash) => this.verifier.verifyDrain({ accountAddress: args.accountAddress, txHash }),
      });
      if (result.ok) return result;
      // The fee is an estimate: on an insufficient-funds rejection the
      // next attempt reserves twice as much. A successful transfer that
      // leaves a remainder teaches the exact fee — the next attempt
      // sweeps it exactly. Any other failure is terminal: a retry
      // would rebuild from a stale assumption.
      if (result.status === 'unknown') return result;
      const reasonLower = (result.reason ?? '').toLowerCase().replace(/_/g, '');
      if (reasonLower === 'insufficientfunds') {
        // The fee lesson (if any) is stale — the rate moved — so it is
        // discarded and the next attempt reverts to a reserve.
        learnedFeeMicroCcd = null;
        reserveMultiplier *= 2n;
        lastFailure = result;
        continue;
      }
      if (reasonLower === 'balancenotzero') {
        // The transfer finalized; the remainder is observable. Learn
        // the exact fee from the observed delta — but only when the
        // delta is sane (a positive fee no larger than the reserve):
        // a concurrent funding would corrupt the lesson.
        const after = await this.verifier.readAccount(args.accountAddress);
        if (after.ok) {
          const observedFee = balanceBefore - amount - after.snapshot.balanceMicroCcd;
          const reserve = reserveMultiplier * RecoveryExecutor.estimateFeeMicroCcd(build.build.totalEnergyNRG);
          if (observedFee > 0n && observedFee <= reserve) {
            learnedFeeMicroCcd = observedFee;
            lastFailure = result;
            continue;
          }
        }
        return result;
      }
      return result;
    }
    return lastFailure ?? { ok: false, status: 'failed', reason: 'drain_attempts_exhausted', detail: `drain failed after ${this.maxDrainAttempts} attempts` };
  }

  // ── containment: UpdateCredentials ────────────────────────────────────────

  /**
   * Containment stage: add the new recovery credential and set the
   * threshold to 2, via UpdateCredentials signed by the current
   * recovery credential. The containment transaction is paid by the
   * account itself (~55,368 NRG), so it is refused before any signing
   * when the account balance cannot cover the estimated fee — after a
   * drain the balance is 0 and the operator must top the account up
   * first (see the acceptance doc). The caller records
   * `containment_begun`, `containment_submitted`,
   * `containment_finalized`, `containment_verified` from the result,
   * then abandons the wallet and re-provisions a fresh one.
   */
  async executeContainment(args: {
    walletId: string;
    accountAddress: string;
    agentCredentialIndex: number;
    recoveryCredentialIndex: number;
    newCredentials: Array<{ index: number; cdi: CredentialDeploymentInfo }>;
    newThreshold: number;
    signer: RecoverySigner;
    expirySeconds?: number;
  }): Promise<ExecutorResult> {
    if (args.signer.credentialIndex !== args.recoveryCredentialIndex) {
      return { ok: false, status: 'failed', reason: 'wrong_signer_credential', detail: `the containment transaction must be signed by the recovery credential ${args.recoveryCredentialIndex}, not by credential ${args.signer.credentialIndex}` };
    }
    const account = await this.verifier.readAccount(args.accountAddress);
    if (!account.ok) {
      return { ok: false, status: 'failed', reason: account.reason, detail: account.detail };
    }
    const currentCredentials = account.snapshot.credentials.map((c) => ({
      index: c.index,
      credId: c.credId ?? '',
    }));
    if (currentCredentials.some((c) => c.credId === '')) {
      return { ok: false, status: 'failed', reason: 'credential_id_missing', detail: 'the chain read does not carry a credential id for every credential on the account' };
    }
    const build = buildCredentialUpdate({
      accountAddress: args.accountAddress,
      agentCredentialIndex: args.agentCredentialIndex,
      recoveryCredentialIndex: args.recoveryCredentialIndex,
      currentCredentials,
      newCredentials: args.newCredentials,
      newThreshold: args.newThreshold,
      chain: {
        nonce: account.snapshot.nonce,
        expiryEpochSeconds: Math.floor(this.now() / 1000) + (args.expirySeconds ?? DEFAULT_EXPIRY_SECONDS),
        currentNumberOfCredentials: BigInt(account.snapshot.credentials.length),
      },
      network: this.network,
      genesisHash: this.genesisHash,
      expectedSigningCredentialIndex: args.recoveryCredentialIndex,
      now: this.now,
    });
    if (!build.ok) {
      return { ok: false, status: 'failed', reason: build.reason, detail: build.detail ?? `containment build refused: ${build.reason}` };
    }
    const fee = RecoveryExecutor.checkFeeCoverage(account.snapshot.balanceMicroCcd, build.build.totalEnergyNRG);
    if (!fee.ok) {
      return { ok: false, status: 'failed', reason: fee.reason, detail: `account balance ${fee.balanceMicroCcd} microCCD does not cover the estimated fee ${fee.requiredFeeMicroCcd} microCCD for the containment transaction — top the account up after the drain before running containment` };
    }
    const resulting = build.build.resultingCredentials;
    return this.submitFinalizeVerify({
      build: build.build,
      signer: args.signer,
      kind: 'update_credentials',
      requiredCredentialIndex: args.recoveryCredentialIndex,
      verifyPostcondition: (txHash) =>
        this.verifier.verifyContainment({
          accountAddress: args.accountAddress,
          txHash,
          expectedThreshold: resulting.threshold,
          expectedCredentialCount: resulting.count,
          recoveryCredentialIndex: args.recoveryCredentialIndex,
        }),
    });
  }

  // ── restart / reconciliation entry point ──────────────────────────────────

  /**
   * Restart recovery: given the last recorded step's transaction hash,
   * reconcile it first — a restarted process must never rebuild before
   * knowing whether the previous attempt went through. Returns the
   * reconciliation, and the caller decides the next step from it.
   */
  async resumeFromLastStep(args: {
    accountAddress: string;
    txHash: string;
    nonce: bigint;
    operationKind: RecoveryOperationKind;
  }): Promise<
    | { ok: true; status: 'finalized'; blockHash: string | null; detail: string }
    | { ok: true; status: 'dead'; detail: string }
    | { ok: true; status: 'pending'; detail: string }
    | { ok: false; status: 'unknown'; reason: string; detail: string }
  > {
    return this.reconcile(args);
  }

  // ── signing assembly (private) ────────────────────────────────────────────

  /**
   * Sign a build and assemble the finalized V0 transaction.
   * Verifies the produced signature locally (ed25519, node:crypto)
   * before assembly; an invalid signature is never submitted.
   * Rebuilds the signable from `serializedPayloadHex` + header for a
   * rotation build (the SDK's `signableFromJSON` cannot read a
   * type-13 signable back); uses `signableJson` for other builds.
   * Computes the transaction hash with
   * `AccountTransactionV0.getAccountTransactionHash` — NOT
   * `sha256(serializeBlockItem)`, which differs for V0.
   */
  private async assembleSignedTransaction(
    build: UnsignedBuild,
    signer: RecoverySigner,
  ): Promise<{ finalized: unknown; localHash: string }> {
    const signable = this.rebuildSignable(build) as never;
    const unsigned = Transaction.preFinalized(signable) as unknown as AccountTransactionV0.Unsigned;
    const digest = AccountTransactionV0.signDigest(unsigned);
    const digestHex = Buffer.from(digest).toString('hex');
    if (digestHex !== build.signDigestHex.toLowerCase()) {
      throw new Error('digest mismatch: the rebuilt signable does not reproduce the build digest');
    }
    const signatureHex = await signer.signDigest(digestHex);
    if (!isHex(signatureHex, 128)) {
      throw new Error('signer returned a malformed signature');
    }
    if (!verifyEd25519Signature(digestHex, signatureHex, signer.publicKeyHex)) {
      throw new Error('the produced signature does not verify for the digest and the signer public key');
    }
    const accountSigner = {
      sign: async (_digest: ArrayBuffer) => {
        if (Buffer.from(_digest).toString('hex') !== digestHex) {
          throw new Error('signer asked to sign a digest that is not the build digest');
        }
        return { [signer.credentialIndex]: { [0]: signatureHex } };
      },
      getSignatureCount: () => 1n,
    } as never;
    const signed = await Transaction.sign(signable, accountSigner) as never;
    const finalized = Transaction.finalize(signed as never);
    // `getAccountTransactionHash` returns a Uint8Array (v12) — NOT
    // `sha256(serializeBlockItem)`, which differs for V0 (the block-item
    // encoding carries a one-byte kind prefix the hash does not cover).
    const localHash = Buffer.from(AccountTransactionV0.getAccountTransactionHash(finalized as never)).toString('hex');
    return { finalized, localHash };
  }

  private rebuildSignable(build: UnsignedBuild): unknown {
    if (build.operation === 'rotate_credential_keys') {
      const payload = Payload.deserialize(Buffer.from(build.serializedPayloadHex, 'hex'));
      return new Transaction.Builder(
        { executionEnergyAmount: Energy.create(build.baseEnergyNRG) },
        payload,
      )
        .addMetadata({
          sender: AccountAddress.fromBase58(build.accountAddress),
          nonce: SequenceNumber.create(build.nonce),
          expiry: TransactionExpiry.fromEpochSeconds(build.expiryEpochSeconds),
        })
        .build();
    }
    return Transaction.signableFromJSON(build.signableJson as never);
  }
}
