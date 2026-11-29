/**
 * Provisioning repair and reconciliation (read-only).
 *
 * Recovers credential identifiers and reconciles provisioning metadata
 * against the Concordium chain — WITHOUT inventing on-chain evidence and
 * WITHOUT rewriting historical records. Every function in this module is
 * PURE and READ-ONLY: it reads the chain (via an injected client) and
 * the durable records, and returns a report. The CALLER applies any
 * repair (via the existing `recordDeploymentStatus` API) only when the
 * report has no inconsistencies.
 *
 * THE REPAIR GAP THIS CLOSES: when no confirmed provisioning attempt
 * exists, `agentCredentialId` was unrecoverable from the wallet record
 * (the address alone does not carry it). It IS recoverable from the
 * chain: `getAccountInfo(address)` returns `accountCredentials`, and
 * each credential value carries its registration id — `credId` for a
 * normal credential, `regId` for the initial credential (web-sdk v12
 * `src/grpc/translation.ts`, `trCred`: both are the same underlying
 * gRPC `credId` field, exposed under the two names). The agent
 * credential is the account's initial credential (always account index
 * 0 — `AccountInfo.accountCredentials` always contains index 0), so its
 * id is the `regId` at index 0. The recovery credential is the normal
 * credential whose public key matches the expected recovery key, at
 * whatever account index it occupies. A cryptographic self-check
 * applies: sha256(agent credId) MUST equal the account address
 * (`getAccountAddress`), or the metadata is inconsistent.
 *
 * INDEX DOMAINS (see `agentProvisioning.ts`): the values recovered here
 * are ACCOUNT credential indexes (`AccountCredentialIndex`) — the
 * indexes on the account. The identity numbers that created them are
 * NOT recoverable from the chain (the chain does not record which
 * identity number a CDI used); they come only from the durable
 * provisioning attempt / wallet record. The repair never infers an
 * identity number from the chain, and never infers an index from an
 * unrelated wallet or identity.
 *
 * Testnet only. No broadcast, no signing, no mutation.
 */

import { AccountAddress, getAccountAddress } from '@concordium/web-sdk';
import {
  AGENT_ACCOUNT_CREDENTIAL_INDEX,
  asAccountCredentialIndex,
  nextAccountCredentialIndex,
  type AccountCredentialIndex,
  type ProvisioningAttempt,
  type ProvisioningFailureReason,
} from './agentProvisioning.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHex96(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{96}$/.test(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

/** One credential as observed on chain (parsed from AccountInfo). */
export interface ParsedAccountCredential {
  /** Account credential index (the ACCOUNT domain). */
  index: AccountCredentialIndex;
  /** Credential registration id (96 hex) — `credId` for a normal credential, `regId` for the initial credential. */
  credId: string;
  /** 'initial' (the account's first credential, always index 0) or 'normal' (added later). */
  credentialType: 'initial' | 'normal';
  /** Public keys carried by the credential (64 hex, lowercased). */
  publicKeys: string[];
  /** Key threshold of the credential. */
  keyThreshold: number;
}

/** An account's credential state as observed on chain. */
export interface ParsedAccountState {
  accountAddress: string;
  accountThreshold: number;
  credentials: ParsedAccountCredential[];
  /** Sorted account credential indexes. */
  indexes: AccountCredentialIndex[];
}

export type AccountReadReason =
  | 'account_not_found'
  | 'account_info_unavailable'
  | 'ambiguous_account_info'
  | 'ambiguous_credential_keys'
  | 'credential_id_missing';

export type ReadAccountResult =
  | { ok: true; account: ParsedAccountState }
  | { ok: false; reason: AccountReadReason; detail: string };

export interface AccountInfoClient {
  /** `getAccountInfo` — returns the account info object, or a non-object when the account does not exist. Throws when the node is unreachable. */
  getAccountInfo(address: string): Promise<unknown>;
}

/**
 * Parse a `getAccountInfo` result into the credential state. Fail-closed
 * with the same rules as `verifyRecoveryCredential` (address must match,
 * threshold must be numeric, credential indexes must be numeric, key
 * entries must be well-formed 64-hex), PLUS the credential id: every
 * credential must carry a 96-hex id (`credId` for normal, `regId` for
 * initial). A credential without an id is `credential_id_missing` —
 * the repair cannot recover that id, and the caller must not invent one.
 */
export function parseAccountCredentials(address: string, info: unknown): ReadAccountResult {
  if (!isPlainObject(info)) {
    return { ok: false, reason: 'account_not_found', detail: `account ${address} is not on chain (getAccountInfo returned a non-object)` };
  }
  const returnedAddress = info['accountAddress'];
  let returnedBase58: string | null = null;
  if (typeof returnedAddress === 'string') {
    returnedBase58 = returnedAddress;
  } else if (isPlainObject(returnedAddress) && typeof returnedAddress['address'] === 'string') {
    returnedBase58 = returnedAddress['address'] as string;
  }
  if (returnedBase58 === null) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'the account info carries no interpretable account address' };
  }
  if (returnedBase58 !== address) {
    return { ok: false, reason: 'ambiguous_account_info', detail: `the node returned account ${returnedBase58}, not the requested ${address}` };
  }
  const threshold = info['accountThreshold'];
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'the account info carries no numeric account threshold ≥ 1' };
  }
  const creds = info['accountCredentials'];
  if (!isPlainObject(creds)) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'the account info carries no accountCredentials map' };
  }
  const credentials: ParsedAccountCredential[] = [];
  for (const key of Object.keys(creds).sort((a, b) => Number(a) - Number(b))) {
    if (!/^\d+$/.test(key)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `the accountCredentials map has a non-numeric index: ${key}` };
    }
    const index = asAccountCredentialIndex(Number(key));
    if (index === null) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `account credential index ${key} is out of range (0..255)` };
    }
    const entry = (creds as Record<string, unknown>)[key];
    if (!isPlainObject(entry)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `credential at account index ${key} is not an object` };
    }
    const value = entry['value'];
    if (!isPlainObject(value)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `credential at account index ${key} has no value` };
    }
    const type = value['type'];
    if (type !== 'initial' && type !== 'normal') {
      return { ok: false, reason: 'ambiguous_account_info', detail: `credential at account index ${key} has an unknown type: ${String(type)}` };
    }
    const contents = value['contents'];
    if (!isPlainObject(contents)) {
      return { ok: false, reason: 'ambiguous_account_info', detail: `credential at account index ${key} has no contents` };
    }
    // The id: `credId` for a normal credential, `regId` for the initial
    // credential (same underlying gRPC field — see the module header).
    const rawId = type === 'normal' ? contents['credId'] : contents['regId'];
    if (!isHex96(rawId)) {
      return {
        ok: false,
        reason: 'credential_id_missing',
        detail: `credential at account index ${key} (${type}) carries no 96-hex credential id — the id cannot be recovered from this account info`,
      };
    }
    const keys = (contents as { credentialPublicKeys?: { keys?: unknown; threshold?: unknown } })['credentialPublicKeys'];
    if (!isPlainObject(keys) || !isPlainObject(keys['keys'])) {
      return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential at account index ${key} has no credentialPublicKeys.keys` };
    }
    const keyMap = keys['keys'] as Record<string, unknown>;
    const publicKeys: string[] = [];
    for (const keyIdx of Object.keys(keyMap).sort((a, b) => Number(a) - Number(b))) {
      if (!/^\d+$/.test(keyIdx)) {
        return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential at account index ${key} has a non-numeric key index: ${keyIdx}` };
      }
      const keyEntry = keyMap[keyIdx];
      if (!isPlainObject(keyEntry) || !isHex64(keyEntry['verifyKey'])) {
        return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential at account index ${key} has a malformed key entry at key index ${keyIdx} (null or non-64-hex — upward-incompatible, never a match)` };
      }
      publicKeys.push((keyEntry['verifyKey'] as string).toLowerCase());
    }
    if (publicKeys.length === 0) {
      return { ok: false, reason: 'ambiguous_credential_keys', detail: `credential at account index ${key} carries no public keys` };
    }
    const keyThreshold = keys['threshold'];
    credentials.push({
      index,
      credId: (rawId as string).toLowerCase(),
      credentialType: type,
      publicKeys,
      keyThreshold: typeof keyThreshold === 'number' ? keyThreshold : 1,
    });
  }
  if (credentials.length === 0) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'the account carries no credentials' };
  }
  if (!credentials.some((c) => c.index === AGENT_ACCOUNT_CREDENTIAL_INDEX)) {
    return { ok: false, reason: 'ambiguous_account_info', detail: 'the account has no credential at index 0 — the account info is inconsistent (every account has an initial credential at index 0)' };
  }
  return {
    ok: true,
    account: {
      accountAddress: address,
      accountThreshold: threshold,
      credentials,
      indexes: credentials.map((c) => c.index),
    },
  };
}

/** Read an account's credential state from the chain (read-only). A throw is `account_info_unavailable`, never a missing account. */
export async function readAccountCredentials(client: AccountInfoClient, address: string): Promise<ReadAccountResult> {
  let info: unknown;
  try {
    info = await client.getAccountInfo(address);
  } catch {
    return { ok: false, reason: 'account_info_unavailable', detail: `getAccountInfo(${address}) threw — node unreachable or request failed` };
  }
  return parseAccountCredentials(address, info);
}

/** The credential on an account whose public keys include `publicKeyHex` (case-insensitive), at whatever account index it occupies — or null. */
export function findCredentialByPublicKey(account: ParsedAccountState, publicKeyHex: string): ParsedAccountCredential | null {
  const wanted = publicKeyHex.toLowerCase();
  for (const cred of account.credentials) {
    if (cred.publicKeys.includes(wanted)) return cred;
  }
  return null;
}

/** The agent credential: the account's initial credential, always at account index 0. */
export function agentCredentialOf(account: ParsedAccountState): ParsedAccountCredential | null {
  return account.credentials.find((c) => c.index === AGENT_ACCOUNT_CREDENTIAL_INDEX) ?? null;
}

/**
 * The next account credential index for a new credential on this
 * account (max + 1, the node-sdk README pattern). Delegates to
 * `nextAccountCredentialIndex` on the parsed indexes.
 */
export function nextAccountIndexFor(account: ParsedAccountState): { ok: true; index: AccountCredentialIndex } | { ok: false; reason: ProvisioningFailureReason; detail?: string } {
  return nextAccountCredentialIndex(account.indexes);
}

// ─── wallet reconciliation ──────────────────────────────────────────────────

export interface WalletReconciliationArgs {
  /** Base58 account address from the wallet record. */
  accountAddress: string;
  /** EXPECTED owner recovery PUBLIC key (64 hex), when known — used to find the recovery credential on chain. */
  expectedRecoveryPublicKeyHex?: string;
  /** The confirmed provisioning attempt, when one exists — its credentialId is what was submitted. */
  confirmedAttempt?: ProvisioningAttempt | null;
  /** Agent credential id already recorded on the wallet record, when any. */
  recordedAgentCredentialId?: string | null;
  /** Recovery credential id already recorded on the wallet record, when any. */
  recordedRecoveryCredentialId?: string | null;
  /** Read-only chain client. */
  client: AccountInfoClient;
}

export interface WalletReconciliation {
  accountAddress: string;
  /** Whether the account exists on chain. */
  accountExists: boolean;
  /** Agent credential id recovered from the chain (index 0), or null when not recoverable. */
  agentCredentialId: string | null;
  /** Recovery credential id recovered from the chain (key match), or null when not found. */
  recoveryCredentialId: string | null;
  /** Account index of the recovery credential on chain, or null when not found. */
  recoveryAccountIndex: AccountCredentialIndex | null;
  /** Account credential indexes observed on chain. */
  credentialIndexes: AccountCredentialIndex[];
  /** Account threshold observed on chain, or null when the account was not read. */
  accountThreshold: number | null;
  /** sha256(agent credId) equals the account address (the cryptographic self-check). */
  agentAddressMatches: boolean;
  /** Fail-closed findings. Non-empty means: do NOT apply any repair from this report. */
  inconsistencies: string[];
  /** Repairs the caller may apply (only when `inconsistencies` is empty): field + value + source. */
  repairs: Array<{ field: 'agentCredentialId' | 'recoveryCredentialId'; value: string; source: 'chain' | 'attempt' }>;
}

/**
 * Reconcile a wallet's credential identifiers against the chain.
 * READ-ONLY: it reads the chain and the durable records and reports;
 * it never writes, never signs, never broadcasts.
 *
 * Recovery rules:
 * - The agent credential id comes from the chain (the `regId` at account
 *   index 0). It must derive the account address (sha256) — otherwise
 *   the metadata is inconsistent.
 * - The recovery credential id comes from the chain (the credential
 *   whose key matches the expected recovery public key, at whatever
 *   account index it occupies). Its index is reported, never assumed.
 * - When a confirmed attempt exists, its `credentialId` is what was
 *   submitted: it MUST equal the chain's agent id, or the report is
 *   inconsistent (the attempt and the chain disagree — do not overwrite
 *   either).
 * - When the wallet record already holds an id, it MUST equal the
 *   chain's id, or the report is inconsistent.
 * - Missing on-chain evidence is reported, never invented: an account
 *   that does not exist yields `accountExists: false` and no ids; a
 *   recovery key that is not on chain yields `recoveryCredentialId:
 *   null` (the credential is simply not installed).
 */
export async function reconcileWalletFromChain(args: WalletReconciliationArgs): Promise<WalletReconciliation> {
  const base: WalletReconciliation = {
    accountAddress: args.accountAddress,
    accountExists: false,
    agentCredentialId: null,
    recoveryCredentialId: null,
    recoveryAccountIndex: null,
    credentialIndexes: [],
    accountThreshold: null,
    agentAddressMatches: false,
    inconsistencies: [],
    repairs: [],
  };
  const read = await readAccountCredentials(args.client, args.accountAddress);
  if (!read.ok) {
    if (read.reason === 'account_not_found') {
      return base;
    }
    return { ...base, inconsistencies: [`chain read failed (${read.reason}): ${read.detail}`] };
  }
  const account = read.account;
  base.accountExists = true;
  base.credentialIndexes = account.indexes;
  base.accountThreshold = account.accountThreshold;

  const agentCred = agentCredentialOf(account);
  if (agentCred === null) {
    // parseAccountCredentials guarantees index 0 exists — unreachable.
    return { ...base, inconsistencies: ['the account has no credential at index 0 (unreachable: the parse already enforced it)'] };
  }
  base.agentCredentialId = agentCred.credId;
  // Cryptographic self-check: the account address IS sha256(credId).
  let derivedAddress: string | null = null;
  try {
    derivedAddress = AccountAddress.toBase58(getAccountAddress(agentCred.credId));
  } catch {
    derivedAddress = null;
  }
  base.agentAddressMatches = derivedAddress !== null && derivedAddress === args.accountAddress;
  if (!base.agentAddressMatches) {
    base.inconsistencies.push(
      `the credential id recovered at account index 0 (${agentCred.credId.slice(0, 16)}…) does not derive the account address ${args.accountAddress} — the chain data and the wallet record disagree; refusing to repair`,
    );
  }

  // Recovery credential: found by KEY match, at whatever index it occupies.
  if (args.expectedRecoveryPublicKeyHex !== undefined) {
    if (!isHex64(args.expectedRecoveryPublicKeyHex)) {
      base.inconsistencies.push('the expected recovery public key is not 64 hex — cannot match it against the chain');
    } else {
      const found = findCredentialByPublicKey(account, args.expectedRecoveryPublicKeyHex);
      if (found !== null) {
        base.recoveryCredentialId = found.credId;
        base.recoveryAccountIndex = found.index;
      }
    }
  }

  // Cross-check: the confirmed attempt's credentialId is what was
  // submitted — it must equal the chain's agent id.
  const attemptId = args.confirmedAttempt?.credentialId ?? null;
  if (attemptId !== null && attemptId.toLowerCase() !== agentCred.credId) {
    base.inconsistencies.push(
      `the confirmed provisioning attempt's credential id (${attemptId.slice(0, 16)}…) does not match the chain's agent credential id at index 0 (${agentCred.credId.slice(0, 16)}…) — the attempt and the chain disagree; refusing to repair`,
    );
  }

  // Cross-check: ids already recorded on the wallet record must equal
  // the chain's ids.
  if (args.recordedAgentCredentialId !== undefined && args.recordedAgentCredentialId !== null) {
    if (args.recordedAgentCredentialId.toLowerCase() !== agentCred.credId) {
      base.inconsistencies.push(
        `the wallet record's agent credential id (${args.recordedAgentCredentialId.slice(0, 16)}…) does not match the chain's agent credential id at index 0 (${agentCred.credId.slice(0, 16)}…) — refusing to overwrite the record`,
      );
    }
  }
  if (args.recordedRecoveryCredentialId !== undefined && args.recordedRecoveryCredentialId !== null) {
    if (base.recoveryCredentialId === null) {
      base.inconsistencies.push(
        `the wallet record holds a recovery credential id (${args.recordedRecoveryCredentialId.slice(0, 16)}…) but the expected recovery key is not on chain — refusing to keep a stale id`,
      );
    } else if (args.recordedRecoveryCredentialId.toLowerCase() !== base.recoveryCredentialId) {
      base.inconsistencies.push(
        `the wallet record's recovery credential id (${args.recordedRecoveryCredentialId.slice(0, 16)}…) does not match the chain's recovery credential id (${base.recoveryCredentialId.slice(0, 16)}…) — refusing to overwrite the record`,
      );
    }
  }

  if (base.inconsistencies.length === 0) {
    // Both ids come from the chain (the authoritative source); the
    // attempt and the record were cross-checks, not sources.
    if (base.agentCredentialId !== null) {
      base.repairs.push({ field: 'agentCredentialId', value: base.agentCredentialId, source: 'chain' });
    }
    if (base.recoveryCredentialId !== null) {
      base.repairs.push({ field: 'recoveryCredentialId', value: base.recoveryCredentialId, source: 'chain' });
    }
  }
  return base;
}
