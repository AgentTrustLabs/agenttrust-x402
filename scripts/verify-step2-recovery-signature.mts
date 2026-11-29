/**
 * Verify the step-2 recovery-credential signature LOCALLY (no broadcast, no
 * chain write, no state change).
 *
 * The credential hash (`proof_acc_sk`) of a step-2 recovery credential must
 * be signed by the RECOVERY key, not the agent key. This script checks, for
 * a given pre-built unsigned CDI:
 *
 *   1. The recovery-key signature over the credential hash verifies against
 *      the recovery PUBLIC key (--recovery-key).
 *   2. The same signature does NOT verify against the agent PUBLIC key
 *      (--agent-key) — i.e. the wrong key was not used.
 *   3. The node's own `verify_cdi` (Rust, concordium-base) returns Ok(())
 *      for the signed credential — i.e. the proof AND the signature are
 *      valid, and a broadcast with this signature would not be rejected
 *      as InvalidCredentials for the credential-hash signature.
 *
 * The recovery PRIVATE key is loaded from a 0600 PEM via
 * --recovery-key-file and is never printed, logged, or written anywhere.
 * Only the signature (public once broadcast) and the public keys are
 * handled. Exit 0 only if all three checks pass.
 *
 * Usage:
 *   node node_modules/tsx/dist/cli.mjs scripts/verify-step2-recovery-signature.mts \
 *     --prebuilt-cdi /home/ubuntu/step2-cdi-existing-account.json \
 *     --recovery-key-file /home/ubuntu/.config/agenttrust/agent-a-recovery.pem \
 *     --recovery-key b3183b12... \
 *     --agent-key 6d431f20... \
 *     --address 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E \
 *     [--proof-check /home/ubuntu/cdi-builder/target/release/proof-check] \
 *     [--identity /home/ubuntu/.config/agenttrust/agent-a-identity-v3-cred2.json] \
 *     [--crypto-params /home/ubuntu/.config/agenttrust/testnet-crypto-params.json]
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { AccountAddress, getCredentialForExistingAccountSignDigest } from '@concordium/web-sdk';
import { loadRecoveryKeySigner } from '../src/pairing/recoveryKeySigner.js';

function fail(message: string): never {
  console.error(`verify-step2-recovery-signature: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) fail(`unexpected argument: ${a}`);
    const key = a.slice(2);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) fail(`--${key} needs a value`);
    out[key] = value;
  }
  return out;
}

function required(args: Record<string, string>, key: string): string {
  const v = args[key];
  if (v === undefined) fail(`--${key} is required`);
  return v;
}

function ed25519PubKeyFromHex(hex: string) {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') },
    format: 'jwk',
  });
}

function runProofCheck(
  proofCheckBin: string,
  identityFile: string,
  cryptoParamsFile: string,
  prebuiltCdiFile: string,
  address: string,
  signatureHex: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    execFile(
      proofCheckBin,
      [identityFile, cryptoParamsFile, prebuiltCdiFile, address, signatureHex],
      { timeout: 120_000 },
      (error, stdout, stderr) => {
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: error === null ? 0 : (error as { code?: number }).code ?? 1,
        });
      },
    );
  });
}

const args = parseArgs(process.argv.slice(2));
const prebuiltCdiFile = required(args, 'prebuilt-cdi');
const recoveryKeyFile = required(args, 'recovery-key-file');
const recoveryKey = required(args, 'recovery-key');
const agentKey = required(args, 'agent-key');
const address = required(args, 'address');
const proofCheckBin = args['proof-check'] ?? '/home/ubuntu/cdi-builder/target/release/proof-check';
const identityFile = args['identity'] ?? '/home/ubuntu/.config/agenttrust/agent-a-identity-v3-cred2.json';
const cryptoParamsFile = args['crypto-params'] ?? '/home/ubuntu/.config/agenttrust/testnet-crypto-params.json';

if (!/^[0-9a-fA-F]{64}$/.test(recoveryKey)) fail('--recovery-key must be a 64-hex public key');
if (!/^[0-9a-fA-F]{64}$/.test(agentKey)) fail('--agent-key must be a 64-hex public key');

// 1. Load the pre-built unsigned CDI and compute the sign digest exactly as
//    the deploy script does (SDK getCredentialForExistingAccountSignDigest).
const prebuilt = JSON.parse(readFileSync(prebuiltCdiFile, 'utf8')) as {
  unsignedCdi: unknown;
};
if (!prebuilt.unsignedCdi) fail('pre-built CDI file has no unsignedCdi');
// The SDK returns the digest as raw bytes (Uint8Array) and expects an
// AccountAddress object, not a base58 string — passing the string produces
// a wrong digest. Convert exactly as buildRecoveryCredentialFromPrebuilt does.
const digestBytes = getCredentialForExistingAccountSignDigest(
  prebuilt.unsignedCdi as never,
  AccountAddress.fromBase58(address) as never,
);
const digestHex = Buffer.from(digestBytes).toString('hex');
console.log(`sign digest: ${digestHex}`);

// 2. Load the recovery signer (0600 PEM; derived public key must match
//    --recovery-key) and sign the digest with the RECOVERY key.
let recoverySigner;
try {
  recoverySigner = loadRecoveryKeySigner(recoveryKeyFile, recoveryKey);
} catch (e) {
  fail((e as Error).message);
}
const signatureHex = recoverySigner.signDigest(Buffer.from(digestHex, 'hex'))[0][0];
if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) fail('recovery signature is not 128 hex chars');
console.log(`recovery signature: ${signatureHex.slice(0, 16)}…${signatureHex.slice(-8)} (128 hex)`);

const digestBuf = Buffer.from(digestHex, 'hex');
const sigBytes = Buffer.from(signatureHex, 'hex');

// 3. Check 1: signature verifies against the RECOVERY public key.
const recoveryPubKey = ed25519PubKeyFromHex(recoveryKey);
const validRecovery = cryptoVerify(null, digestBuf, recoveryPubKey, sigBytes);
console.log(`check 1 — signature valid vs recovery key ${recoveryKey.slice(0, 16)}…: ${validRecovery ? 'PASS' : 'FAIL'}`);
if (!validRecovery) fail('recovery signature does not verify against the recovery public key');

// 4. Check 2: the same signature must NOT verify against the AGENT key.
const agentPubKey = ed25519PubKeyFromHex(agentKey);
const validAgent = cryptoVerify(null, digestBuf, agentPubKey, sigBytes);
console.log(`check 2 — signature valid vs agent key ${agentKey.slice(0, 16)}…: ${validAgent ? 'FAIL (wrong key!)' : 'PASS (correctly invalid)'}`);
if (validAgent) fail('recovery signature verifies against the AGENT key — the wrong key was used');

// 5. Check 3: the node's own verify_cdi with the real recovery signature.
const proof = await runProofCheck(proofCheckBin, identityFile, cryptoParamsFile, prebuiltCdiFile, address, signatureHex);
const proofOut = (proof.stdout + proof.stderr).trim();
console.log(`check 3 — verify_cdi: ${proofOut.split('\n')[0] ?? ''}`);
if (proof.code !== 0 || !proofOut.includes('verify_cdi: Ok(())')) {
  console.log(proofOut);
  fail('verify_cdi did not return Ok(()) with the recovery signature');
}

console.log('');
console.log('ALL CHECKS PASS — the recovery signature is valid and verify_cdi returns Ok(()).');
console.log('A broadcast with this signature would not be rejected for the credential-hash signature.');
