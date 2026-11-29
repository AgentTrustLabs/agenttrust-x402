/** Signed step-1 deployment artifact: binds Agent A signature without broadcast. */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from './agentCredentialDeployment.js';

export const SIGNED_STEP1_ARTIFACT_TYPE = 'agenttrust-signed-step1-credential-deployment';
export const SIGNED_STEP1_ARTIFACT_SCHEMA = 1;

export interface SignedStep1ArtifactInput {
  createdAt: string;
  attemptId: string;
  walletId: string;
  agentId: string;
  ownerWalletAddress: string;
  credentialIndex: number;
  recoveryPublicKeyHex: string;
  expectedAccountAddress: string;
  credentialId: string;
  signingPublicKeyHex: string;
  signDigestHex: string;
  signatureHex: string;
  expiryEpochSeconds: number;
  deployment: { expiry: unknown; unsignedCdi: unknown };
  serializedSignedPayload: string;
  transactionHash: string;
}
export type SignedStep1Artifact = SignedStep1ArtifactInput & {
  schemaVersion: typeof SIGNED_STEP1_ARTIFACT_SCHEMA;
  type: typeof SIGNED_STEP1_ARTIFACT_TYPE;
  network: typeof TESTNET_CAIP2;
  genesisHash: typeof TESTNET_GENESIS_HASH;
  integrity: { algorithm: 'sha256'; digest: string };
};

function canonical(value: unknown): string {
  if (typeof value === 'bigint') return `{"$bigint":${JSON.stringify(value.toString())}}`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function verifyAgentStep1Signature(publicKeyHex: string, digestHex: string, signatureHex: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex) || !/^[0-9a-fA-F]{64}$/.test(digestHex) || !/^[0-9a-fA-F]{128}$/.test(signatureHex)) return false;
  try {
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(digestHex, 'hex'), key, Buffer.from(signatureHex, 'hex'));
  } catch { return false; }
}

export function createSignedStep1Artifact(input: SignedStep1ArtifactInput): SignedStep1Artifact {
  if (!verifyAgentStep1Signature(input.signingPublicKeyHex, input.signDigestHex, input.signatureHex)) {
    throw new Error('agent step-1 signature does not verify against signing public key');
  }
  const base = {
    schemaVersion: SIGNED_STEP1_ARTIFACT_SCHEMA as 1,
    type: SIGNED_STEP1_ARTIFACT_TYPE as typeof SIGNED_STEP1_ARTIFACT_TYPE,
    network: TESTNET_CAIP2 as typeof TESTNET_CAIP2,
    genesisHash: TESTNET_GENESIS_HASH as typeof TESTNET_GENESIS_HASH,
    createdAt: input.createdAt,
    attemptId: input.attemptId,
    walletId: input.walletId,
    agentId: input.agentId,
    ownerWalletAddress: input.ownerWalletAddress,
    credentialIndex: input.credentialIndex,
    recoveryPublicKeyHex: input.recoveryPublicKeyHex,
    expectedAccountAddress: input.expectedAccountAddress,
    credentialId: input.credentialId,
    signingPublicKeyHex: input.signingPublicKeyHex,
    signDigestHex: input.signDigestHex,
    signatureHex: input.signatureHex,
    expiryEpochSeconds: input.expiryEpochSeconds,
    deployment: input.deployment,
    serializedSignedPayload: input.serializedSignedPayload,
    transactionHash: input.transactionHash,
    integrity: { algorithm: 'sha256' as const, digest: '' },
  };
  const withoutIntegrity = { ...base } as Record<string, unknown>;
  delete withoutIntegrity['integrity'];
  base.integrity.digest = createHash('sha256').update(canonical(withoutIntegrity)).digest('hex');
  return base;
}
