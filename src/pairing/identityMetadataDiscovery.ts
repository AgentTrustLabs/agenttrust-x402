/**
 * Authoritative Testnet identity metadata discovery for Agent A.
 *
 * Pure logic only: no filesystem, no database, no wallet mutations, no
 * signing, and no secrets in logs. The caller supplies protected local inputs.
 */
import {
  AccountAddress,
  ConcordiumHdWallet,
  createIdentityRecoveryRequestWithKeys,
  getAccountAddress,
} from '@concordium/web-sdk';
import type { CryptographicParameters } from '@concordium/web-sdk';
import { validateRecoveryResponse, TESTNET_NETWORK, TESTNET_CAIP2 } from './identityRecovery.js';
import { MAX_CREDENTIAL_INDEX } from './agentCredentialDeployment.js';

export { TESTNET_CAIP2 } from './identityRecovery.js';

export type IdentitySecrets = {
  identityIndex: number;
  prfKey: string;
  idCredSecret: string;
  randomness: string;
};
export type DerivationOutcome = { ok: true; secrets: IdentitySecrets } | { ok: false; reason: string };

/** Derive the three SDK IdentityInput secrets from a local seed phrase. */
export function deriveIdentitySecrets(seedPhrase: string, ipIdentity: number, identityIndex: number): DerivationOutcome {
  if (!Number.isInteger(identityIndex) || identityIndex < 0) return { ok: false, reason: 'identity_index_invalid' };
  if (!Number.isInteger(ipIdentity) || ipIdentity < 0) return { ok: false, reason: 'ip_identity_invalid' };
  let wallet: ConcordiumHdWallet;
  try { wallet = ConcordiumHdWallet.fromSeedPhrase(seedPhrase, TESTNET_NETWORK); }
  catch { return { ok: false, reason: 'invalid_seed' }; }
  try {
    return {
      ok: true,
      secrets: {
        identityIndex,
        prfKey: wallet.getPrfKey(ipIdentity, identityIndex).toString('hex'),
        idCredSecret: wallet.getIdCredSec(ipIdentity, identityIndex).toString('hex'),
        randomness: wallet.getSignatureBlindingRandomness(ipIdentity, identityIndex).toString('hex'),
      },
    };
  } catch { return { ok: false, reason: 'derivation_failed' }; }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function lower(value: unknown): string { return typeof value === 'string' ? value.toLowerCase() : ''; }
function normalizeAddress(value: unknown): string {
  if (typeof value !== 'string') return '';
  try { return AccountAddress.fromBase58(value).address; } catch { return ''; }
}

export interface BackupIdentity {
  name?: string;
  identityObject?: unknown;
  identityProvider?: { ipInfo?: { ipIdentity?: number }; arsInfos?: unknown };
  nextAccountNumber?: number;
  privateIdObjectData?: {
    aci?: {
      prfKey?: string;
      credentialHolderInformation?: { idCredSecret?: string };
    };
    randomness?: string;
  };
}

export interface FindIdentityIndexFromBackupArgs {
  seedPhrase: string;
  ipIdentity: number;
  identities: unknown[];
  maxIdentityIndex: number;
  confirmWithRecovery?: boolean;
  provider?: {
    ipInfo: unknown;
    arsInfos: unknown;
    recoveryStartUrl: string;
  };
  cryptographicParameters?: CryptographicParameters;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}

export type BackupDiscovery = {
  identityIndex: number;
  identityName: string;
  nextAccountNumber: number;
  usedIdentityNumbers: number[];
};

export type BackupDiscoveryOutcome =
  | { ok: true; discovery: BackupDiscovery }
  | { ok: false; reason: string };

/**
 * Discover the HD identityIndex by comparing seed-derived private material
 * with the selected identity in an official encrypted wallet backup.
 */
export async function findIdentityIndexFromBackup(args: FindIdentityIndexFromBackupArgs): Promise<BackupDiscoveryOutcome> {
  if (!Array.isArray(args.identities) || args.identities.length === 0) return { ok: false, reason: 'backup_has_no_identities' };
  if (!Number.isInteger(args.maxIdentityIndex) || args.maxIdentityIndex < 0) return { ok: false, reason: 'search_range_invalid' };
  const matches: Array<BackupDiscovery & { identityObject?: unknown }> = [];
  for (const raw of args.identities) {
    if (!isObject(raw)) continue;
    const identity = raw as BackupIdentity;
    const backupIp = identity.identityProvider?.ipInfo?.ipIdentity;
    if (backupIp !== args.ipIdentity) continue;
    const next = identity.nextAccountNumber;
    if (!Number.isInteger(next) || (next as number) < 0 || (next as number) > MAX_CREDENTIAL_INDEX + 1) continue;
    const privateData = identity.privateIdObjectData;
    const prf = lower(privateData?.aci?.prfKey);
    const idCredSecret = lower(privateData?.aci?.credentialHolderInformation?.idCredSecret);
    const randomness = lower(privateData?.randomness);
    if (!prf || !idCredSecret || !randomness) continue;
    for (let identityIndex = 0; identityIndex <= args.maxIdentityIndex; identityIndex++) {
      const derived = deriveIdentitySecrets(args.seedPhrase, args.ipIdentity, identityIndex);
      if (!derived.ok) return { ok: false, reason: derived.reason };
      if (derived.secrets.prfKey !== prf || derived.secrets.idCredSecret !== idCredSecret || derived.secrets.randomness !== randomness) continue;
      if (args.confirmWithRecovery) {
        if (!args.provider || !args.cryptographicParameters) return { ok: false, reason: 'recovery_confirmation_inputs_missing' };
        const confirmed = await recoverIdentityObjectByIndex({
          seedPhrase: args.seedPhrase,
          identityIndex,
          provider: args.provider,
          cryptographicParameters: args.cryptographicParameters,
          fetchImpl: args.fetchImpl,
          nowSeconds: args.nowSeconds,
        });
        if (!confirmed.ok) continue;
        if (canonical(confirmed.identityObject) !== canonical(identity.identityObject)) continue;
      }
      matches.push({
        identityIndex,
        identityName: typeof identity.name === 'string' && identity.name.length > 0 ? identity.name : '(unnamed)',
        nextAccountNumber: next as number,
        usedIdentityNumbers: Array.from({ length: next as number }, (_, i) => i),
        identityObject: identity.identityObject,
      });
    }
  }
  if (matches.length === 0) return { ok: false, reason: 'no_seed_match_in_backup' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous_seed_match_in_backup' };
  const m = matches[0]!;
  return {
    ok: true,
    discovery: {
      identityIndex: m.identityIndex,
      identityName: m.identityName,
      nextAccountNumber: m.nextAccountNumber,
      usedIdentityNumbers: m.usedIdentityNumbers,
    },
  };
}

export interface RecoverIdentityObjectArgs {
  seedPhrase: string;
  identityIndex: number;
  provider: { ipInfo: unknown; arsInfos: unknown; recoveryStartUrl: string };
  cryptographicParameters: CryptographicParameters;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}
export type RecoverIdentityObjectOutcome =
  | { ok: true; identityObject: unknown; signDigestMeta: { ipIdentity: number; identityIndex: number } }
  | { ok: false; reason: string };

/** Confirm an identity index with the official Testnet IDP recovery endpoint. */
export async function recoverIdentityObjectByIndex(args: RecoverIdentityObjectArgs): Promise<RecoverIdentityObjectOutcome> {
  const derived = deriveIdentitySecrets(args.seedPhrase, 0, args.identityIndex);
  if (!derived.ok) return { ok: false, reason: derived.reason };
  let request: unknown;
  try {
    request = createIdentityRecoveryRequestWithKeys({
      globalContext: args.cryptographicParameters,
      ipInfo: args.provider.ipInfo as never,
      timestamp: Math.floor((args.nowSeconds ?? (() => Date.now()))() / 1000),
      idCredSec: derived.secrets.idCredSecret,
    });
  } catch { return { ok: false, reason: 'recovery_request_failed' }; }
  const url = new URL(args.provider.recoveryStartUrl);
  url.searchParams.set('state', JSON.stringify({ idRecoveryRequest: request }));
  try {
    const res = await (args.fetchImpl ?? fetch)(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json();
    const checked = validateRecoveryResponse({ status: res.status, body });
    if (!checked.ok) return { ok: false, reason: checked.reason };
    return { ok: true, identityObject: checked.identityObject, signDigestMeta: { ipIdentity: 0, identityIndex: args.identityIndex } };
  } catch { return { ok: false, reason: 'recovery_request_failed' }; }
}

export interface OnChainMatchArgs {
  seedPhrase: string;
  ipIdentity: number;
  targetAccountAddress: string;
  onChainCredentialIds: string[];
  cryptographicParameters: CryptographicParameters;
  maxIdentityIndex: number;
}
export type OnChainMatchOutcome =
  | { ok: true; match: { identityIndex: number; credentialCounter: number; credentialId: string; accountAddress: string } }
  | { ok: false; reason: string };

/** Prove identityIndex/credentialCounter by matching derived credIds to chain state. */
export async function findIdentityIndexFromOnChainCredential(args: OnChainMatchArgs): Promise<OnChainMatchOutcome> {
  const target = normalizeAddress(args.targetAccountAddress);
  if (target === '') return { ok: false, reason: 'invalid_target_account' };
  if (!Array.isArray(args.onChainCredentialIds) || args.onChainCredentialIds.length === 0) return { ok: false, reason: 'no_on_chain_credentials' };
  if (!Number.isInteger(args.maxIdentityIndex) || args.maxIdentityIndex < 0) return { ok: false, reason: 'search_range_invalid' };
  const chainIds = new Set(args.onChainCredentialIds.map((v) => lower(v)));
  let wallet: ConcordiumHdWallet;
  try { wallet = ConcordiumHdWallet.fromSeedPhrase(args.seedPhrase, TESTNET_NETWORK); }
  catch { return { ok: false, reason: 'invalid_seed' }; }
  const matches: Array<{ identityIndex: number; credentialCounter: number; credentialId: string; accountAddress: string }> = [];
  for (let identityIndex = 0; identityIndex <= args.maxIdentityIndex; identityIndex++) {
    for (let credentialCounter = 0; credentialCounter <= MAX_CREDENTIAL_INDEX; credentialCounter++) {
      let credentialId: string;
      try {
        credentialId = wallet.getCredentialId(args.ipIdentity, identityIndex, credentialCounter, {
          onChainCommitmentKey: args.cryptographicParameters.onChainCommitmentKey,
        }).toString('hex');
      } catch { return { ok: false, reason: 'credential_derivation_failed' }; }
      if (!chainIds.has(credentialId.toLowerCase())) continue;
      const address = AccountAddress.toBase58(getAccountAddress(credentialId));
      if (normalizeAddress(address) !== target) continue;
      matches.push({ identityIndex, credentialCounter, credentialId, accountAddress: address });
    }
  }
  if (matches.length === 0) return { ok: false, reason: 'no_on_chain_derivation_match' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous_on_chain_derivation_match' };
  const match = matches[0]!;
  return { ok: true, match };
}

/**
 * Derive used identity credential numbers by asking the node whether each
 * SDK-derived credential ID for this identity exists on chain. This is
 * authoritative on-chain evidence; it never reads wallet-local state.
 */
export async function deriveUsedIdentityNumbersFromOnChain(args: {
  seedPhrase: string;
  ipIdentity: number;
  identityIndex: number;
  cryptographicParameters: CryptographicParameters;
  credentialExists: (credentialId: string) => Promise<boolean> | boolean;
}): Promise<{ ok: true; usedIdentityNumbers: number[]; nextAccountNumber: number } | { ok: false; reason: string }> {
  let wallet: ConcordiumHdWallet;
  try { wallet = ConcordiumHdWallet.fromSeedPhrase(args.seedPhrase, TESTNET_NETWORK); }
  catch { return { ok: false, reason: 'invalid_seed' }; }
  const found: number[] = [];
  try {
    for (let credentialCounter = 0; credentialCounter <= MAX_CREDENTIAL_INDEX; credentialCounter++) {
      const credId = wallet.getCredentialId(args.ipIdentity, args.identityIndex, credentialCounter, {
        onChainCommitmentKey: args.cryptographicParameters.onChainCommitmentKey,
      }).toString('hex');
      if (await args.credentialExists(credId)) found.push(credentialCounter);
    }
  } catch { return { ok: false, reason: 'chain_lookup_failed' }; }
  if (found.length === 0) return { ok: false, reason: 'no_used_identity_numbers_on_chain' };
  const sorted = [...found].sort((a, b) => a - b);
  const expected = Array.from({ length: sorted.length }, (_, i) => i);
  if (JSON.stringify(sorted) !== JSON.stringify(expected)) return { ok: false, reason: 'non_contiguous_identity_numbers' };
  const next = sorted.length;
  if (next > MAX_CREDENTIAL_INDEX + 1) return { ok: false, reason: 'identity_exhausted' };
  return { ok: true, usedIdentityNumbers: sorted, nextAccountNumber: next };
}

export interface LocalMetadataInput {
  identityName?: string;
  nextAccountNumber: number;
  usedIdentityNumbers: number[];
  identityIndex: number;
  accountCredentialCounter: number;
  accountAddress: string;
  network?: string;
  walletId?: string;
  signingPublicKeyHex?: string;
}
export type LocalMetadata = Record<string, unknown> & {
  type: 'agenttrust-local-provisioning-metadata';
  network: string;
  identityName: string;
  nextAccountNumber: number;
  usedIdentityNumbers: number[];
  identityInputShapeValid: true;
  identityIndex: number;
  accountCredentialCounter: number;
  accountAddress: string;
};

/** Build the NON-SECRET metadata consumed by the existing recovery helper. */
export function buildLocalMetadata(args: LocalMetadataInput): LocalMetadata {
  const checked = assertLocalMetadataAllocation(args, args.identityIndex);
  if (!checked.ok) throw new Error(checked.reason);
  return {
    type: 'agenttrust-local-provisioning-metadata',
    network: args.network ?? TESTNET_CAIP2,
    identityName: typeof args.identityName === 'string' && args.identityName.length > 0 ? args.identityName : '(unnamed)',
    nextAccountNumber: args.nextAccountNumber,
    usedIdentityNumbers: [...args.usedIdentityNumbers],
    identityInputShapeValid: true,
    identityIndex: args.identityIndex,
    accountCredentialCounter: args.accountCredentialCounter,
    accountAddress: args.accountAddress,
    ...(args.walletId ? { walletId: args.walletId } : {}),
    ...(args.signingPublicKeyHex ? { signingPublicKeyHex: args.signingPublicKeyHex } : {}),
    note: 'No key material included. Derived locally; the node remains the final authority.',
  };
}

export function assertLocalMetadataAllocation(metadata: LocalMetadataInput, expectedIdentityIndex: number): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(metadata.nextAccountNumber) || metadata.nextAccountNumber < 0 || metadata.nextAccountNumber > MAX_CREDENTIAL_INDEX + 1) {
    return { ok: false, reason: 'next_account_number_invalid' };
  }
  const expectedUsed = Array.from({ length: metadata.nextAccountNumber }, (_, i) => i);
  if (JSON.stringify([...metadata.usedIdentityNumbers].sort((a, b) => a - b)) !== JSON.stringify(expectedUsed)) {
    return { ok: false, reason: 'used_identity_numbers_disagree' };
  }
  if (!Number.isInteger(metadata.identityIndex) || metadata.identityIndex !== expectedIdentityIndex) {
    return { ok: false, reason: 'identity_index_mismatch' };
  }
  if (!Number.isInteger(metadata.accountCredentialCounter) || !expectedUsed.includes(metadata.accountCredentialCounter)) {
    return { ok: false, reason: 'account_credential_counter_outside_used_set' };
  }
  if (normalizeAddress(metadata.accountAddress) === '') return { ok: false, reason: 'account_address_invalid' };
  return { ok: true };
}
