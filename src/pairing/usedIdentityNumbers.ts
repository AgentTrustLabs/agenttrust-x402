/**
 * Local, operator-assisted discovery of used IDENTITY credential numbers.
 *
 * Concordium does not publish identity credential numbers on chain. The
 * official mobile-wallet backup records the next account number for each
 * identity; this module reads ONLY that number (used = 0..next-1) from a
 * backup that the operator decrypts LOCALLY with the SDK helper. No secret
 * leaves the process, nothing is logged from the backup, and no chain call
 * or transaction is involved.
 *
 * The result is evidence for `--used-indexes`; the node remains the final
 * authority at submission. An empty local database is never treated as
 * proof that an identity number is free.
 */

import { readFileSync, statSync } from 'node:fs';
import { MAX_IDENTITY_CREDENTIAL_NUMBER } from './agentProvisioning.js';
import { validateIdentityInput } from './agentCredentialDeployment.js';

export type UsedIndexesResult =
  | { ok: true; used: number[] }
  | { ok: false; reason: string };

export type BackupUsedResult =
  | { ok: true; used: number[]; identityName: string; nextAccountNumber: number }
  | { ok: false; reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Local operator files holding wallet material must be 0600 regular files. */
export function backupFileProblem(path: string): string | null {
  let stat;
  try { stat = statSync(path); }
  catch { return `file not readable: ${path}`; }
  if (!stat.isFile()) return `not a regular file: ${path}`;
  const mode = stat.mode & 0o777;
  if (mode !== 0o600) return `file mode ${mode.toString(8)} is not 0600: ${path}`;
  return null;
}

/**
 * Read a local 0600 password file. The password is never logged, placed in
 * argv, or transmitted. One trailing newline is stripped.
 */
export function readPasswordFile(path: string): { ok: true; password: string } | { ok: false; reason: string } {
  const problem = backupFileProblem(path);
  if (problem !== null) return { ok: false, reason: problem };
  try {
    const raw = readFileSync(path, 'utf8');
    return { ok: true, password: raw.replace(/\r?\n$/, '') };
  } catch (e) {
    return { ok: false, reason: `cannot read password file: ${(e as Error)?.message ?? e}` };
  }
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Parse the operator's explicit CSV with strict validation (no silent skips). */
export function parseUsedIndexesArg(raw: string): UsedIndexesResult {
  const used: number[] = [];
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, reason: `used index ${JSON.stringify(trimmed)} is not a non-negative integer` };
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_IDENTITY_CREDENTIAL_NUMBER) {
      return { ok: false, reason: `used index ${n} is outside 0..${MAX_IDENTITY_CREDENTIAL_NUMBER}` };
    }
    if (!used.includes(n)) used.push(n);
  }
  return { ok: true, used };
}

export interface LocalProvisioningMetadata {
  identityName: string;
  nextAccountNumber: number;
  usedIdentityNumbers: number[];
  identityIndex?: number;
  accountCredentialCounter?: number;
  accountAddress?: string;
  walletId?: string;
  signingPublicKeyHex?: string;
}

/**
 * Read the NON-SECRET metadata produced by scripts/inspect-wallet-backup.mts.
 * This file never contains IdentityInput or key material. A remote process
 * may use it only to bind the local inspection to the correct wallet/state.
 */
export function readLocalProvisioningMetadata(
  path: string,
  expectedNetwork: string,
): { ok: true; metadata: LocalProvisioningMetadata } | { ok: false; reason: string } {
  const problem = backupFileProblem(path);
  if (problem !== null) return { ok: false, reason: problem };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return { ok: false, reason: 'local metadata is not valid JSON' }; }
  if (!isObject(raw)) return { ok: false, reason: 'local metadata is not an object' };
  if (raw['type'] !== 'agenttrust-local-provisioning-metadata') return { ok: false, reason: 'unexpected local metadata type' };
  if (raw['network'] !== expectedNetwork) return { ok: false, reason: `local metadata network ${String(raw['network'])} does not match ${expectedNetwork}` };
  if (raw['identityInputShapeValid'] !== true) return { ok: false, reason: 'local metadata did not validate the IdentityInput shape' };
  const next = raw['nextAccountNumber'];
  if (!Number.isSafeInteger(next) || (next as number) < 0 || (next as number) > MAX_IDENTITY_CREDENTIAL_NUMBER + 1) {
    return { ok: false, reason: 'local metadata nextAccountNumber is invalid' };
  }
  const used = raw['usedIdentityNumbers'];
  if (!Array.isArray(used) || used.some((n) => !Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_IDENTITY_CREDENTIAL_NUMBER)) {
    return { ok: false, reason: 'local metadata usedIdentityNumbers is invalid' };
  }
  const expectedUsed = Array.from({ length: next as number }, (_, i) => i);
  if (JSON.stringify([...used].sort((a, b) => a - b)) !== JSON.stringify(expectedUsed)) {
    return { ok: false, reason: 'local metadata usedIdentityNumbers disagrees with nextAccountNumber' };
  }
  for (const key of ['walletId', 'signingPublicKeyHex'] as const) {
    const v = raw[key];
    if (v !== undefined && (typeof v !== 'string' || v.length === 0)) return { ok: false, reason: `local metadata ${key} is invalid` };
  }
  return {
    ok: true,
    metadata: {
      identityName: typeof raw['identityName'] === 'string' ? raw['identityName'] : '(unnamed)',
      nextAccountNumber: next as number,
      usedIdentityNumbers: [...used] as number[],
      ...(Number.isInteger(raw['identityIndex']) ? { identityIndex: raw['identityIndex'] as number } : {}),
      ...(Number.isInteger(raw['accountCredentialCounter']) ? { accountCredentialCounter: raw['accountCredentialCounter'] as number } : {}),
      ...(typeof raw['accountAddress'] === 'string' ? { accountAddress: raw['accountAddress'] } : {}),
      ...(typeof raw['walletId'] === 'string' ? { walletId: raw['walletId'] } : {}),
      ...(typeof raw['signingPublicKeyHex'] === 'string' ? { signingPublicKeyHex: raw['signingPublicKeyHex'] } : {}),
    },
  };
}

/** Explicit and backup-derived evidence must agree; never merge silently. */
export function mergeUsedIndexes(
  explicit: number[] | undefined,
  derived: number[],
): UsedIndexesResult {
  if (explicit === undefined) return { ok: true, used: derived };
  const a = [...explicit].sort((x, y) => x - y);
  const b = [...derived].sort((x, y) => x - y);
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    return { ok: false, reason: 'explicit --used-indexes disagrees with the wallet backup; resolve before provisioning' };
  }
  return { ok: true, used: derived };
}

function sameIdentity(ownerIdentity: Record<string, unknown>, candidate: Record<string, unknown>): boolean {
  const ownerProvider = ownerIdentity['identityProvider'];
  const candidateProvider = candidate['identityProvider'];
  if (!isObject(ownerProvider) || !isObject(candidateProvider)) return false;
  const ownerIp = isObject(ownerProvider['ipInfo']) ? ownerProvider['ipInfo']['ipIdentity'] : undefined;
  const candidateIp = isObject(candidateProvider['ipInfo']) ? candidateProvider['ipInfo']['ipIdentity'] : undefined;
  if (typeof ownerIp !== 'number' || ownerIp !== candidateIp) return false;
  const ownerObject = ownerIdentity['identityObject'];
  const candidateObject = candidate['identityObject'];
  if (!isObject(ownerObject) || !isObject(candidateObject)) return false;
  return stable(ownerObject) === stable(candidateObject);
}

export type SelectedIdentityResult =
  | { ok: true; identity: Record<string, unknown>; name: string }
  | { ok: false; reason: string };

/**
 * Select ONE identity from a DECRYPTED official mobile-wallet backup.
 * Multiple identities require an explicit name; nothing is guessed.
 */
export function selectBackupIdentity(
  backup: unknown,
  name?: string,
): SelectedIdentityResult {
  if (!isObject(backup) || backup['type'] !== 'concordium-mobile-wallet-data' || !Array.isArray(backup['identities'])) {
    return { ok: false, reason: 'not a concordium-mobile-wallet-data export' };
  }
  const identities = backup['identities'].filter((i): i is Record<string, unknown> => isObject(i));
  if (name !== undefined) {
    const matches = identities.filter((i) => i['name'] === name);
    if (matches.length === 0) return { ok: false, reason: 'no identity in the backup has the requested name' };
    if (matches.length > 1) return { ok: false, reason: 'more than one identity has the requested name' };
    return { ok: true, identity: matches[0] as Record<string, unknown>, name };
  }
  if (identities.length === 0) return { ok: false, reason: 'backup has no identities' };
  if (identities.length > 1) return { ok: false, reason: 'backup has multiple identities — supply --wallet-identity-name' };
  const only = identities[0] as Record<string, unknown>;
  return { ok: true, identity: only, name: typeof only['name'] === 'string' ? only['name'] : '(unnamed)' };
}

export type IdentityInputResult =
  | { ok: true; identityInput: Record<string, unknown> }
  | { ok: false; reason: string };

/**
 * Build an IdentityInput for the official SDK builder from the selected
 * identity in a decrypted mobile-wallet backup. The material is used in
 * memory only — never written, logged, or transmitted.
 */
export function identityInputFromBackupIdentity(identity: Record<string, unknown>): IdentityInputResult {
  const privateData = identity['privateIdObjectData'];
  if (!isObject(privateData)) return { ok: false, reason: 'identity has no privateIdObjectData' };
  const aci = privateData['aci'];
  if (!isObject(aci)) return { ok: false, reason: 'identity privateIdObjectData has no aci' };
  const holder = aci['credentialHolderInformation'];
  if (!isObject(holder)) return { ok: false, reason: 'identity aci has no credentialHolderInformation' };
  const candidate = {
    identityProvider: identity['identityProvider'],
    identityObject: identity['identityObject'],
    prfKey: aci['prfKey'],
    idCredSecret: holder['idCredSecret'],
    randomness: privateData['randomness'],
  };
  const problem = validateIdentityInput(candidate);
  if (problem !== null) return { ok: false, reason: `IdentityInput shape invalid: ${problem}` };
  return { ok: true, identityInput: candidate };
}

/** Derive used identity numbers from a DECRYPTED mobile-wallet export. */
export function usedIdentityNumbersFromMobileWalletExport(
  backup: unknown,
  ownerIdentity: unknown,
): BackupUsedResult {
  if (!isObject(backup) || backup['type'] !== 'concordium-mobile-wallet-data' || !Array.isArray(backup['identities'])) {
    return { ok: false, reason: 'not a concordium-mobile-wallet-data export' };
  }
  if (!isObject(ownerIdentity)) return { ok: false, reason: 'owner identity is not an object' };
  const matches = backup['identities'].filter((i): i is Record<string, unknown> => isObject(i) && sameIdentity(ownerIdentity, i));
  if (matches.length === 0) return { ok: false, reason: 'no identity in the backup matches the owner IdentityInput' };
  if (matches.length > 1) return { ok: false, reason: 'more than one identity in the backup matches; refusing ambiguous allocation' };
  const matched = matches[0] as Record<string, unknown>;
  return usedIdentityNumbersFromBackupIdentity(matched);
}

/** Derive used identity numbers from a single selected backup identity. */
export function usedIdentityNumbersFromBackupIdentity(
  identity: Record<string, unknown>,
): BackupUsedResult {
  const next = identity['nextAccountNumber'];
  if (!Number.isSafeInteger(next) || (next as number) < 0 || (next as number) > MAX_IDENTITY_CREDENTIAL_NUMBER + 1) {
    return { ok: false, reason: `identity nextAccountNumber is outside 0..${MAX_IDENTITY_CREDENTIAL_NUMBER + 1}` };
  }
  const used = Array.from({ length: next as number }, (_, i) => i);
  const name = identity['name'];
  return { ok: true, used, identityName: typeof name === 'string' && name.length > 0 ? name : '(unnamed)', nextAccountNumber: next as number };
}
