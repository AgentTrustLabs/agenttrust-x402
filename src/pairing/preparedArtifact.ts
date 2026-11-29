/**
 * Prepared-artifact handoff for Agent A step-1 credential deployment.
 *
 * LOCAL operator builds the UNSIGNED credential deployment from IdentityInput
 * (kept in memory). The artifact contains the SDK's unsigned deployment
 * (expiry + unsignedCdi), the digest the agent key must sign, and non-secret
 * bindings. It contains NO IdentityInput, PRF/idCredSecret, randomness, seed,
 * private key or recovery private key. The VPS validates it against its own
 * wallet / provisioning state and signs it with the agent key that stays on
 * the VPS. This module never signs and never broadcasts.
 */

import { createHash } from 'node:crypto';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from './agentCredentialDeployment.js';
import { MAX_IDENTITY_CREDENTIAL_NUMBER } from './agentProvisioning.js';

export const PREPARED_ARTIFACT_TYPE = 'agenttrust-prepared-credential-deployment';
export const PREPARED_ARTIFACT_SCHEMA = 1;

export interface PreparedArtifact {
  schemaVersion: typeof PREPARED_ARTIFACT_SCHEMA;
  type: typeof PREPARED_ARTIFACT_TYPE;
  createdAt: string;
  network: string;
  genesisHash: string;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  /** IDENTITY credential number for step 1 (agent number). */
  credentialIndex: number;
  step: 1;
  usedIdentityNumbers: number[];
  expectedAccountAddress: string;
  credentialId: string;
  recoveryPublicKeyHex: string;
  /** Agent PUBLIC key the VPS key store must hold (binding). */
  signingPublicKeyHex: string;
  /** Digest the VPS agent key signs; never a signature. */
  signDigestHex: string;
  expiryEpochSeconds: number;
  /** SDK unsigned deployment (expiry + unsignedCdi). ZK proofs are public. */
  deployment: { expiry: unknown; unsignedCdi: unknown };
  integrity: { algorithm: 'sha256'; digest: string };
}

export type ArtifactResult = { ok: true; artifact: PreparedArtifact } | { ok: false; reason: string };

const SECRET_KEYS = new Set([
  'prfkey', 'idcredsecret', 'idcredsec', 'randomness', 'seed', 'seedphrase',
  'privatekey', 'privatekeyhex', 'privatekeyder', 'privatepem', 'password',
  'backup', 'backuppassword', 'identityinput', 'identityobject', 'privateidobjectdata',
  'credentialholderinformation', 'idcredsecrand', 'prfrand', 'credcounterrand',
  'maxaccountsrand', 'attributesrand', 'mnemonic', 'secretkey', 'signingsecret',
]);

/** Canonical JSON (sorted keys) for a stable integrity digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function artifactDigest(artifact: unknown): string {
  const withoutIntegrity = { ...(artifact as Record<string, unknown>) };
  delete withoutIntegrity['integrity'];
  return createHash('sha256').update(canonicalJson(withoutIntegrity)).digest('hex');
}

function hasSecretField(value: unknown, path = ''): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = hasSecretField(value[i], `${path}[${i}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k.toLowerCase())) return `${path}.${k}`;
      const found = hasSecretField(v, `${path}.${k}`);
      if (found !== null) return found;
    }
  }
  if (typeof value === 'string' && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) return `${path} (PEM private key)`;
  return null;
}

export type CreateArtifactInput = Omit<PreparedArtifact, 'schemaVersion' | 'type' | 'createdAt' | 'network' | 'genesisHash' | 'integrity'> & {
  createdAt?: string;
};

export function createPreparedArtifact(input: CreateArtifactInput): PreparedArtifact {
  const artifact: PreparedArtifact = {
    schemaVersion: PREPARED_ARTIFACT_SCHEMA,
    type: PREPARED_ARTIFACT_TYPE,
    createdAt: input.createdAt ?? new Date().toISOString(),
    network: TESTNET_CAIP2,
    genesisHash: TESTNET_GENESIS_HASH,
    walletId: input.walletId,
    agentId: input.agentId,
    ownerWalletAddress: input.ownerWalletAddress,
    credentialIndex: input.credentialIndex,
    step: 1,
    usedIdentityNumbers: [...input.usedIdentityNumbers],
    expectedAccountAddress: input.expectedAccountAddress,
    credentialId: input.credentialId,
    recoveryPublicKeyHex: input.recoveryPublicKeyHex,
    signingPublicKeyHex: input.signingPublicKeyHex,
    signDigestHex: input.signDigestHex,
    expiryEpochSeconds: input.expiryEpochSeconds,
    deployment: input.deployment,
    integrity: { algorithm: 'sha256', digest: '' },
  };
  artifact.integrity.digest = artifactDigest(artifact);
  return artifact;
}

export interface ArtifactValidationContext {
  walletId: string;
  network: string;
  genesisHash: string;
  signingPublicKeyHex: string;
  agentId?: string;
  ownerWalletAddress?: string;
  expectedCredentialIndex?: number;
  recoveryPublicKeyHex?: string;
  accountAddress?: string | null;
  provisioningState?: string;
  knownDigests?: string[];
  nowSec?: () => number;
}

const ALLOWED_ARTIFACT_KEYS = new Set([
  'schemaVersion', 'type', 'createdAt', 'network', 'genesisHash', 'walletId',
  'agentId', 'ownerWalletAddress', 'credentialIndex', 'step', 'usedIdentityNumbers',
  'expectedAccountAddress', 'credentialId', 'recoveryPublicKeyHex',
  'signingPublicKeyHex', 'signDigestHex', 'expiryEpochSeconds', 'deployment', 'integrity',
]);

export function validatePreparedArtifact(raw: unknown, ctx: ArtifactValidationContext): ArtifactResult {
  const fail = (reason: string): ArtifactResult => ({ ok: false, reason });
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail('artifact is not an object');
  const secret = hasSecretField(raw);
  if (secret !== null) return fail(`artifact contains secret-like field at ${secret}`);
  const a = raw as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    if (!ALLOWED_ARTIFACT_KEYS.has(key)) return fail(`artifact has unexpected field ${key}`);
  }
  if (a['type'] !== PREPARED_ARTIFACT_TYPE) return fail('unexpected artifact type');
  if (a['schemaVersion'] !== PREPARED_ARTIFACT_SCHEMA) return fail('unsupported artifact schema version');
  if (a['step'] !== 1) return fail('only step-1 artifacts are supported');
  if (a['network'] !== ctx.network) return fail('artifact network does not match wallet network');
  const genesis = a['genesisHash'];
  if (typeof genesis !== 'string' || genesis.toLowerCase() !== ctx.genesisHash.toLowerCase()) return fail('artifact genesis does not match Testnet genesis');
  if (a['walletId'] !== ctx.walletId) return fail('artifact wallet id does not match --wallet');
  if (ctx.agentId !== undefined && a['agentId'] !== ctx.agentId) return fail('artifact agent id mismatch');
  if (ctx.ownerWalletAddress !== undefined && a['ownerWalletAddress'] !== ctx.ownerWalletAddress) return fail('artifact owner address mismatch');
  const index = a['credentialIndex'];
  if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > MAX_IDENTITY_CREDENTIAL_NUMBER) return fail('invalid identity credential number');
  const used = a['usedIdentityNumbers'];
  if (!Array.isArray(used) || used.some((n) => !Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_IDENTITY_CREDENTIAL_NUMBER)) return fail('invalid used identity numbers');
  if ((used as number[]).includes(index as number)) return fail('artifact allocates an identity number already marked used');
  if (ctx.expectedCredentialIndex !== undefined && ctx.expectedCredentialIndex !== index) {
    return fail('artifact credential index does not match the expected allocation');
  }
  const recovery = (index as number) + 1;
  if (recovery > MAX_IDENTITY_CREDENTIAL_NUMBER) return fail('identity number has no free recovery number');
  if (ctx.recoveryPublicKeyHex !== undefined && typeof a['recoveryPublicKeyHex'] === 'string' &&
      a['recoveryPublicKeyHex'].toLowerCase() !== ctx.recoveryPublicKeyHex.toLowerCase()) return fail('artifact recovery public key mismatch');
  if (typeof a['recoveryPublicKeyHex'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(a['recoveryPublicKeyHex'])) return fail('artifact recovery public key is not 64-hex');
  if (typeof a['signingPublicKeyHex'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(a['signingPublicKeyHex'])) return fail('artifact signing public key is not 64-hex');
  if (a['signingPublicKeyHex'].toLowerCase() !== ctx.signingPublicKeyHex.toLowerCase()) return fail('artifact signing public key does not match VPS wallet key');
  if (typeof a['signDigestHex'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(a['signDigestHex'])) return fail('artifact sign digest is not 64-hex');
  if (typeof a['credentialId'] !== 'string' || a['credentialId'].length === 0) return fail('artifact credential id missing');
  if (typeof a['expectedAccountAddress'] !== 'string' || a['expectedAccountAddress'].length === 0) return fail('artifact expected account missing');
  if (ctx.accountAddress !== undefined && ctx.accountAddress !== null && ctx.accountAddress.toLowerCase() !== String(a['expectedAccountAddress']).toLowerCase()) {
    return fail('artifact expected account differs from the wallet record');
  }
  const expiry = a['expiryEpochSeconds'];
  if (!Number.isSafeInteger(expiry)) return fail('artifact expiry is invalid');
  const now = ctx.nowSec !== undefined ? Math.floor(ctx.nowSec()) : Math.floor(Date.now() / 1000);
  if ((expiry as number) <= now) return fail('artifact expired');
  if (ctx.provisioningState !== undefined && ['submitted', 'unknown', 'confirmed', 'payment_ready'].includes(ctx.provisioningState)) {
    return fail(`provisioning state ${ctx.provisioningState} does not permit a fresh prepared artifact`);
  }
  const integrity = a['integrity'];
  if (!integrity || typeof integrity !== 'object' || Array.isArray(integrity)) return fail('artifact integrity missing');
  const alg = (integrity as Record<string, unknown>)['algorithm'];
  const digest = (integrity as Record<string, unknown>)['digest'];
  if (alg !== 'sha256' || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return fail('artifact integrity fields invalid');
  if (artifactDigest(raw) !== digest) return fail('artifact payload digest mismatch');
  if (ctx.knownDigests?.includes(String(a['signDigestHex']))) return fail('artifact replay: sign digest already recorded');
  return { ok: true, artifact: raw as unknown as PreparedArtifact };
}
