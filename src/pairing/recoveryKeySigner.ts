/**
 * Load an Ed25519 recovery private key from a PKCS#8 PEM file and return a
 * signer with the same `signDigest` shape as the agent wallet signer.
 *
 * The credential hash of a step-2 recovery credential (`proof_acc_sk`) must
 * be signed by the NEW credential's own key — the recovery key — not by the
 * agent key. The node verifies `proof_acc_sk` against the credential's
 * public keys (`cdv.cred_key_info.keys`), so an agent-key signature is
 * rejected as `InvalidCredentials` (see
 * `~/workspace/agenttrust-audit-review/step2-root-cause-signer-2026-11-24.md`).
 *
 * Fail-closed:
 * - the file must exist and have mode 0600;
 * - the PEM must parse as an Ed25519 PKCS#8 private key;
 * - the derived public key must match the expected recovery public key
 *   (`--recovery-key`), case-insensitively.
 *
 * The private key material is never logged, printed, or returned. Only the
 * derived public key is compared (it is public), and only a match/mismatch
 * is reported — never the key bytes.
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export interface RecoveryKeySigner {
  /** Sign a 32-byte digest; returns `{ 0: { 0: signatureHex } }` like the agent signer. */
  signDigest(digest: Uint8Array): { 0: { 0: string } };
  /** The derived recovery public key (hex), for confirmation only. */
  publicKeyHex: string;
}

export function loadRecoveryKeySigner(
  recoveryKeyFile: string,
  expectedRecoveryPublicKeyHex: string,
): RecoveryKeySigner {
  let mode: number;
  try {
    mode = statSync(recoveryKeyFile).mode & 0o777;
  } catch {
    throw new Error(`recovery key file ${recoveryKeyFile} is not readable`);
  }
  if (mode !== 0o600) {
    throw new Error(
      `recovery key file ${recoveryKeyFile} has mode ${mode.toString(8)} (must be 0600); run: chmod 600 ${recoveryKeyFile}`,
    );
  }
  const pem = readFileSync(recoveryKeyFile, 'utf8');
  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new Error(`recovery key file ${recoveryKeyFile} is not a valid PKCS#8 PEM private key`);
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `recovery key file ${recoveryKeyFile} is not an Ed25519 private key (type: ${privateKey.asymmetricKeyType})`,
    );
  }
  // Derive the public key and verify it matches the expected recovery key.
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) {
    throw new Error(`recovery key file ${recoveryKeyFile}: could not derive the public key`);
  }
  const derivedHex = Buffer.from(jwk.x, 'base64url').toString('hex');
  if (derivedHex.toLowerCase() !== expectedRecoveryPublicKeyHex.toLowerCase()) {
    throw new Error(
      `recovery key file ${recoveryKeyFile} does not match --recovery-key ${expectedRecoveryPublicKeyHex.slice(0, 16)}… (derived public key differs) — refusing to sign`,
    );
  }
  return {
    publicKeyHex: derivedHex,
    signDigest(digest: Uint8Array): { 0: { 0: string } } {
      // Ed25519 is pure EdDSA: the algorithm is null; the digest is signed as-is.
      const sig = cryptoSign(null, Buffer.from(digest), privateKey);
      return { 0: { 0: sig.toString('hex') } };
    },
  };
}
