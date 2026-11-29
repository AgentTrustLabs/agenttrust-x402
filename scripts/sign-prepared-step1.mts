/**
 * Sign an existing prepared step-1 credential deployment with Agent A's
 * dedicated signing service. No owner/sponsor key, no broadcast, no DB state
 * transition. Writes a protected signed artifact for the submission flow.
 */
import { existsSync, openSync, writeFileSync, closeSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  AccountAddress,
  getAccountAddress,
  getCredentialDeploymentTransactionHash,
  getCredentialDeploymentSignDigest,
  serializeCredentialDeploymentPayload,
} from '@concordium/web-sdk';
import { AgentSigningServiceClient } from '../src/pairing/agentSigningService.js';
import { deserializeStep1Build } from '../src/pairing/agentProvisioning.js';
import {
  createSignedStep1Artifact,
  verifyAgentStep1Signature,
} from '../src/pairing/signedStep1Artifact.js';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH } from '../src/pairing/agentCredentialDeployment.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
function value(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) return undefined;
  return v;
}
function fail(message: string): never { console.error(`sign-prepared-step1: ${message}`); process.exit(1); }

const attemptId = value('--attempt-id');
const outPath = value('--out');
const stateDir = value('--state-dir') ?? '/home/ubuntu/agenttrust-e2e-staging/state';
if (!attemptId || !outPath) {
  console.error('usage: npx tsx scripts/sign-prepared-step1.mts --attempt-id <id> --out <signed-artifact.json> [--state-dir <dir>]');
  process.exit(2);
}
const out = resolve(outPath);
if (out.startsWith(REPO_ROOT + '/')) fail('--out must be outside the repository');
if (!existsSync(dirname(out))) fail('--out directory does not exist');
if (existsSync(out)) fail('--out already exists; refusing to overwrite signed artifact');

const secret = process.env.AGENT_SIGNING_SECRET;
if (!secret || !/^[0-9a-fA-F]{64,}$/.test(secret)) fail('AGENT_SIGNING_SECRET must be loaded from protected local env; no secret in argv');

const provDb = new DatabaseSync(`${stateDir}/provisioning.db`, { readOnly: true });
const walletDb = new DatabaseSync(`${stateDir}/wallets.db`, { readOnly: true });
let attempt: Record<string, unknown> | undefined;
try {
  attempt = provDb.prepare('select * from provisioning_attempts where attempt_id = ?').get(attemptId) as Record<string, unknown> | undefined;
} catch (e) { fail(`provisioning attempt read failed: ${(e as Error).message}`); }
if (!attempt) fail(`provisioning attempt ${attemptId} not found`);
if (attempt['state'] !== 'prepared') fail(`attempt state is ${String(attempt['state'])}, not prepared`);
if (attempt['network'] !== TESTNET_CAIP2) fail('attempt is not Testnet');
if (attempt['tx_hash'] !== null) fail('attempt already has a tx hash; refusing to sign a submission candidate');

const walletId = String(attempt['wallet_id']);
const build = deserializeStep1Build(String(attempt['build_json']));
if (!build) fail('stored build is unreadable');
if (!Number.isInteger(build.expiryEpochSeconds) || build.expiryEpochSeconds <= Math.floor(Date.now() / 1000)) fail('prepared build expired');

let walletRow: Record<string, unknown> | undefined;
try {
  walletRow = walletDb.prepare('select wallet_id,agent_id,owner_wallet_address,network,signing_public_key,status,deployment_status from agent_wallets where wallet_id = ?').get(walletId) as Record<string, unknown> | undefined;
} catch (e) { fail(`wallet read failed: ${(e as Error).message}`); }
if (!walletRow) fail(`wallet ${walletId} not found`);
if (walletRow['network'] !== TESTNET_CAIP2) fail('wallet is not Testnet');
if (walletRow['agent_id'] !== attempt['agent_id']) fail('wallet agent id mismatch');
if (String(walletRow['owner_wallet_address']).toLowerCase() !== String(attempt['owner_wallet_address']).toLowerCase()) fail('wallet owner mismatch');
if (walletRow['status'] === 'revoked' || walletRow['status'] === 'paused' || walletRow['status'] === 'recovery_required') fail(`wallet status ${String(walletRow['status'])} cannot sign`);
// A failed previous attempt is not terminal (deploy script: fix the cause, then re-run the same step). Only a live deployment (step1/step2_deployed) blocks a retry.
if (walletRow['deployment_status'] !== 'not_deployed' && walletRow['deployment_status'] !== 'failed') fail('wallet already has a deployment status');
const walletPub = String(walletRow['signing_public_key']);
const attemptPub = String(attempt['agent_public_key_hex'] ?? '');
if (!/^[0-9a-fA-F]{64}$/.test(walletPub) || walletPub.toLowerCase() !== attemptPub.toLowerCase()) fail('wallet/attempt signing public key mismatch');

const digest = Buffer.from(getCredentialDeploymentSignDigest(build.deployment)).toString('hex');
if (digest !== String(attempt['sign_digest_hex'])) fail('SDK deployment digest differs from prepared artifact');
const credId = build.credentialId;
if (credId !== String(attempt['credential_id'])) fail('credential id differs from prepared artifact');
const expectedAddress = AccountAddress.toBase58(getAccountAddress(credId));
if (expectedAddress !== String(attempt['expected_account_address'])) fail('expected account differs from credential id');

const client = new AgentSigningServiceClient({
  socketPath: `${stateDir}/agent-signing.sock`,
  authorizationSecret: secret,
});
const signer = client.load(walletId);
if (!signer || signer.publicKeyHex.toLowerCase() !== walletPub.toLowerCase()) fail('agent signing service key does not match wallet record');

let signatureHex: string;
try {
  const signature = signer.signDigest(Uint8Array.from(Buffer.from(digest, 'hex')));
  signatureHex = signature[0][0];
} catch (e) { fail(`agent signing service refused: ${(e as Error).message}`); }
if (!verifyAgentStep1Signature(walletPub, digest, signatureHex)) fail('signature verification failed');

// rawPayload for sendCredentialDeploymentTransaction: CDI + signatures only. The ForSubmission serializer returns the full block-item transaction and is rejected by the node.
const serialized = serializeCredentialDeploymentPayload([signatureHex], build.deployment);
const txHash = getCredentialDeploymentTransactionHash(build.deployment, [signatureHex]);
const artifact = createSignedStep1Artifact({
  createdAt: new Date().toISOString(),
  attemptId,
  walletId,
  agentId: String(attempt['agent_id']),
  ownerWalletAddress: String(attempt['owner_wallet_address']),
  credentialIndex: Number(attempt['identity_credential_index']),
  recoveryPublicKeyHex: String(attempt['recovery_public_key_hex'] ?? ''),
  expectedAddress,
  credentialId: credId,
  signingPublicKeyHex: walletPub,
  signDigestHex: digest,
  signatureHex,
  expiryEpochSeconds: build.expiryEpochSeconds,
  deployment: build.deployment,
  serializedSignedPayload: Buffer.from(serialized).toString('base64'),
  transactionHash: txHash,
});

let fd = -1;
try {
  fd = openSync(out, 'wx', 0o600);
  writeFileSync(fd, JSON.stringify(artifact, null, 2), 'utf8');
  closeSync(fd); fd = -1;
} catch (e) {
  if (fd >= 0) { try { closeSync(fd); } catch {} }
  fail(`signed artifact write failed: ${(e as Error).message}`);
}
provDb.close(); walletDb.close();
console.log('step-1 signing PASS — no broadcast');
console.log(`  attempt:          ${attemptId}`);
console.log(`  public key:       ${walletPub}`);
console.log(`  digest:           ${digest}`);
console.log(`  signature verified: true`);
console.log(`  expected account: ${expectedAddress}`);
console.log(`  precomputed hash: ${txHash}`);
console.log(`  signed artifact:  ${out} (0600)`);
