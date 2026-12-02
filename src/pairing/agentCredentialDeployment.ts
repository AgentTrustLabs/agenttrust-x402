/**
 * Credential deployment builder for dedicated agent wallets (NO BROADCAST).
 *
 * Builds the two on-chain steps that turn a locally provisioned agent wallet
 * (an Ed25519 signing identity, `accountAddress: null`) into a real
 * Concordium Testnet account — and stops before broadcast. Nothing in this
 * module signs with a real key, submits a transaction, funds an account, or
 * touches the network. The deployment command (see
 * `agentCredentialDeploymentCommand()`) performs signing (via the agent
 * signing service) and submission only after the owner supplies the missing
 * identity input and explicitly approves the broadcast.
 *
 * SDK NOTE — `@concordium/node-sdk` is NOT installed in this repo, so this
 * module uses the equivalent builders from the installed
 * `@concordium/web-sdk` v12 (same upstream implementation):
 * `createCredentialDeploymentPayload` (the payload step of the node-sdk's
 * `createCredentialDeploymentTransaction`), `getCredentialDeploymentSignDigest`
 * (the node-sdk name, exported by the web-sdk), `getAccountAddress`,
 * `createUnsignedCredentialForExistingAccount`,
 * `getCredentialForExistingAccountSignDigest`, and
 * `buildSignedCredentialForExistingAccount`. If the integrator adds
 * `@concordium/node-sdk`, `createCredentialDeploymentTransaction` can replace
 * the payload + digest steps one-for-one; the validation and the two-step
 * shape below do not change. Install command (integrator, not this module):
 * `npm install @concordium/node-sdk`.
 *
 * CORRECTED TWO-STEP SHAPE: a credential deployment creates exactly ONE
 * credential — the account's initial credential, index 0. A second
 * credential CANNOT be deployed in the same transaction. The owner-held
 * recovery credential is therefore a SECOND step, an update-credentials
 * transaction on the new account:
 *
 *   Step 1 — `buildAgentCredentialDeployment`: deploy credential 0 (the
 *     agent key, threshold 1) on the owner's identity at the next unused
 *     credential index. Returns the unsigned deployment, the digest the
 *     agent key must sign, and the expected account address (derived from
 *     the credential id). The account is created by this transaction.
 *   Step 2 — `buildRecoveryCredentialDeployment`: deploy credential 1 (the
 *     owner-held recovery key, threshold 1) onto the new account via
 *     `createUnsignedCredentialForExistingAccount`, at index agentIndex + 1.
 *     Its digest is signed by the ACCOUNT (the agent key, threshold 1) and
 *     assembled with `buildSignedCredentialForExistingAccount`; the
 *     resulting signed CDI goes into an update-credentials transaction.
 *     The account must be FUNDED before step 2 (the update-credentials
 *     transaction costs energy, paid by the account itself).
 *
 * Ordering matters: step 2 without step 1 has no account to attach to, and
 * an account deployed WITHOUT the recovery credential cannot be contained
 * by the owner if the agent key is later compromised (credential 0 can be
 * rotated only by itself — the old agent key must sign the rotation — and
 * can never be removed).
 *
 * RECOVERY (lost or compromised agent key): the recovery credential
 * CANNOT rotate credential 0’s keys — UpdateCredentialKeys must be
 * signed by the credential being rotated, so a recovery-key signature
 * is rejected by the node (CredentialHolderDidNotSign, live tx
 * c54c5c69…, 24 Nov 2026). The supported path is containment, then
 * re-provision of a NEW account (the address changes):
 *   1. Pause the wallet.
 *   2. Race-drain the balance to the owner: a plain Transfer signed by
 *      the recovery credential (credential 1).
 *   3. Contain the account with ONE UpdateCredentials transaction
 *      adding credential 2 and raising the threshold to 2, signed by
 *      the recovery credential; then verify on chain, abandon the old
 *      account, and re-provision a new one.
 *   A rotation of credential 0’s keys is possible ONLY as a PLANNED
 *   rotation while the old agent key is still available, signed by the
 *   OLD agent key, e.g.:
 *      `concordium-client account update-keys <file> --credId 0 --sender <agent-account>`
 *   where the file holds the new credential-0 public key. This is an
 *   on-chain transaction the owner performs out of band.
 *   If the agent key is compromised, pause FIRST, then drain; drain any
 *   remaining balance to the owner before containment. If the key is
 *   merely lost (not compromised), the same procedure applies without
 *   the urgency.
 *
 * ENERGY / FEE (step 1): credential deployment is NOT an ordinary account
 * transaction. It has no sender, nonce, energy header, or sponsor; its
 * transaction fee is exactly 0 CCD. The node accounts a fixed block energy
 * for the credential: `deployCredential Normal 1 = 54000 + 100*1 = 54100 NRG`
 * (concordium-base Cost.hs; the node's Scheduler records `tsCost = 0`).
 * This is block accounting, never a fee. The former 1,000,000 NRG arbitrary
 * estimator basis is gone. Step 1 needs no Agent A balance and never uses
 * the sponsor/facilitator. Step 2 (update credentials on an existing
 * account) is an ordinary account transaction: sender/nonce/energy header,
 * fee paid by the account, with its own cap/estimator.
 *
 * INPUTS (all operator-supplied, never from chat):
 *   - identity: the owner's IdentityInput JSON (identity object + id-use-data
 *     + identity-provider info), supplied as a 0o600 file out of band. This
 *     is the STILL-MISSING input: the owner's identity object is not
 *     available to this module and must never be requested or pasted in
 *     chat. It is sensitive material (it can create further accounts on the
 *     identity) and is used transiently for the build.
 *   - cryptographicParameters: the chain's global cryptographic parameters,
 *     fetched from the node (e.g. via concordium-client) and supplied as a
 *     file. Its `genesisString` must match the Testnet genesis hash.
 *   - usedCredentialIndexes: the indexes already used on this identity,
 *     fetched from the chain (the identity's existing accounts). The builder
 *     fails closed if the requested index is listed; it cannot verify
 *     on-chain usage itself (no node access here).
 */

import {
  AccountAddress,
  TransactionExpiry,
  buildSignedCredentialForExistingAccount,
  createCredentialDeploymentPayload,
  createCredentialPayloadNoSeed,
  createUnsignedCredentialForExistingAccount,
  getAccountAddress,
  getCredentialDeploymentSignDigest,
  getCredentialForExistingAccountSignDigest,
} from '@concordium/web-sdk';
import type {
  CdiRandomness,
  CredentialDeploymentDetails,
  CredentialDeploymentInfo,
  CryptographicParameters,
  IdentityInput,
  UnsignedCredentialDeploymentInformation,
  VerifyKey,
} from '@concordium/web-sdk';
// Owner recovery and revocation: the credential-update
// builders below need the account-transaction builders. This is a
// SEPARATE import statement — the existing import block above is
// untouched.
import {
  AccountTransactionV0,
  CredentialRegistrationId,
  Energy,
  Payload,
  SequenceNumber,
  Transaction,
  UpdateCredentialKeysHandler,
  UpdateCredentialsHandler,
} from '@concordium/web-sdk';

/** Concordium Testnet, CAIP-2. This builder is Testnet-only by design. */
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const TESTNET_GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
/** One identity can hold at most 26 accounts: credentialIndex 0..25. */
export const MAX_ACCOUNTS_PER_IDENTITY = 26;
export const MAX_CREDENTIAL_INDEX = MAX_ACCOUNTS_PER_IDENTITY - 1;
/** Protocol block-energy accounting: Normal credential, one key (NRG). */
export const CREDENTIAL_DEPLOYMENT_BLOCK_ENERGY_NRG = 54_100n;
/** Exact step-1 transaction fee: credential deployment has no sender/fee. */
export const CREDENTIAL_DEPLOYMENT_FEE_MICRO_CCD = 0n;
/** Expiry policy: at least 60 s in the future, at most 24 h. */
export const MIN_EXPIRY_LEAD_SECONDS = 60;
export const MAX_EXPIRY_LEAD_SECONDS = 86_400;

export type DeploymentFailureReason =
  | 'identity_invalid'
  | 'crypto_params_invalid'
  | 'agent_key_invalid'
  | 'recovery_key_invalid'
  | 'recovery_key_equals_agent_key'
  | 'credential_index_invalid'
  | 'credential_index_out_of_range'
  | 'credential_index_already_used'
  | 'recovery_index_invalid'
  | 'account_address_invalid'
  | 'expiry_invalid'
  | 'expiry_in_past'
  | 'expiry_too_far'
  | 'network_mismatch'
  | 'genesis_mismatch'
  | 'energy_invalid'
  | 'energy_exceeds_cap'
  | 'chain_params_invalid'
  | 'fee_exceeds_cap'
  | 'deployment_build_failed';

export type DeploymentResult<T> =
  | { ok: true; build: T }
  | { ok: false; reason: DeploymentFailureReason; detail?: string };

// ─── shared validation ──────────────────────────────────────────────────────

function isHex(value: unknown, length?: number): value is string {
  if (typeof value !== 'string') return false;
  if (!/^[0-9a-fA-F]+$/.test(value)) return false;
  if (value.length % 2 !== 0) return false;
  if (length !== undefined && value.length !== length) return false;
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the operator-supplied IdentityInput shape (structural only — the SDK's WASM build is the cryptographic check). */
export function validateIdentityInput(identity: unknown): DeploymentFailureReason | null {
  if (!isPlainObject(identity)) return 'identity_invalid';
  const provider = identity['identityProvider'];
  if (!isPlainObject(provider)) return 'identity_invalid';
  const ipInfo = provider['ipInfo'];
  if (!isPlainObject(ipInfo) || typeof ipInfo['ipIdentity'] !== 'number') return 'identity_invalid';
  if (!isPlainObject(identity['identityObject'])) return 'identity_invalid';
  // prfKey / idCredSecret are 32-byte scalars (64 hex); randomness is the
  // signature-retrieval randomness (hex, at least 16 bytes).
  if (!isHex(identity['prfKey'], 64)) return 'identity_invalid';
  if (!isHex(identity['idCredSecret'], 64)) return 'identity_invalid';
  if (!isHex(identity['randomness']) || (identity['randomness'] as string).length < 32) return 'identity_invalid';
  if (!isPlainObject(provider['arsInfos'])) return 'identity_invalid';
  return null;
}

/** Validate the chain's cryptographic parameters (structural only). */
export function validateCryptographicParameters(params: unknown, genesisHash: string): DeploymentFailureReason | null {
  if (!isPlainObject(params)) return 'crypto_params_invalid';
  if (typeof params['onChainCommitmentKey'] !== 'string' || params['onChainCommitmentKey'].length === 0) return 'crypto_params_invalid';
  if (typeof params['bulletproofGenerators'] !== 'string' || params['bulletproofGenerators'].length === 0) return 'crypto_params_invalid';
  if (typeof params['genesisString'] !== 'string' || params['genesisString'].length === 0) return 'crypto_params_invalid';
  const genesisString = (params['genesisString'] as string).toLowerCase();
  // The node returns a human-readable network string (e.g.
  // "Concordium Testnet Version 5"), while older local fixtures used the
  // raw genesis hash. Accept both only for Testnet; never accept Mainnet.
  const testnetGenesis = genesisHash.toLowerCase() === TESTNET_GENESIS_HASH.toLowerCase();
  const officialTestnetString = genesisString.includes('testnet') && !genesisString.includes('mainnet');
  if (testnetGenesis
    ? !(genesisString === genesisHash.toLowerCase() || officialTestnetString)
    : genesisString !== genesisHash.toLowerCase()) return 'genesis_mismatch';
  return null;
}

function validateNetwork(network: unknown, genesisHash: unknown): DeploymentFailureReason | null {
  if (network !== TESTNET_CAIP2) return 'network_mismatch';
  if (typeof genesisHash !== 'string' || genesisHash.toLowerCase() !== TESTNET_GENESIS_HASH) return 'genesis_mismatch';
  return null;
}

function validateCredentialIndex(index: unknown, used?: number[]): DeploymentFailureReason | null {
  if (typeof index !== 'number' || !Number.isInteger(index)) return 'credential_index_invalid';
  if (index < 0 || index > MAX_CREDENTIAL_INDEX) return 'credential_index_out_of_range';
  if (used !== undefined) {
    if (!Array.isArray(used) || used.some((u) => typeof u !== 'number' || !Number.isInteger(u))) return 'credential_index_invalid';
    if (used.includes(index)) return 'credential_index_already_used';
  }
  return null;
}

function validateExpiry(expiryEpochSeconds: unknown, nowSec: number): DeploymentFailureReason | null {
  if (typeof expiryEpochSeconds !== 'number' || !Number.isInteger(expiryEpochSeconds)) return 'expiry_invalid';
  if (expiryEpochSeconds <= nowSec + MIN_EXPIRY_LEAD_SECONDS) return 'expiry_in_past';
  if (expiryEpochSeconds > nowSec + MAX_EXPIRY_LEAD_SECONDS) return 'expiry_too_far';
  return null;
}

function asRatio(value: unknown): { numerator: bigint; denominator: bigint } | null {
  if (!isPlainObject(value)) return null;
  let numerator: bigint;
  let denominator: bigint;
  try {
    numerator = BigInt(value['numerator'] as string | number | bigint);
    denominator = BigInt(value['denominator'] as string | number | bigint);
  } catch {
    return null;
  }
  if (denominator <= 0n || numerator < 0n) return null;
  return { numerator, denominator };
}

/**
 * Fee estimate from the chain's exchange rate: microCCD per NRG =
 * euroPerEnergy * microGTUPerEuro. The caller supplies chain parameters
 * (fetched from the node); without them there is no estimate (null).
 */
/** Ceil division of a non-negative ratio result; matches SDK `collapseRatio()`. */
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Estimate an ORDINARY account-transaction fee from its header energy and
 * chain exchange rates. Never used for step-1 credential deployment, which
 * charges zero. SDK-compatible rounding: ceil when not integral.
 */
export function estimateDeploymentFeeMicroCcd(maxEnergyNRG: bigint, chainParameters: unknown): { ok: true; fee: bigint } | { ok: false; reason: DeploymentFailureReason } {
  if (!isPlainObject(chainParameters)) return { ok: false, reason: 'chain_params_invalid' };
  const euroPerEnergy = asRatio(chainParameters['euroPerEnergy']);
  const microPerEuro = asRatio(chainParameters['microGTUPerEuro']);
  if (!euroPerEnergy || !microPerEuro) return { ok: false, reason: 'chain_params_invalid' };
  const fee = ceilDiv(
    maxEnergyNRG * euroPerEnergy.numerator * microPerEuro.numerator,
    euroPerEnergy.denominator * microPerEuro.denominator,
  );
  return { ok: true, fee };
}

function verifyKey(schemeId: 'Ed25519', verifyKeyHex: string): VerifyKey {
  return { schemeId, verifyKey: verifyKeyHex };
}

// ─── step 1: agent credential deployment ────────────────────────────────────

export interface AgentCredentialDeploymentInput {
  /** Operator-supplied IdentityInput JSON (0o600 file, out of band). */
  identity: unknown;
  /** Chain global cryptographic parameters, fetched from the node. */
  cryptographicParameters: unknown;
  /** Agent wallet's Ed25519 verify key (64 hex) — credential 0. */
  agentPublicKeyHex: string;
  /** Owner-held recovery key (64 hex) — credential 1, deployed in step 2. Must differ from the agent key. */
  recoveryPublicKeyHex: string;
  /** Next unused credential index on the identity (0..25). */
  credentialIndex: number;
  /** Indexes already used on this identity (operator-supplied, from the chain). */
  usedCredentialIndexes?: number[];
  /** Transaction expiry, epoch seconds. */
  expiryEpochSeconds: number;
  /** CAIP-2 network. Must be the Testnet CAIP-2. */
  network: string;
  /** Genesis hash. Must equal the Testnet genesis hash. */
  genesisHash: string;
  /** @deprecated Step 1 has no energy header; ignored. Kept for caller compatibility. */
  maxEnergyNRG?: bigint | number;
  /** @deprecated Step 1 fee is exactly 0; ignored. Ordinary-account caps belong elsewhere. */
  maxFeeMicroCcd?: bigint | number;
  /** @deprecated Step 1 has no fee estimate; ignored. */
  chainParameters?: unknown;
  /** Clock (ms) for expiry validation. Defaults to Date.now. */
  now?: () => number;
}

export interface AgentCredentialDeploymentBuild {
  credentialIndex: number;
  expiryEpochSeconds: number;
  /** Unsigned credential deployment (expiry + unsignedCdi). JSON-serializable. */
  deployment: CredentialDeploymentDetails;
  /** Digest the agent key must sign (hex). Sign via the agent signing service. */
  signDigestHex: string;
  /** Expected account address derived from the credential id (base58). */
  expectedAccountAddress: string;
  /** Credential id (hex) of the new credential. */
  credentialId: string;
  /** Serialized unsigned deployment size in bytes (JSON form, for reporting). */
  deploymentJsonBytes: number;
  /** Protocol block-energy accounting for this credential (NRG). Not a fee/cap. */
  blockEnergyNRG: bigint;
  /** Exact transaction fee. Credential deployment is free: 0 microCCD. */
  transactionFeeMicroCcd: bigint;
  /** @deprecated Step 1 has no energy header/cap. Always null. */
  maxEnergyNRG: bigint | null;
  /** @deprecated Step 1 has no ordinary fee. Always null. */
  estimatedFeeMicroCcd: bigint | null;
  /**
   * Commitment randomness the SDK generated. Privacy-sensitive (it opens the
   * attribute commitments): store it in protected storage with the deployment
   * record, never log it. Needed only if committed attributes are ever
   * revealed or proven.
   */
  randomness: unknown;
}

export interface CredentialDeploymentDeps {
  createPayload?: typeof createCredentialDeploymentPayload;
  signDigest?: typeof getCredentialDeploymentSignDigest;
  deriveAddress?: typeof getAccountAddress;
}

export function buildAgentCredentialDeployment(
  input: AgentCredentialDeploymentInput,
  deps: CredentialDeploymentDeps = {},
): DeploymentResult<AgentCredentialDeploymentBuild> {
  const nowSec = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  const networkError = validateNetwork(input.network, input.genesisHash);
  if (networkError) return { ok: false, reason: networkError };
  const identityError = validateIdentityInput(input.identity);
  if (identityError) return { ok: false, reason: identityError };
  const paramsError = validateCryptographicParameters(input.cryptographicParameters, input.genesisHash);
  if (paramsError) return { ok: false, reason: paramsError };
  if (!isHex(input.agentPublicKeyHex, 64)) return { ok: false, reason: 'agent_key_invalid' };
  if (!isHex(input.recoveryPublicKeyHex, 64)) return { ok: false, reason: 'recovery_key_invalid' };
  if (input.recoveryPublicKeyHex.toLowerCase() === input.agentPublicKeyHex.toLowerCase()) {
    return { ok: false, reason: 'recovery_key_equals_agent_key' };
  }
  const indexError = validateCredentialIndex(input.credentialIndex, input.usedCredentialIndexes);
  if (indexError) return { ok: false, reason: indexError };
  const expiryError = validateExpiry(input.expiryEpochSeconds, nowSec);
  if (expiryError) return { ok: false, reason: expiryError };
  // Step 1 has no ordinary transaction energy/fee fields. Protocol block
  // energy is fixed for a Normal one-key credential; the transaction fee is
  // exactly zero. Legacy max-energy/max-fee/chain-params inputs are ignored.

  const createPayload = deps.createPayload ?? createCredentialDeploymentPayload;
  const signDigestFn = deps.signDigest ?? getCredentialDeploymentSignDigest;
  const deriveAddress = deps.deriveAddress ?? getAccountAddress;
  let details: ReturnType<typeof createCredentialDeploymentPayload>;
  const recovered = input.identity as IdentityInput & { attributeRandomness?: Record<string, string> };
  try {
    if (recovered.attributeRandomness !== undefined) {
      const provider = recovered.identityProvider as { ipInfo?: unknown; arsInfos?: unknown };
      details = createCredentialPayloadNoSeed({
        ipInfo: provider.ipInfo as never,
        globalContext: input.cryptographicParameters as CryptographicParameters,
        arsInfos: provider.arsInfos as never,
        idObject: recovered.identityObject,
        idCredSec: recovered.idCredSecret,
        prfKey: recovered.prfKey,
        sigRetrievelRandomness: recovered.randomness,
        credentialPublicKeys: { threshold: 1, keys: { 0: verifyKey('Ed25519', input.agentPublicKeyHex) } },
        attributeRandomness: recovered.attributeRandomness as never,
        revealedAttributes: [],
        credNumber: input.credentialIndex,
      }, TransactionExpiry.fromEpochSeconds(input.expiryEpochSeconds));
    } else {
      details = createPayload(
        input.identity as IdentityInput,
        input.cryptographicParameters as CryptographicParameters,
        1,
        [verifyKey('Ed25519', input.agentPublicKeyHex)],
        input.credentialIndex,
        [],
        TransactionExpiry.fromEpochSeconds(input.expiryEpochSeconds),
      );
    }
  } catch (e) {
    return { ok: false, reason: 'deployment_build_failed', detail: `SDK rejected the deployment inputs: ${(e as Error).message}`.slice(0, 200) };
  }
  const deployment: CredentialDeploymentDetails = { expiry: details.expiry, unsignedCdi: details.unsignedCdi };
  let signDigestHex: string;
  let expectedAccountAddress: string;
  try {
    signDigestHex = Buffer.from(signDigestFn(deployment)).toString('hex');
    expectedAccountAddress = AccountAddress.toBase58(deriveAddress(details.unsignedCdi.credId));
  } catch (e) {
    return { ok: false, reason: 'deployment_build_failed', detail: `SDK failed to finalize the deployment: ${(e as Error).message}`.slice(0, 200) };
  }
  const deploymentJsonBytes = Buffer.byteLength(JSON.stringify({ expiry: input.expiryEpochSeconds, unsignedCdi: details.unsignedCdi }), 'utf8');
  return {
    ok: true,
    build: {
      credentialIndex: input.credentialIndex,
      expiryEpochSeconds: input.expiryEpochSeconds,
      deployment,
      signDigestHex,
      expectedAccountAddress,
      credentialId: details.unsignedCdi.credId,
      deploymentJsonBytes,
      blockEnergyNRG: CREDENTIAL_DEPLOYMENT_BLOCK_ENERGY_NRG,
      transactionFeeMicroCcd: CREDENTIAL_DEPLOYMENT_FEE_MICRO_CCD,
      maxEnergyNRG: null,
      estimatedFeeMicroCcd: null,
      randomness: details.randomness,
    },
  };
}

// ─── step 2: owner recovery credential (update-credentials) ─────────────────

export interface RecoveryCredentialInput {
  /** Operator-supplied IdentityInput JSON (same identity as step 1). */
  identity: unknown;
  /** Chain global cryptographic parameters, fetched from the node. */
  cryptographicParameters: unknown;
  /** Owner-held recovery key (64 hex) — credential 1. */
  recoveryPublicKeyHex: string;
  /** Credential index for the recovery credential: exactly agentCredentialIndex + 1. */
  credentialIndex: number;
  /** The agent credential's index (from step 1). */
  agentCredentialIndex: number;
  /** Indexes already used on this identity (operator-supplied, from the chain). */
  usedCredentialIndexes?: number[];
  /** Base58 address of the agent account created in step 1. */
  accountAddress: string;
  /** CAIP-2 network. Must be the Testnet CAIP-2. */
  network: string;
  /** Genesis hash. Must equal the Testnet genesis hash. */
  genesisHash: string;
  /** Clock (ms) for validation. Defaults to Date.now. */
  now?: () => number;
}

export interface RecoveryCredentialBuild {
  credentialIndex: number;
  accountAddress: string;
  /** Unsigned credential for the existing account. JSON-serializable. */
  unsignedCdi: UnsignedCredentialDeploymentInformation;
  /** Digest the ACCOUNT must sign (agent key, threshold 1). Sign via the agent signing service. */
  signDigestHex: string;
  /** Commitment randomness (privacy-sensitive — store protected, never log). */
  randomness: unknown;
}

export interface RecoveryCredentialDeps {
  createRecoveryPayload?: typeof createUnsignedCredentialForExistingAccount;
  recoverySignDigest?: typeof getCredentialForExistingAccountSignDigest;
}

export function buildRecoveryCredentialDeployment(
  input: RecoveryCredentialInput,
  deps: RecoveryCredentialDeps = {},
): DeploymentResult<RecoveryCredentialBuild> {
  const networkError = validateNetwork(input.network, input.genesisHash);
  if (networkError) return { ok: false, reason: networkError };
  const identityError = validateIdentityInput(input.identity);
  if (identityError) return { ok: false, reason: identityError };
  const paramsError = validateCryptographicParameters(input.cryptographicParameters, input.genesisHash);
  if (paramsError) return { ok: false, reason: paramsError };
  if (!isHex(input.recoveryPublicKeyHex, 64)) return { ok: false, reason: 'recovery_key_invalid' };
  if (input.credentialIndex !== input.agentCredentialIndex + 1) return { ok: false, reason: 'recovery_index_invalid' };
  const indexError = validateCredentialIndex(input.credentialIndex, input.usedCredentialIndexes);
  if (indexError) return { ok: false, reason: indexError };
  let address: ReturnType<typeof AccountAddress.fromBase58>;
  try {
    address = AccountAddress.fromBase58(input.accountAddress);
  } catch {
    return { ok: false, reason: 'account_address_invalid' };
  }
  const createRecoveryPayload = deps.createRecoveryPayload ?? createUnsignedCredentialForExistingAccount;
  const recoverySignDigest = deps.recoverySignDigest ?? getCredentialForExistingAccountSignDigest;
  // Both builder paths produce an unsigned CDI plus randomness, but with
  // different CDI shapes: the seed-based builder returns
  // `Known<UnsignedCredentialDeploymentInformation>` (all keys known),
  // while the NoSeed builder returns the plain
  // `UnsignedCredentialDeploymentInformation` (keys possibly unknown).
  // The wide shape is the common contract — both downstream uses (the
  // sign-digest call and the returned build) accept it.
  let built: { unsignedCdi: UnsignedCredentialDeploymentInformation } & CdiRandomness;
  const recovered = input.identity as IdentityInput & { attributeRandomness?: Record<string, string> };
  try {
    if (recovered.attributeRandomness !== undefined) {
      // Recovered identity (attributeRandomness present): the standard
      // seed-based createUnsignedCredentialForExistingAccount derives the
      // attribute randomness from identity.randomness, which a recovered
      // identity does not carry in a usable form (WASM: "Cannot convert
      // from bigint to a field element"). Build the unsigned CDI via the
      // NoSeed path instead, exactly as step 1 does. The credential
      // itself does not depend on an expiry (the account transaction
      // carries its own), so a dummy expiry is passed and discarded.
      const provider = recovered.identityProvider as { ipInfo?: unknown; arsInfos?: unknown };
      const details = createCredentialPayloadNoSeed({
        ipInfo: provider.ipInfo as never,
        globalContext: input.cryptographicParameters as CryptographicParameters,
        arsInfos: provider.arsInfos as never,
        idObject: recovered.identityObject,
        idCredSec: recovered.idCredSecret,
        prfKey: recovered.prfKey,
        sigRetrievelRandomness: recovered.randomness,
        credentialPublicKeys: { threshold: 1, keys: { 0: verifyKey('Ed25519', input.recoveryPublicKeyHex) } },
        attributeRandomness: recovered.attributeRandomness as never,
        revealedAttributes: [],
        credNumber: input.credentialIndex,
      }, TransactionExpiry.fromEpochSeconds(Math.floor(Date.now() / 1000) + 3600));
      built = { unsignedCdi: details.unsignedCdi, randomness: details.randomness };
    } else {
      built = createRecoveryPayload(
        input.identity as IdentityInput,
        input.cryptographicParameters as CryptographicParameters,
        1,
        [verifyKey('Ed25519', input.recoveryPublicKeyHex)],
        input.credentialIndex,
        [],
        address,
      );
    }
  } catch (e) {
    return { ok: false, reason: 'deployment_build_failed', detail: `SDK rejected the recovery credential inputs: ${(e as Error).message}`.slice(0, 200) };
  }
  let signDigestHex: string;
  try {
    signDigestHex = Buffer.from(recoverySignDigest(built.unsignedCdi, address)).toString('hex');
  } catch (e) {
    return { ok: false, reason: 'deployment_build_failed', detail: `SDK failed to finalize the recovery credential: ${(e as Error).message}`.slice(0, 200) };
  }
  return {
    ok: true,
    build: {
      credentialIndex: input.credentialIndex,
      accountAddress: input.accountAddress,
      unsignedCdi: built.unsignedCdi,
      signDigestHex,
      randomness: built.randomness,
    },
  };
}

// ─── step 2 (pre-built CDI): owner recovery credential from a Rust-built CDI ──

/**
 * Input for a step-2 recovery build from a PRE-BUILT unsigned CDI.
 * Same shape as RecoveryCredentialInput, but the CDI itself comes from a
 * file produced by an external builder (the Rust wallet_library
 * create_unsigned_credential_v1_aux, which supports the address field
 * the installed WASM createUnsignedCredentialV1 silently drops).
 */
export interface PrebuiltRecoveryCredentialInput {
  /** Parsed JSON of the pre-built CDI file: { unsignedCdi, randomness }. */
  prebuiltCdi: unknown;
  /** The identity the CDI was built from (cross-check: ipIdentity + attribute randomness). */
  identity: unknown;
  /** Chain global cryptographic parameters (genesis check). */
  cryptographicParameters: unknown;
  /** Owner-held recovery key (64 hex) — the CDI's credential key must match it. */
  recoveryPublicKeyHex: string;
  /** Credential index for the recovery credential: exactly agentCredentialIndex + 1. */
  credentialIndex: number;
  /** The agent credential's index (from step 1). */
  agentCredentialIndex: number;
  /** Indexes already used on this identity (operator-supplied, from the chain). */
  usedCredentialIndexes?: number[];
  /** Base58 address of the agent account created in step 1. */
  accountAddress: string;
  /** CAIP-2 network. Must be the Testnet CAIP-2. */
  network: string;
  /** Genesis hash. Must equal the Testnet genesis hash. */
  genesisHash: string;
}

/**
 * Build a step-2 recovery credential from a PRE-BUILT unsigned CDI instead
 * of constructing one through the SDK's WASM.
 *
 * WHY: the installed rust-bindings 4.0.1 createUnsignedCredentialV1
 * (the NoSeed path) builds a credential for a NEW account — it has no address
 * field, so the proof challenge never includes the target account address and
 * the node rejects the update-credentials transaction with InvalidCredentials
 * (two broadcasts, 2026-11-24). The address field exists only in
 * concordium-base commit 17958130+, not yet in any published rust-bindings.
 * A Rust builder against concordium-base main produces the address-bound CDI;
 * this function adopts it after validating it against the operator-supplied
 * identity, recovery key, and account address, then derives the sign digest
 * with the SDK's existing-account digest (which commits to the address).
 *
 * Fail-closed checks: network/genesis, identity shape, crypto params,
 * recovery-key match, credId shape, ipIdentity match, attribute-randomness
 * match (when the identity carries attributeRandomness), and a computable
 * existing-account sign digest. The CDI's proof itself is verified by the
 * node at submission; the checks here bind the file to THIS wallet, THIS
 * recovery key, and THIS corrected randomness before anything is signed.
 */
export function buildRecoveryCredentialFromPrebuilt(
  input: PrebuiltRecoveryCredentialInput,
): DeploymentResult<RecoveryCredentialBuild> {
  const networkError = validateNetwork(input.network, input.genesisHash);
  if (networkError) return { ok: false, reason: networkError };
  const identityError = validateIdentityInput(input.identity);
  if (identityError) return { ok: false, reason: identityError };
  const paramsError = validateCryptographicParameters(input.cryptographicParameters, input.genesisHash);
  if (paramsError) return { ok: false, reason: paramsError };
  if (!isHex(input.recoveryPublicKeyHex, 64)) return { ok: false, reason: 'recovery_key_invalid' };
  if (input.credentialIndex !== input.agentCredentialIndex + 1) return { ok: false, reason: 'recovery_index_invalid' };
  const indexError = validateCredentialIndex(input.credentialIndex, input.usedCredentialIndexes);
  if (indexError) return { ok: false, reason: indexError };
  let address: ReturnType<typeof AccountAddress.fromBase58>;
  try {
    address = AccountAddress.fromBase58(input.accountAddress);
  } catch {
    return { ok: false, reason: 'account_address_invalid' };
  }
  if (!isPlainObject(input.prebuiltCdi)) {
    return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI file is not a JSON object { unsignedCdi, randomness }' };
  }
  const unsignedCdi = input.prebuiltCdi['unsignedCdi'];
  const randomness = input.prebuiltCdi['randomness'];
  if (!isPlainObject(unsignedCdi)) {
    return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI file has no unsignedCdi object' };
  }
  if (!isHex(unsignedCdi['credId'], 96)) {
    return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI credId is not 96 hex chars' };
  }
  const credKeys = unsignedCdi['credentialPublicKeys'];
  const key0 = isPlainObject(credKeys) && isPlainObject(credKeys['keys']) ? (credKeys['keys'] as Record<string, unknown>)['0'] : undefined;
  const verifyKey = isPlainObject(key0) ? key0['verifyKey'] : undefined;
  if (typeof verifyKey !== 'string' || verifyKey.toLowerCase() !== input.recoveryPublicKeyHex.toLowerCase()) {
    return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI recovery public key does not match --recovery-key' };
  }
  const identity = input.identity as Record<string, unknown>;
  const provider = identity['identityProvider'] as Record<string, unknown>;
  const ipInfo = provider['ipInfo'] as Record<string, unknown>;
  if (unsignedCdi['ipIdentity'] !== ipInfo['ipIdentity']) {
    return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI ipIdentity does not match the identity' };
  }
  const identityRandomness = identity['attributeRandomness'];
  if (isPlainObject(identityRandomness)) {
    const cdiRand = isPlainObject(randomness) ? (randomness as Record<string, unknown>)['attributesRand'] : undefined;
    if (!isPlainObject(cdiRand)) {
      return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI has no randomness.attributesRand to match the identity attributeRandomness' };
    }
    const keys = Object.keys(identityRandomness);
    const mismatch = keys.some((k) => String((cdiRand as Record<string, unknown>)[k]) !== String(identityRandomness[k]))
      || Object.keys(cdiRand).length !== keys.length;
    if (mismatch) {
      return { ok: false, reason: 'deployment_build_failed', detail: 'pre-built CDI attribute randomness does not match the identity attributeRandomness' };
    }
  }
  let signDigestHex: string;
  try {
    signDigestHex = Buffer.from(
      getCredentialForExistingAccountSignDigest(unsignedCdi as unknown as UnsignedCredentialDeploymentInformation, address),
    ).toString('hex');
  } catch (e) {
    return { ok: false, reason: 'deployment_build_failed', detail: ('SDK failed to derive the existing-account sign digest for the pre-built CDI: ' + (e as Error).message).slice(0, 200) };
  }
  return {
    ok: true,
    build: {
      credentialIndex: input.credentialIndex,
      accountAddress: input.accountAddress,
      unsignedCdi: unsignedCdi as unknown as UnsignedCredentialDeploymentInformation,
      signDigestHex,
      randomness,
    },
  };
}

/**
 * Assemble the signed recovery credential from the unsigned CDI and the
 * account's signature over its digest (Ed25519 hex, produced by the agent
 * signing service). The result is the signed credential deployment info
 * that goes into the update-credentials transaction. Throws on malformed
 * input — the caller maps the throw to a terminal failure, never a retry.
 */
export function assembleSignedRecoveryCredential(
  unsignedCdi: UnsignedCredentialDeploymentInformation,
  signatureHex: string,
): CredentialDeploymentInfo {
  if (!isHex(signatureHex, 128)) throw new Error('assembleSignedRecoveryCredential: signature must be 128 hex chars');
  return buildSignedCredentialForExistingAccount(unsignedCdi, [signatureHex]);
}

// ─── recovery credential verification (read-only) ────────────────────────

export interface RecoveryVerificationClient {
  /** Read-only account lookup (the real gRPC client's `getAccountInfo`). */
  getAccountInfo(address: string): Promise<unknown>;
}

export interface RecoveryVerificationArgs {
  /** Base58 address of the agent account (created in step 1). */
  accountAddress: string;
  /** EXPECTED owner recovery PUBLIC key (64 hex) — compared case-insensitively. */
  expectedRecoveryPublicKeyHex: string;
  /** The agent credential's index (from step 1); the recovery credential must be at index + 1. */
  agentCredentialIndex: number;
  /** Read-only chain client. No broadcast, no signing. */
  client: RecoveryVerificationClient;
}

export interface RecoveryVerificationEvidence {
  accountAddress: string;
  credentialCount: number;
  threshold: number;
  credentialIndexes: number[];
  recoveryIndex: number | null;
  recoveryPublicKeyHex: string | null;
  expectedRecoveryPublicKeyHex: string;
  matchesExpected: boolean;
}

export type RecoveryVerificationResult =
  | { verified: true; evidence: RecoveryVerificationEvidence }
  | { verified: false; reason: string; evidence: RecoveryVerificationEvidence };

/**
 * Verify, read-only against the chain, that the owner recovery credential
 * is actually installed on the agent account. `verified` is true ONLY when
 * ALL of these hold:
 *
 *   - the account exists (the node returns an AccountInfo for the address),
 *   - it holds at least 2 credentials,
 *   - its account threshold is exactly 1,
 *   - a credential exists at index `agentCredentialIndex + 1`, and
 *   - one of that credential's public keys equals
 *     `expectedRecoveryPublicKeyHex`.
 *
 * SDK shape (web-sdk v12, `AccountInfo`): `accountCredentials` is
 * `Record<number, AccountCredential>` where each credential is
 * `Versioned<{ type, contents }>` — i.e. `{ v, value: { type,
 * contents } }` — and `contents.credentialPublicKeys` is
 * `{ keys: Record<number, VerifyKey | null>, threshold }` with
 * `VerifyKey = { schemeId, verifyKey }`. A key entry can be `null` when
 * the SDK cannot interpret it (upward-incompatible node data); that is
 * treated as ambiguous, never as a match.
 *
 * Fail-closed: any shape that cannot be interpreted (missing account,
 * missing/non-object `accountCredentials`, non-numeric credential index,
 * missing `accountThreshold`, a credential without
 * `credentialPublicKeys`, a null or malformed key entry, an account
 * address that does not match the requested one) returns
 * `verified: false` with a reason naming the ambiguity. The evidence
 * always carries what WAS observed, so the caller can report precisely
 * what is missing.
 */
export async function verifyRecoveryCredential(args: RecoveryVerificationArgs): Promise<RecoveryVerificationResult> {
  const expected = typeof args.expectedRecoveryPublicKeyHex === 'string' ? args.expectedRecoveryPublicKeyHex.toLowerCase() : '';
  const agentIndexValid =
    typeof args.agentCredentialIndex === 'number' &&
    Number.isInteger(args.agentCredentialIndex) &&
    args.agentCredentialIndex >= 0 &&
    args.agentCredentialIndex <= MAX_CREDENTIAL_INDEX;
  const recoveryIndex = agentIndexValid ? args.agentCredentialIndex + 1 : null;
  const evidence: RecoveryVerificationEvidence = {
    accountAddress: args.accountAddress,
    credentialCount: 0,
    threshold: 0,
    credentialIndexes: [],
    recoveryIndex,
    recoveryPublicKeyHex: null,
    expectedRecoveryPublicKeyHex: args.expectedRecoveryPublicKeyHex,
    matchesExpected: false,
  };
  if (!isHex(args.expectedRecoveryPublicKeyHex, 64) || !agentIndexValid) {
    return { verified: false, reason: 'invalid_input', evidence };
  }
  if (typeof args.accountAddress !== 'string' || args.accountAddress.length === 0) {
    return { verified: false, reason: 'invalid_input', evidence };
  }

  let info: unknown;
  try {
    info = await args.client.getAccountInfo(args.accountAddress);
  } catch {
    return { verified: false, reason: 'account_info_unavailable', evidence };
  }
  if (!isPlainObject(info)) {
    return { verified: false, reason: 'account_not_found', evidence };
  }
  // The node must return the account that was asked for.
  const returnedAddress = info['accountAddress'];
  if (returnedAddress === undefined || returnedAddress === null) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  let returnedBase58: string | null = null;
  if (typeof returnedAddress === 'string') {
    returnedBase58 = returnedAddress;
  } else {
    try {
      returnedBase58 = AccountAddress.toBase58(returnedAddress as never);
    } catch {
      returnedBase58 = null;
    }
  }
  if (returnedBase58 === null) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  if (returnedBase58 !== args.accountAddress) {
    return { verified: false, reason: 'account_mismatch', evidence };
  }
  const threshold = info['accountThreshold'];
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  evidence.threshold = threshold;
  const creds = info['accountCredentials'];
  if (!isPlainObject(creds)) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  const indexes: number[] = [];
  for (const key of Object.keys(creds)) {
    if (!/^\d+$/.test(key)) {
      return { verified: false, reason: 'ambiguous_account_info', evidence };
    }
    indexes.push(Number(key));
  }
  indexes.sort((a, b) => a - b);
  evidence.credentialIndexes = indexes;
  evidence.credentialCount = indexes.length;
  if (evidence.credentialCount < 2) {
    return { verified: false, reason: 'insufficient_credentials', evidence };
  }
  if (threshold !== 1) {
    return { verified: false, reason: 'threshold_mismatch', evidence };
  }
  const recoveryIdx = recoveryIndex!;
  if (!indexes.includes(recoveryIdx)) {
    return { verified: false, reason: 'recovery_credential_missing', evidence };
  }
  const recoveryCred = (creds as Record<string, unknown>)[String(recoveryIdx)];
  const keys = (recoveryCred as { value?: { contents?: { credentialPublicKeys?: { keys?: unknown } } } } | null)?.value?.contents
    ?.credentialPublicKeys?.keys;
  if (!isPlainObject(keys)) {
    return { verified: false, reason: 'ambiguous_credential_keys', evidence };
  }
  const foundKeys: string[] = [];
  let keyZero: string | null = null;
  for (const keyIdx of Object.keys(keys).sort((a, b) => Number(a) - Number(b))) {
    if (!/^\d+$/.test(keyIdx)) {
      return { verified: false, reason: 'ambiguous_credential_keys', evidence };
    }
    const entry = (keys as Record<string, unknown>)[keyIdx];
    // A null entry means the SDK could not interpret this key (upward
    // incompatibility): ambiguous, never a match and never silently skipped.
    if (!isPlainObject(entry) || typeof entry['verifyKey'] !== 'string' || !isHex(entry['verifyKey'], 64)) {
      return { verified: false, reason: 'ambiguous_credential_keys', evidence };
    }
    const hex = (entry['verifyKey'] as string).toLowerCase();
    foundKeys.push(hex);
    if (Number(keyIdx) === 0) keyZero = hex;
  }
  if (foundKeys.length === 0) {
    return { verified: false, reason: 'ambiguous_credential_keys', evidence };
  }
  const matchesExpected = foundKeys.includes(expected);
  evidence.matchesExpected = matchesExpected;
  evidence.recoveryPublicKeyHex = matchesExpected ? expected : (keyZero ?? foundKeys[0] ?? null);
  if (!matchesExpected) {
    return { verified: false, reason: 'recovery_key_mismatch', evidence };
  }
  return { verified: true, evidence };
}

// ─── credential-key verification (read-only) ─────────────────────────────

export interface CredentialKeyVerificationArgs {
  /** Base58 address of the agent account. */
  accountAddress: string;
  /** The credential index whose key is checked (the agent credential, 0). */
  credentialIndex: number;
  /** The public key (64 hex) the chain is expected to carry for that credential. */
  expectedPublicKeyHex: string;
  /** Read-only chain client. No broadcast, no signing. */
  client: RecoveryVerificationClient;
}

export interface CredentialKeyVerificationEvidence {
  accountAddress: string;
  credentialCount: number;
  threshold: number;
  credentialIndexes: number[];
  credentialIndex: number;
  publicKeyHex: string | null;
  expectedPublicKeyHex: string;
  matchesExpected: boolean;
}

export type CredentialKeyVerificationResult =
  | { verified: true; evidence: CredentialKeyVerificationEvidence }
  | { verified: false; reason: string; evidence: CredentialKeyVerificationEvidence };

/**
 * Verify, read-only against the chain, that the credential at a given
 * index on an account carries an expected public key. This is the
 * evidence behind `confirmKeyRotationVerified()`: after the owner
 * rotates the agent credential key in a planned rotation
 * (UpdateCredentialKeys, signed by the OLD agent key — the credential
 * being rotated), this checks the chain actually carries the new key
 * before the wallet is re-activated. The recovery credential cannot
 * sign that rotation; the node rejects it with
 * CredentialHolderDidNotSign.
 *
 * `verified` is true ONLY when ALL of these hold:
 *
 *   - the account exists (the node returns an AccountInfo for the address),
 *   - the account address the node returns matches the requested one,
 *   - a credential exists at `credentialIndex`, and
 *   - one of that credential's public keys equals
 *     `expectedPublicKeyHex`.
 *
 * Unlike `verifyRecoveryCredential`, no threshold is required here (the
 * rotation command checks the threshold separately if it needs to) and
 * any credential count ≥ 1 is accepted. AccountInfo parsing mirrors
 * `verifyRecoveryCredential` exactly (same fail-closed rules: a null or
 * malformed key entry is ambiguous, never a match and never silently
 * skipped), implemented standalone so the recovery verifier is not
 * touched.
 */
export async function verifyCredentialKey(args: CredentialKeyVerificationArgs): Promise<CredentialKeyVerificationResult> {
  const expected = typeof args.expectedPublicKeyHex === 'string' ? args.expectedPublicKeyHex.toLowerCase() : '';
  const indexValid =
    typeof args.credentialIndex === 'number' &&
    Number.isInteger(args.credentialIndex) &&
    args.credentialIndex >= 0 &&
    args.credentialIndex <= MAX_CREDENTIAL_INDEX;
  const evidence: CredentialKeyVerificationEvidence = {
    accountAddress: args.accountAddress,
    credentialCount: 0,
    threshold: 0,
    credentialIndexes: [],
    credentialIndex: args.credentialIndex,
    publicKeyHex: null,
    expectedPublicKeyHex: args.expectedPublicKeyHex,
    matchesExpected: false,
  };
  if (!isHex(args.expectedPublicKeyHex, 64) || !indexValid) {
    return { verified: false, reason: 'invalid_input', evidence };
  }
  if (typeof args.accountAddress !== 'string' || args.accountAddress.length === 0) {
    return { verified: false, reason: 'invalid_input', evidence };
  }

  let info: unknown;
  try {
    info = await args.client.getAccountInfo(args.accountAddress);
  } catch {
    return { verified: false, reason: 'account_info_unavailable', evidence };
  }
  if (!isPlainObject(info)) {
    return { verified: false, reason: 'account_not_found', evidence };
  }
  const returnedAddress = info['accountAddress'];
  if (returnedAddress === undefined || returnedAddress === null) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  let returnedBase58: string | null = null;
  if (typeof returnedAddress === 'string') {
    returnedBase58 = returnedAddress;
  } else {
    try {
      returnedBase58 = AccountAddress.toBase58(returnedAddress as never);
    } catch {
      returnedBase58 = null;
    }
  }
  if (returnedBase58 === null) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  if (returnedBase58 !== args.accountAddress) {
    return { verified: false, reason: 'account_mismatch', evidence };
  }
  const threshold = info['accountThreshold'];
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  evidence.threshold = threshold;
  const creds = info['accountCredentials'];
  if (!isPlainObject(creds)) {
    return { verified: false, reason: 'ambiguous_account_info', evidence };
  }
  const indexes: number[] = [];
  for (const key of Object.keys(creds)) {
    if (!/^\d+$/.test(key)) {
      return { verified: false, reason: 'ambiguous_account_info', evidence };
    }
    indexes.push(Number(key));
  }
  indexes.sort((a, b) => a - b);
  evidence.credentialIndexes = indexes;
  evidence.credentialCount = indexes.length;
  if (!indexes.includes(args.credentialIndex)) {
    return { verified: false, reason: 'credential_missing', evidence };
  }
  const cred = (creds as Record<string, unknown>)[String(args.credentialIndex)];
  const keys = (cred as { value?: { contents?: { credentialPublicKeys?: { keys?: unknown } } } } | null)?.value?.contents
    ?.credentialPublicKeys?.keys;
  if (!isPlainObject(keys)) {
    return { verified: false, reason: 'ambiguous_credential_keys', evidence };
  }
  const foundKeys: string[] = [];
  let keyZero: string | null = null;
  for (const keyIdx of Object.keys(keys).sort((a, b) => Number(a) - Number(b))) {
    if (!/^\d+$/.test(keyIdx)) {
      return { verified: false, reason: 'ambiguous_credential_keys', evidence };
    }
    const entry = (keys as Record<string, unknown>)[keyIdx];
    if (!isPlainObject(entry) || typeof entry['verifyKey'] !== 'string' || !isHex(entry['verifyKey'], 64)) {
      return { verified: false, reason: 'ambiguous_credential_keys', evidence };
    }
    const hex = (entry['verifyKey'] as string).toLowerCase();
    foundKeys.push(hex);
    if (Number(keyIdx) === 0) keyZero = hex;
  }
  if (foundKeys.length === 0) {
    return { verified: false, reason: 'ambiguous_credential_keys', evidence };
  }
  const matchesExpected = foundKeys.includes(expected);
  evidence.matchesExpected = matchesExpected;
  evidence.publicKeyHex = matchesExpected ? expected : (keyZero ?? foundKeys[0] ?? null);
  if (!matchesExpected) {
    return { verified: false, reason: 'key_mismatch', evidence };
  }
  return { verified: true, evidence };
}

// ─── credential-update builders (no broadcast) ──────────────────────────

/**
 * Safe preparation of the account-update transactions the recovery
 * model needs (UpdateCredentialKeys and UpdateCredentials, web-sdk v12).
 * These builders produce an UNSIGNED, serializable transaction and the
 * digest the signing credential must sign — they never sign, never
 * broadcast, and never touch a private key. The operator (or a future
 * rotation command) signs the digest with the named signing credential
 * and submits it, then confirms the outcome with
 * `verifyCredentialKey` / `verifyRecoveryCredential` before claiming
 * anything changed on chain.
 *
 * Credential rules this section enforces (the Concordium rules, not
 * AgentTrust policy):
 *
 *   - Credential index 0 can NEVER be removed. On-chain containment of
 *     the agent credential therefore means draining the balance and
 *     adding a credential + raising the threshold (`buildCredentialUpdate`);
 *     rotating credential 0’s keys (`buildCredentialKeyRotation`) is
 *     possible ONLY as a PLANNED rotation signed by the OLD agent key.
 *     The honest off-chain equivalent is `pause()` / `revoke()` on the
 *     wallet, which blocks AgentTrust-mediated signing immediately; the
 *     on-chain containment is a separate, later transaction.
 *   - An update-credentials / update-keys transaction is signed BY THE
 *     ACCOUNT ITSELF (the account's threshold must be met). With
 *     threshold 1, ANY single credential on the account can authorize
 *     a Transfer or an UpdateCredentials transaction — but NOT an
 *     UpdateCredentialKeys transaction for another credential: the node
 *     requires the credential being rotated to sign (holder rule), so
 *     the recovery credential (index 1) alone CANNOT rotate credential
 *     0’s keys after an agent-key compromise. It can only contain the
 *     account (drain via Transfer, add a credential and raise the
 *     threshold via UpdateCredentials). The compromised credential 0
 *     alone can remove credential 1 or drain the balance, but it
 *     CANNOT rotate credential 1’s keys. It is a race: whoever
 *     finalizes first wins. Off-chain suspension blocks
 *     AgentTrust-mediated signing immediately but has NO on-chain effect.
 *   - Threshold 1 is REQUIRED for unilateral owner containment (threshold
 *     2 would make containment impossible after a compromise, since the
 *     compromised key would be needed to sign). The cost of threshold 1
 *     is the race window above — which is why the recovery credential
 *     must exist from day one (step 2) and why the owner must act fast.
 *   - The update-credentials / update-keys transactions are paid BY THE
 *     ACCOUNT ITSELF (plain V0, not sponsored): the account must be
 *     funded before either can be submitted. The digest is the plain
 *     `AccountTransactionV0.signDigest` — never a sponsored digest.
 *   - Credential ids are 48 bytes (96 hex). A builder refuses any id
 *     that is not exactly 96 hex and never assumes one.
 *   - `currentNumberOfCredentials` is a bigint (the SDK mixes BigInt
 *     and throws on a number) and must match the supplied credential
 *     set — the builder validates the set against the chain count and
 *     refuses a mismatch.
 */

/** Credential ids are 48 bytes (96 hex). */
export const CREDENTIAL_ID_HEX_LENGTH = 96;
/** Policy cap on the TOTAL energy (base + 1 signature) of an account-update transaction (NRG). */
export const MAX_CREDENTIAL_UPDATE_ENERGY_NRG = 100_000n;

export type CredentialUpdateFailureReason =
  | 'account_address_invalid'
  | 'credential_id_invalid'
  | 'credential_index_invalid'
  | 'credential_index_out_of_range'
  | 'credential_index_already_used'
  | 'credential_zero_immutable'
  | 'would_remove_last_recovery'
  | 'current_key_invalid'
  | 'new_key_invalid'
  | 'new_key_equals_current_key'
  | 'new_key_equals_recovery_key'
  | 'recovery_key_invalid'
  | 'threshold_invalid'
  | 'current_credentials_invalid'
  | 'new_credential_invalid'
  | 'nonce_invalid'
  | 'expiry_invalid'
  | 'expiry_in_past'
  | 'expiry_too_far'
  | 'network_mismatch'
  | 'genesis_mismatch'
  | 'energy_invalid'
  | 'energy_exceeds_cap'
  | 'update_build_failed';

export type CredentialUpdateResult<T> =
  | { ok: true; build: T }
  | { ok: false; reason: CredentialUpdateFailureReason; detail?: string };

/** Chain context every credential-update builder needs. All values come from a chain read, never from a guess. */
export interface CredentialUpdateChainContext {
  /** The account's next nonce, from the chain (`getNextAccountNonce`). */
  nonce: bigint;
  /** Transaction expiry, epoch seconds. */
  expiryEpochSeconds: number;
  /** Current number of credentials on the account, from the chain. Must equal `currentCredentials.length` for `buildCredentialUpdate`. */
  currentNumberOfCredentials: bigint;
}

export interface CredentialUpdateBuildBase {
  /** The account address the transaction is built for. */
  accountAddress: string;
  /** The account nonce the transaction carries (from the chain read). */
  nonce: bigint;
  /** The transaction expiry, epoch seconds. */
  expiryEpochSeconds: number;
  /** The credential index that must sign this transaction. Null when any threshold-meeting credential may sign. */
  signingCredentialIndex: number | null;
  /** Base energy from the handler (NRG). */
  baseEnergyNRG: bigint;
  /** Total energy with 1 signature (NRG) — the energy the transaction header carries. */
  totalEnergyNRG: bigint;
  /** Digest the signing credential must sign (64 hex). Plain V0 digest — these transactions are paid by the account itself, never sponsored. */
  signDigestHex: string;
  /**
   * Signable transaction JSON in the SDK's signable shape
   * (`{ version: 0, signature: {}, header, payload }`). For
   * UpdateCredentials this is `Transaction.toJSON(signable)`. For
   * UpdateCredentialKeys it is built by hand in the same shape because
   * web-sdk v12's `Payload.toJSON` / `Payload.fromJSON` have no case
   * for type 13 (`Transaction.toJSON` throws "The provided transaction
   * type is not supported: 13") — an SDK gap, verified by execution.
   * `Transaction.signableFromJSON` therefore cannot read a rotation
   * signable back; rebuild it from `serializedPayloadHex` (via
   * `Payload.deserialize`, which DOES handle type 13) plus the header
   * fields recorded on this build (`accountAddress`, `nonce`,
   * `expiryEpochSeconds`, `baseEnergyNRG`). The sign-and-submit path
   * (`Transaction.sign` / `addSignature` / `finalize` /
   * `serializeBlockItem`) works for type 13.
   */
  signableJson: unknown;
  /** Serialized unsigned payload bytes (hex) — for audit / inspection. */
  serializedPayloadHex: string;
}

export interface CredentialKeyRotationBuild extends CredentialUpdateBuildBase {
  operation: 'rotate_credential_keys';
  /** The credential whose keys rotate: its index, its on-chain id, and the fresh public key. */
  rotatedCredential: { index: number; credId: string; newPublicKeyHex: string };
}

export interface CredentialUpdateBuild extends CredentialUpdateBuildBase {
  operation: 'update_credentials';
  /** Credential indexes added by this transaction. */
  addedIndexes: number[];
  /** Credential ids removed by this transaction. */
  removedCredentialIds: string[];
  /** The credential set the account will hold after this transaction finalizes. */
  resultingCredentials: { count: number; indexes: number[]; threshold: number; recoveryCredentialPresent: boolean };
}

/** Validate a credential id (48 bytes, 96 hex). */
function validateCredentialId(value: unknown): boolean {
  return isHex(value, CREDENTIAL_ID_HEX_LENGTH);
}

/** Validate a chain nonce (bigint ≥ 0; a non-negative integer number is accepted and converted). */
function asNonce(value: unknown): { ok: true; nonce: bigint } | { ok: false; reason: CredentialUpdateFailureReason } {
  let nonce: bigint;
  try {
    nonce = typeof value === 'bigint' ? value : BigInt(value as number);
  } catch {
    return { ok: false, reason: 'nonce_invalid' };
  }
  if (nonce < 0n) return { ok: false, reason: 'nonce_invalid' };
  return { ok: true, nonce };
}

/** Validate an energy cap (positive, ≤ the update cap). */
function validateUpdateEnergy(maxEnergyNRG: unknown): { ok: true; value: bigint } | { ok: false; reason: CredentialUpdateFailureReason } {
  let value: bigint;
  try {
    value = typeof maxEnergyNRG === 'bigint' ? maxEnergyNRG : BigInt(maxEnergyNRG as number);
  } catch {
    return { ok: false, reason: 'energy_invalid' };
  }
  if (value <= 0n) return { ok: false, reason: 'energy_invalid' };
  if (value > MAX_CREDENTIAL_UPDATE_ENERGY_NRG) return { ok: false, reason: 'energy_exceeds_cap' };
  return { ok: true, value };
}

/** Validate the current credential set (from a chain read): non-empty, unique indices 0..25, unique 96-hex ids. */
function validateCurrentCredentials(
  value: unknown,
): { ok: true; credentials: Array<{ index: number; credId: string }> } | { ok: false; reason: CredentialUpdateFailureReason } {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, reason: 'current_credentials_invalid' };
  const seenIndexes = new Set<number>();
  const seenIds = new Set<string>();
  const credentials: Array<{ index: number; credId: string }> = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) return { ok: false, reason: 'current_credentials_invalid' };
    const index = entry['index'];
    const credId = entry['credId'];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > MAX_CREDENTIAL_INDEX) {
      return { ok: false, reason: 'current_credentials_invalid' };
    }
    if (!validateCredentialId(credId)) return { ok: false, reason: 'current_credentials_invalid' };
    const lower = (credId as string).toLowerCase();
    if (seenIndexes.has(index) || seenIds.has(lower)) return { ok: false, reason: 'current_credentials_invalid' };
    seenIndexes.add(index);
    seenIds.add(lower);
    credentials.push({ index, credId: lower });
  }
  return { ok: true, credentials };
}

/** Shared pre-build validation: network, genesis, account address, nonce, expiry, energy cap. */
function validateUpdateCommon(input: {
  network: string;
  genesisHash: string;
  accountAddress: string;
  chain: CredentialUpdateChainContext;
  maxEnergyNRG?: bigint | number;
  now?: () => number;
}): { ok: true; nowSec: number; nonce: bigint; maxEnergy: bigint } | { ok: false; reason: CredentialUpdateFailureReason; detail?: string } {
  const networkError = validateNetwork(input.network, input.genesisHash);
  if (networkError) return { ok: false, reason: networkError as CredentialUpdateFailureReason };
  try {
    AccountAddress.fromBase58(input.accountAddress);
  } catch {
    return { ok: false, reason: 'account_address_invalid' };
  }
  const nonce = asNonce(input.chain?.nonce);
  if (!nonce.ok) return { ok: false, reason: nonce.reason };
  const nowSec = Math.floor((input.now ?? (() => Date.now()))() / 1000);
  const expiryError = validateExpiry(input.chain?.expiryEpochSeconds, nowSec);
  if (expiryError) return { ok: false, reason: expiryError as CredentialUpdateFailureReason };
  const maxEnergy = validateUpdateEnergy(input.maxEnergyNRG ?? MAX_CREDENTIAL_UPDATE_ENERGY_NRG);
  if (!maxEnergy.ok) return { ok: false, reason: maxEnergy.reason };
  return { ok: true, nowSec, nonce: nonce.nonce, maxEnergy: maxEnergy.value };
}

export interface CredentialKeyRotationInput {
  /** Base58 address of the agent account. */
  accountAddress: string;
  /** Credential id (96 hex) of the credential whose keys rotate — from the stored record (`agentCredentialId`) or a chain read, never assumed. */
  agentCredentialId: string;
  /** Index of the credential being rotated. The model rotates the agent credential (index 0). */
  agentCredentialIndex: number;
  /** The fresh public key (64 hex) — from `AgenticWalletManager.rotate()`. */
  newAgentPublicKeyHex: string;
  /** The current public key (64 hex) — must differ from the new key. The old key MUST still be available to sign: UpdateCredentialKeys is rejected with CredentialHolderDidNotSign unless the credential being rotated signs. */
  currentAgentPublicKeyHex: string;
  /** The owner recovery public key (64 hex) — the new key must differ from it (the two authorities stay independent). */
  recoveryPublicKeyHex: string;
  /** Chain context: nonce + expiry + current credential count. */
  chain: CredentialUpdateChainContext;
  network: string;
  genesisHash: string;
  /** Optional cap (NRG) for the TOTAL energy. Defaults to `MAX_CREDENTIAL_UPDATE_ENERGY_NRG`. */
  maxEnergyNRG?: bigint | number;
  now?: () => number;
}

/**
 * Build an UpdateCredentialKeys transaction that rotates one credential's
 * keys — a PLANNED rotation of an agent credential whose old key is still
 * available. The old key stops working the moment this transaction
 * finalizes (the credential keeps its index and id; only its key changes).
 *
 * Signing (protocol requirement, verified by a live on-chain rejection
 * 2026-11-24: tx c54c5c69… rejected CredentialHolderDidNotSign): the
 * transaction MUST be signed by the credential being rotated — the node
 * rejects UpdateCredentialKeys with CredentialHolderDidNotSign ("The
 * credential holder of the keys to be updated did not sign the
 * transaction") when any other credential signs. For the agent credential
 * (index 0) that is the OLD agent key. The recovery credential (index 1)
 * CANNOT authorize this operation, and credential index 0 can never be
 * removed or replaced via UpdateCredentials (RemoveFirstCredential).
 * This is therefore NOT a lost-key recovery: if the old key is lost, the
 * credential cannot be rotated at all — the recovery credential can only
 * ADD a new credential (race-based best effort). The digest is returned
 * unsigned; the caller signs it with the old agent key (from the signing
 * service's key store) and submits it.
 *
 * Refuses: a bad account address / credential id / key, a new key equal
 * to the current or the recovery key, an out-of-range index, a bad
 * nonce/expiry/energy, or a credential count that cannot contain the
 * index being rotated.
 */
export function buildCredentialKeyRotation(input: CredentialKeyRotationInput): CredentialUpdateResult<CredentialKeyRotationBuild> {
  try {
    const common = validateUpdateCommon(input);
    if (!common.ok) return { ok: false, reason: common.reason };
    if (!validateCredentialId(input.agentCredentialId)) {
      return { ok: false, reason: 'credential_id_invalid' };
    }
    const indexError = validateCredentialIndex(input.agentCredentialIndex);
    if (indexError) return { ok: false, reason: indexError as CredentialUpdateFailureReason };
    if (typeof input.chain?.currentNumberOfCredentials !== 'bigint' || input.chain.currentNumberOfCredentials < 1n) {
      return { ok: false, reason: 'current_credentials_invalid' };
    }
    if (input.chain.currentNumberOfCredentials <= BigInt(input.agentCredentialIndex)) {
      return { ok: false, reason: 'current_credentials_invalid', detail: 'current credential count cannot contain the index being rotated' };
    }
    if (!isHex(input.newAgentPublicKeyHex, 64)) return { ok: false, reason: 'new_key_invalid' };
    if (!isHex(input.currentAgentPublicKeyHex, 64)) return { ok: false, reason: 'current_key_invalid' };
    if (!isHex(input.recoveryPublicKeyHex, 64)) return { ok: false, reason: 'recovery_key_invalid' };
    const newKey = input.newAgentPublicKeyHex.toLowerCase();
    if (newKey === input.currentAgentPublicKeyHex.toLowerCase()) {
      return { ok: false, reason: 'new_key_equals_current_key' };
    }
    if (newKey === input.recoveryPublicKeyHex.toLowerCase()) {
      return { ok: false, reason: 'new_key_equals_recovery_key' };
    }
    const payload = Payload.updateCredentialKeys({
      credId: CredentialRegistrationId.fromHexString(input.agentCredentialId.toLowerCase()),
      keys: { keys: { 0: verifyKey('Ed25519', newKey) }, threshold: 1 },
    });
    const baseEnergy = new UpdateCredentialKeysHandler().getBaseEnergyCost({
      ...payload,
      currentNumberOfCredentials: input.chain.currentNumberOfCredentials,
    });
    const signable = new Transaction.Builder(
      { executionEnergyAmount: Energy.create(baseEnergy) },
      payload,
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(input.accountAddress),
        nonce: SequenceNumber.create(common.nonce),
        expiry: TransactionExpiry.fromEpochSeconds(input.chain.expiryEpochSeconds),
      })
      .build();
    const totalEnergy = Transaction.getEnergyCost(signable).value;
    if (totalEnergy > common.maxEnergy) return { ok: false, reason: 'energy_exceeds_cap' };
    // No sponsor is ever set on these transactions, so the pre-finalized
    // transaction is always V0; the cast narrows the SDK's union return
    // type to the V0 unsigned shape `signDigest` expects.
    const unsigned = Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned;
    const digest = AccountTransactionV0.signDigest(unsigned);
    // Protocol requirement: UpdateCredentialKeys must be signed by the
    // credential being rotated. Signing with any other credential is
    // rejected on chain with CredentialHolderDidNotSign (verified live
    // 2026-11-24: a rotation of index 0 signed by credential 1 was
    // finalized as FAILED). The previous line computed the OTHER
    // credential (agent 0 -> recovery 1); that was the bug.
    const signingCredentialIndex = input.agentCredentialIndex;
    // SDK GAP (web-sdk v12, verified by execution): `Transaction.toJSON`
    // throws for UpdateCredentialKeys because `Payload.toJSON` has no
    // case for type 13 — even though `Payload.serialize`,
    // `Payload.deserialize`, `Transaction.sign`, `addSignature`,
    // `finalize` and `serializeBlockItem` all handle it. The signable
    // JSON below is therefore built by hand in the SDK's exact signable
    // shape (`{ version: 0, signature: {}, header, payload }`, with the
    // payload JSON from the handler's own `toJSON` and the kind string
    // `updateCredentialKeys`). `Transaction.signableFromJSON` cannot read
    // it back (same gap); rebuild from `serializedPayloadHex` via
    // `Payload.deserialize` plus the header fields on this build.
    const signableJson = {
      version: 0,
      signature: {},
      header: {
        sender: input.accountAddress,
        nonce: common.nonce,
        expiry: input.chain.expiryEpochSeconds,
        executionEnergyAmount: baseEnergy,
        numSignatures: 1,
      },
      payload: {
        type: 'updateCredentialKeys',
        ...new UpdateCredentialKeysHandler().toJSON({ credId: payload.credId, keys: payload.keys }),
      },
    };
    return {
      ok: true,
      build: {
        operation: 'rotate_credential_keys',
        accountAddress: input.accountAddress,
        nonce: common.nonce,
        expiryEpochSeconds: input.chain.expiryEpochSeconds,
        signingCredentialIndex,
        baseEnergyNRG: baseEnergy,
        totalEnergyNRG: totalEnergy,
        signDigestHex: Buffer.from(digest).toString('hex'),
        signableJson,
        serializedPayloadHex: Buffer.from(Payload.serialize(payload)).toString('hex'),
        rotatedCredential: {
          index: input.agentCredentialIndex,
          credId: input.agentCredentialId.toLowerCase(),
          newPublicKeyHex: newKey,
        },
      },
    };
  } catch (e) {
    return { ok: false, reason: 'update_build_failed', detail: (e as Error)?.message ?? String(e) };
  }
}

export interface CredentialUpdateInput {
  /** Base58 address of the agent account. */
  accountAddress: string;
  /** The agent credential's index (0). */
  agentCredentialIndex: number;
  /** The recovery credential's index (agentIndex + 1). */
  recoveryCredentialIndex: number;
  /** Current credentials on the account, from a chain read (`getAccountInfo`). */
  currentCredentials: Array<{ index: number; credId: string }>;
  /** Signed CDIs to add. Each `{ index, cdi }` — the `cdi` comes from `buildSignedCredentialForExistingAccount` (step-2 shape). */
  newCredentials?: Array<{ index: number; cdi: CredentialDeploymentInfo }>;
  /** Credential ids (96 hex) to remove. */
  removeCredentialIds?: string[];
  /** Resulting account threshold (must be ≥ 1 and ≤ the resulting credential count). */
  newThreshold: number;
  /** Chain context: nonce + expiry + current credential count (must equal `currentCredentials.length`). */
  chain: CredentialUpdateChainContext;
  network: string;
  genesisHash: string;
  /** The credential index expected to sign this transaction (recorded for audit; null when any threshold-meeting credential may sign). */
  expectedSigningCredentialIndex?: number;
  /** Optional cap (NRG) for the TOTAL energy. Defaults to `MAX_CREDENTIAL_UPDATE_ENERGY_NRG`. */
  maxEnergyNRG?: bigint | number;
  now?: () => number;
}

/**
 * Build an UpdateCredentials transaction that adds and/or removes
 * credentials and sets the account threshold — the on-chain half of
 * "add a recovery credential" (step 2 is built by
 * `buildRecoveryCredentialDeployment`; this builder is the general form
 * for later adds) and of "revoke a non-initial credential" (remove a
 * credential by id).
 *
 * Hard rules enforced here (fail-closed, before anything is built):
 *
 *   - Credential index 0 can never be removed (`credential_zero_immutable`).
 *     Removing the agent credential is not possible on chain — rotate
 *     its keys instead (`buildCredentialKeyRotation`).
 *   - The account must not be left without a recovery credential: if the
 *     recovery credential is removed and no replacement is added at the
 *     recovery index, the build refuses (`would_remove_last_recovery`).
 *   - The current credential set must match the chain count, new indexes
 *     must not collide with the RESULTING set (a new credential may reuse
 *     an index freed by a removal in the same transaction — the resulting
 *     set is what must be valid; whether the node accepts that combination
 *     is flagged for Testnet verification in the recovery doc), and the
 *     resulting threshold must be ≥ 1 and ≤ the resulting credential count.
 *   - A new CDI must be structurally complete (the SDK's serializer reads
 *     `ipIdentity`, `revocationThreshold`, `arData`, `policy` and
 *     `proofs`); an incomplete CDI is refused as `new_credential_invalid`
 *     instead of failing inside the serializer.
 *
 * The transaction is returned unsigned; the caller signs its digest with
 * a credential that meets the account threshold and submits it.
 */
export function buildCredentialUpdate(input: CredentialUpdateInput): CredentialUpdateResult<CredentialUpdateBuild> {
  try {
    const common = validateUpdateCommon(input);
    if (!common.ok) return { ok: false, reason: common.reason };
    const agentIndexError = validateCredentialIndex(input.agentCredentialIndex);
    if (agentIndexError) return { ok: false, reason: agentIndexError as CredentialUpdateFailureReason };
    const recoveryIndexError = validateCredentialIndex(input.recoveryCredentialIndex);
    if (recoveryIndexError) return { ok: false, reason: recoveryIndexError as CredentialUpdateFailureReason };
    if (input.recoveryCredentialIndex !== input.agentCredentialIndex + 1) {
      return { ok: false, reason: 'credential_index_invalid', detail: 'recovery index must be agent index + 1' };
    }
    const current = validateCurrentCredentials(input.currentCredentials);
    if (!current.ok) return { ok: false, reason: current.reason };
    const currentCreds = current.credentials;
    if (typeof input.chain?.currentNumberOfCredentials !== 'bigint' || input.chain.currentNumberOfCredentials !== BigInt(currentCreds.length)) {
      return { ok: false, reason: 'current_credentials_invalid', detail: 'chain credential count does not match the supplied credential set' };
    }
    const currentByIndex = new Map(currentCreds.map((c) => [c.index, c.credId]));
    if (!currentByIndex.has(input.agentCredentialIndex)) {
      return { ok: false, reason: 'current_credentials_invalid', detail: 'agent credential index is not on the account' };
    }
    const recoveryPresent = currentByIndex.has(input.recoveryCredentialIndex);

    // Removals first: valid ids, must exist, never index 0, no
    // duplicates. The removed indexes are computed here because a new
    // credential MAY reuse an index freed by a removal in the same
    // transaction (the resulting set is what must be valid).
    const removed: string[] = [];
    const removedIndexes = new Set<number>();
    if (input.removeCredentialIds !== undefined) {
      if (!Array.isArray(input.removeCredentialIds)) return { ok: false, reason: 'credential_id_invalid' };
      for (const rawId of input.removeCredentialIds) {
        if (!validateCredentialId(rawId)) return { ok: false, reason: 'credential_id_invalid' };
        const lower = (rawId as string).toLowerCase();
        const existing = currentCreds.find((c) => c.credId === lower);
        if (!existing) return { ok: false, reason: 'current_credentials_invalid', detail: 'removed credential is not on the account' };
        if (existing.index === 0) {
          return { ok: false, reason: 'credential_zero_immutable', detail: 'credential index 0 can never be removed — rotate its keys instead' };
        }
        if (removed.includes(lower)) return { ok: false, reason: 'credential_id_invalid', detail: 'duplicate removal' };
        removed.push(lower);
        removedIndexes.add(existing.index);
      }
    }

    // New credentials: valid indexes, no collisions with the RESULTING
    // set (an index freed by a removal in this transaction is free), and
    // a structurally complete CDI — the SDK's serializer reads
    // ipIdentity, revocationThreshold, arData, policy and proofs, so a
    // CDI missing any of them is refused here with a clear reason
    // instead of failing inside the serializer.
    const added: Array<{ index: number; cdi: CredentialDeploymentInfo }> = [];
    const addedIndexes: number[] = [];
    if (input.newCredentials !== undefined) {
      if (!Array.isArray(input.newCredentials)) return { ok: false, reason: 'new_credential_invalid' };
      for (const entry of input.newCredentials) {
        if (!isPlainObject(entry)) return { ok: false, reason: 'new_credential_invalid' };
        const index = (entry as Record<string, unknown>)['index'];
        const cdi = (entry as Record<string, unknown>)['cdi'];
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > MAX_CREDENTIAL_INDEX) {
          return { ok: false, reason: 'new_credential_invalid' };
        }
        if ((currentByIndex.has(index) && !removedIndexes.has(index)) || addedIndexes.includes(index)) {
          return { ok: false, reason: 'credential_index_already_used' };
        }
        if (!isPlainObject(cdi)) return { ok: false, reason: 'new_credential_invalid' };
        const cdiCredId = (cdi as Record<string, unknown>)['credId'];
        if (!validateCredentialId(cdiCredId)) return { ok: false, reason: 'new_credential_invalid' };
        const keys = (cdi as { credentialPublicKeys?: { keys?: unknown } })['credentialPublicKeys']?.keys;
        if (!isPlainObject(keys) || Object.keys(keys).length === 0) return { ok: false, reason: 'new_credential_invalid' };
        for (const keyIdx of Object.keys(keys)) {
          const keyEntry = (keys as Record<string, unknown>)[keyIdx];
          if (!isPlainObject(keyEntry) || typeof keyEntry['verifyKey'] !== 'string' || !isHex(keyEntry['verifyKey'], 64)) {
            return { ok: false, reason: 'new_credential_invalid' };
          }
        }
        const cdiObj = cdi as Record<string, unknown>;
        if (typeof cdiObj['ipIdentity'] !== 'number' || !Number.isInteger(cdiObj['ipIdentity']) || (cdiObj['ipIdentity'] as number) < 0) {
          return { ok: false, reason: 'new_credential_invalid', detail: 'cdi.ipIdentity missing' };
        }
        if (typeof cdiObj['revocationThreshold'] !== 'number' || !Number.isInteger(cdiObj['revocationThreshold']) || (cdiObj['revocationThreshold'] as number) < 0) {
          return { ok: false, reason: 'new_credential_invalid', detail: 'cdi.revocationThreshold missing' };
        }
        if (!isPlainObject(cdiObj['arData'])) return { ok: false, reason: 'new_credential_invalid', detail: 'cdi.arData missing' };
        const policy = cdiObj['policy'];
        if (!isPlainObject(policy) || typeof policy['validTo'] !== 'string' || typeof policy['createdAt'] !== 'string' || !isPlainObject(policy['revealedAttributes'])) {
          return { ok: false, reason: 'new_credential_invalid', detail: 'cdi.policy incomplete' };
        }
        if (typeof cdiObj['proofs'] !== 'string' || ((cdiObj['proofs'] as string) !== '' && !isHex(cdiObj['proofs']))) {
          return { ok: false, reason: 'new_credential_invalid', detail: 'cdi.proofs missing' };
        }
        const lowerCredId = (cdiCredId as string).toLowerCase();
        if (currentCreds.some((c) => c.credId === lowerCredId && !removed.includes(c.credId)) || added.some((a) => (a.cdi['credId'] as string).toLowerCase() === lowerCredId)) {
          return { ok: false, reason: 'new_credential_invalid', detail: 'credential id already on the account' };
        }
        added.push({ index, cdi: cdi as unknown as CredentialDeploymentInfo });
        addedIndexes.push(index);
      }
    }

    const removesRecovery = recoveryPresent && removed.includes(currentByIndex.get(input.recoveryCredentialIndex)!);
    const addsRecovery = addedIndexes.includes(input.recoveryCredentialIndex);
    if (removesRecovery && !addsRecovery) {
      return { ok: false, reason: 'would_remove_last_recovery', detail: 'removing the recovery credential without a replacement leaves the account unrecoverable' };
    }

    const resultingIndexes = [
      ...currentCreds.map((c) => c.index).filter((i) => !removed.includes(currentByIndex.get(i)!)),
      ...addedIndexes,
    ].sort((a, b) => a - b);
    const resultingCount = resultingIndexes.length;
    if (resultingCount < 1) return { ok: false, reason: 'current_credentials_invalid', detail: 'the account would be left with no credentials' };
    if (typeof input.newThreshold !== 'number' || !Number.isInteger(input.newThreshold) || input.newThreshold < 1 || input.newThreshold > resultingCount) {
      return { ok: false, reason: 'threshold_invalid' };
    }
    let signingCredentialIndex: number | null = null;
    if (input.expectedSigningCredentialIndex !== undefined) {
      const signError = validateCredentialIndex(input.expectedSigningCredentialIndex);
      if (signError) return { ok: false, reason: signError as CredentialUpdateFailureReason };
      signingCredentialIndex = input.expectedSigningCredentialIndex;
    }

    const payload = Payload.updateCredentials({
      newCredentials: added.map(({ index, cdi }) => ({ index, cdi })),
      removeCredentialIds: removed,
      threshold: input.newThreshold,
    });
    const baseEnergy = new UpdateCredentialsHandler().getBaseEnergyCost({
      ...payload,
      currentNumberOfCredentials: input.chain.currentNumberOfCredentials,
    });
    const signable = Transaction.updateCredentials(payload, input.chain.currentNumberOfCredentials)
      .addMetadata({
        sender: AccountAddress.fromBase58(input.accountAddress),
        nonce: SequenceNumber.create(common.nonce),
        expiry: TransactionExpiry.fromEpochSeconds(input.chain.expiryEpochSeconds),
      })
      .build();
    const totalEnergy = Transaction.getEnergyCost(signable).value;
    if (totalEnergy > common.maxEnergy) return { ok: false, reason: 'energy_exceeds_cap' };
    // No sponsor is ever set on these transactions, so the pre-finalized
    // transaction is always V0; the cast narrows the SDK's union return
    // type to the V0 unsigned shape `signDigest` expects.
    const unsigned = Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned;
    const digest = AccountTransactionV0.signDigest(unsigned);
    return {
      ok: true,
      build: {
        operation: 'update_credentials',
        accountAddress: input.accountAddress,
        nonce: common.nonce,
        expiryEpochSeconds: input.chain.expiryEpochSeconds,
        signingCredentialIndex,
        baseEnergyNRG: baseEnergy,
        totalEnergyNRG: totalEnergy,
        signDigestHex: Buffer.from(digest).toString('hex'),
        signableJson: Transaction.toJSON(signable),
        serializedPayloadHex: Buffer.from(Payload.serialize(payload)).toString('hex'),
        addedIndexes,
        removedCredentialIds: removed,
        resultingCredentials: {
          count: resultingCount,
          indexes: resultingIndexes,
          threshold: input.newThreshold,
          recoveryCredentialPresent: resultingIndexes.includes(input.recoveryCredentialIndex),
        },
      },
    };
  } catch (e) {
    return { ok: false, reason: 'update_build_failed', detail: (e as Error)?.message ?? String(e) };
  }
}

// ─── deployment command (specified, not yet implemented) ────────────────────

/**
 * The exact command that performs the deployment once the missing input is
 * available. The script `scripts/deploy-agent-credential.mts` DOES NOT EXIST
 * YET — it is to be created by the integrator — and no broadcast can happen
 * until it exists AND the owner supplies the identity file AND explicitly
 * approves the broadcast. The script's contract (what it must do):
 *
 *   1. Load the identity file (0o600) and the cryptographic-parameters file;
 *      never log or print their contents.
 *   2. Build step 1 with `buildAgentCredentialDeployment()` and fail closed
 *      on any validation reason.
 *   3. Sign the step-1 digest with the agent key via the agent signing
 *      service (`AgenticWalletManager.signDigest` — binding checks +
 *      permission gate apply), assemble the signed deployment, serialize it,
 *      and submit it with the Concordium gRPC client's
 *      `sendCredentialDeploymentTransaction` — ONLY after the operator
 *      confirms the printed deployment (address, index, expiry, energy cap,
 *      estimated fee) on the command line.
 *   4. Record the returned account address via `recordFunding()` and fund
 *      the account (faucet or owner transfer).
 *   5. Build step 2 with `buildRecoveryCredentialDeployment()`, sign its
 *      digest with the agent key, assemble with
 *      `assembleSignedRecoveryCredential()`, and submit the
 *      update-credentials transaction from the funded account.
 *
 * The identity file must be supplied by the owner out of band (0o600,
 * never in chat, never in the repository, never in an environment variable
 * that lands in shell history).
 */
export function agentCredentialDeploymentCommand(args: {
  walletId: string;
  identityFile: string;
  cryptoParamsFile: string;
  credentialIndex: number;
  stateDir: string;
}): string {
  return [
    'node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts',
    `  --wallet ${args.walletId}`,
    `  --identity ${args.identityFile}`,
    `  --crypto-params ${args.cryptoParamsFile}`,
    `  --credential-index ${args.credentialIndex}`,
    `  --state-dir ${args.stateDir}`,
  ].join(' \\\n');
}
