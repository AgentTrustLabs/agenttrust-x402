/**
 * Local-only Concordium Testnet identity recovery for Agent A provisioning.
 *
 * Uses the official SDK v12 flow documented by Concordium:
 *   - ConcordiumHdWallet.fromSeedPhrase(seedPhrase, 'Testnet')
 *   - getIdCredSec / getPrfKey / getSignatureBlindingRandomness
 *   - createIdentityRecoveryRequestWithKeys
 *   - GET <ipInfo metadata.recoveryStart>?state=<stringified request>
 *   - response `{ v, value }` is the recovered identityObject
 *
 * The caller must obtain the seed phrase through a protected TTY prompt or a
 * protected 0600 input file. This module NEVER accepts a seed in argv, never
 * logs secret material, and never writes any file or database.
 */
import {
  ConcordiumHdWallet,
  createIdentityRecoveryRequestWithKeys,
} from '@concordium/web-sdk';
import type { ArInfo, CryptographicParameters, IdentityInput, IpInfo } from '@concordium/web-sdk';
import { validateIdentityInput } from './agentCredentialDeployment.js';
import { validateIdentityNumberPair } from './agentProvisioning.js';

export const TESTNET_IP_INFO_URL = 'https://wallet-proxy.testnet.concordium.com/v2/ip_info';
export const TESTNET_NETWORK = 'Testnet' as const;
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const TESTNET_GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
export const AGENTTRUST_REQUIRED_IP_IDENTITY = 0;

export interface TestnetProviderMetadata {
  ipInfo: IpInfo;
  arsInfos: Record<string, ArInfo>;
  recoveryStartUrl: string;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname.length > 0;
  } catch { return false; }
}

export type ParseProviderResult =
  | { ok: true; provider: TestnetProviderMetadata }
  | { ok: false; reason: string };

/** Parse the official wallet-proxy v2/ip_info response; Testnet IP index 0 only. */
export function parseTestnetIpInfoResponse(body: unknown): ParseProviderResult {
  if (!Array.isArray(body) || body.length === 0) return { ok: false, reason: 'ip_info_empty' };
  const matches = body.filter((entry) => {
    if (!plainObject(entry) || !plainObject(entry['ipInfo'])) return false;
    const ipInfo = entry['ipInfo'] as Record<string, unknown>;
    return ipInfo['ipIdentity'] === AGENTTRUST_REQUIRED_IP_IDENTITY;
  });
  if (matches.length !== 1) return { ok: false, reason: `ip_identity_0_count_${matches.length}` };
  const entry = matches[0] as Record<string, unknown>;
  const ipInfo = entry['ipInfo'] as Record<string, unknown>;
  const arsInfos = entry['arsInfos'];
  const metadata = entry['metadata'];
  if (!plainObject(ipInfo) || typeof ipInfo['ipVerifyKey'] !== 'string' || typeof ipInfo['ipCdiVerifyKey'] !== 'string') {
    return { ok: false, reason: 'ip_info_invalid' };
  }
  if (!plainObject(ipInfo['ipDescription']) || typeof (ipInfo['ipDescription'] as Record<string, unknown>)['name'] !== 'string') {
    return { ok: false, reason: 'ip_description_invalid' };
  }
  if (!plainObject(arsInfos) || Object.keys(arsInfos).length === 0) return { ok: false, reason: 'ars_infos_invalid' };
  for (const [key, value] of Object.entries(arsInfos)) {
    if (!/^\d+$/.test(key) || !plainObject(value) || typeof value['arPublicKey'] !== 'string' || !plainObject(value['arDescription'])) {
      return { ok: false, reason: 'ars_info_invalid' };
    }
  }
  if (!plainObject(metadata) || !isHttpsUrl(metadata['recoveryStart'])) {
    return { ok: false, reason: 'recovery_start_invalid' };
  }
  return {
    ok: true,
    provider: {
      ipInfo: ipInfo as unknown as IpInfo,
      arsInfos: arsInfos as unknown as Record<string, ArInfo>,
      recoveryStartUrl: metadata['recoveryStart'],
    },
  };
}

export type ValidateStateResult = { ok: true; state: string } | { ok: false; reason: string };

/** Validate the official recovery request state before sending it to the IDP. */
export function validateRecoveryRequestState(state: unknown): ValidateStateResult {
  if (typeof state !== 'string' || state.length === 0) return { ok: false, reason: 'state_missing' };
  let parsed: unknown;
  try { parsed = JSON.parse(state); } catch { return { ok: false, reason: 'state_not_json' }; }
  if (!plainObject(parsed)) return { ok: false, reason: 'state_shape_invalid' };
  // Official IDP state is the SDK wrapper `{ idRecoveryRequest: Versioned<...> }`.
  const request = Object.keys(parsed).sort().join(',') === 'idRecoveryRequest'
    ? parsed['idRecoveryRequest']
    : parsed;
  if (!plainObject(request) || Object.keys(request).sort().join(',') !== 'v,value') return { ok: false, reason: 'state_shape_invalid' };
  if (!Number.isInteger(request['v'])) return { ok: false, reason: 'state_version_invalid' };
  const value = request['value'];
  if (!plainObject(value) || Object.keys(value).sort().join(',') !== 'idCredPub,proof,timestamp') {
    return { ok: false, reason: 'request_shape_invalid' };
  }
  if (typeof value['idCredPub'] !== 'string' || value['idCredPub'].length === 0) return { ok: false, reason: 'id_cred_pub_invalid' };
  if (typeof value['proof'] !== 'string' || value['proof'].length === 0) return { ok: false, reason: 'proof_invalid' };
  if (!Number.isFinite(value['timestamp']) || (value['timestamp'] as number) <= 0) return { ok: false, reason: 'timestamp_invalid' };
  return { ok: true, state };
}

export type ValidateRecoveryResponseResult =
  | { ok: true; identityObject: Record<string, unknown> }
  | { ok: false; reason: string };

/** Validate an official IDP recovery response; no secret values are logged. */
export function validateRecoveryResponse(args: { status: number; body: unknown }): ValidateRecoveryResponseResult {
  if (args.status !== 200) return { ok: false, reason: `http_${args.status}` };
  const body = args.body;
  if (!plainObject(body) || Object.keys(body).sort().join(',') !== 'v,value') return { ok: false, reason: 'response_shape_invalid' };
  if (!Number.isInteger(body['v'])) return { ok: false, reason: 'response_version_invalid' };
  const value = body['value'];
  if (!plainObject(value)) return { ok: false, reason: 'identity_object_invalid' };
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'attributeList,preIdentityObject,signature' && keys !== 'attributeList,preIdentityObject,signature,version') {
    return { ok: false, reason: `identity_object_shape_invalid:${keys}` };
  }
  if (!plainObject(value['preIdentityObject']) || !plainObject(value['attributeList'])) {
    return { ok: false, reason: 'identity_object_fields_invalid' };
  }
  if (typeof value['signature'] !== 'string' || value['signature'].length === 0) {
    return { ok: false, reason: 'identity_signature_invalid' };
  }
  return { ok: true, identityObject: value };
}

/** Remove seed/secret-like material from error text; errors never carry values. */
export function redactRecoveryError(error: unknown, ...secrets: Array<string | undefined>): string {
  let message = error instanceof Error ? (error.message ?? '') : String(error ?? 'unknown');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) message = message.split(secret).join('[redacted]');
  }
  message = message.replace(/\b[0-9a-fA-F]{64,}\b/g, '[redacted-hex]');
  const words = message.trim().split(/\s+/);
  if (words.length >= 12 && words.slice(0, 12).every((w) => /^[a-z]+$/.test(w))) {
    message = '[redacted-seed] ' + words.slice(12).join(' ');
  }
  return `identity_recovery_error: ${message.slice(0, 240)}`;
}

export type AllocationResult = { ok: true; pair: { agent: number; recovery: number } } | { ok: false; reason: string };

/** Validate an explicitly allocated pair against authoritative used indexes. */
export function assertCredentialPairAvailable(agent: unknown, usedIndexes: unknown): AllocationResult {
  const result = validateIdentityNumberPair(agent, Number(agent) + 1, usedIndexes);
  if (!result.ok) return { ok: false, reason: result.reason };
  return { ok: true, pair: { agent: result.pair.agentIdentityNumber, recovery: result.pair.recoveryIdentityNumber } };
}

export interface RecoverIdentityInputArgs {
  seedPhrase: string;
  identityIndex: number;
  credentialNumber?: number;
  provider: TestnetProviderMetadata;
  cryptographicParameters: CryptographicParameters;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
  timeoutMs?: number;
}

export interface RecoverIdentityInputResult {
  ok: true;
  identityInput: IdentityInput;
  meta: {
    ipIdentity: number;
    identityIndex: number;
    recoveryStartUrl: string;
    prfKeyPresent: boolean;
    idCredSecretPresent: boolean;
    randomnessPresent: boolean;
  };
}

export type RecoverIdentityInputOutcome = RecoverIdentityInputResult | { ok: false; reason: string };

/** Recover an IdentityInput in memory using the official IDP recovery flow. */
export async function recoverIdentityInput(args: RecoverIdentityInputArgs): Promise<RecoverIdentityInputOutcome> {
  let wallet: ConcordiumHdWallet;
  try {
    wallet = ConcordiumHdWallet.fromSeedPhrase(args.seedPhrase, TESTNET_NETWORK);
  } catch (e) {
    return { ok: false, reason: redactRecoveryError(e, args.seedPhrase) };
  }
  const ipIdentity = args.provider.ipInfo.ipIdentity;
  if (ipIdentity !== AGENTTRUST_REQUIRED_IP_IDENTITY) return { ok: false, reason: 'wrong_ip_identity' };
  if (!Number.isInteger(args.identityIndex) || args.identityIndex < 0) return { ok: false, reason: 'identity_index_invalid' };

  let idCredSec: string;
  let prfKey: string;
  let randomness: string;
  try {
    idCredSec = wallet.getIdCredSec(ipIdentity, args.identityIndex).toString('hex');
    prfKey = wallet.getPrfKey(ipIdentity, args.identityIndex).toString('hex');
    randomness = wallet.getSignatureBlindingRandomness(ipIdentity, args.identityIndex).toString('hex');
  } catch (e) {
    return { ok: false, reason: redactRecoveryError(e, args.seedPhrase) };
  }

  let state: string;
  try {
    const request = createIdentityRecoveryRequestWithKeys({
      globalContext: args.cryptographicParameters,
      ipInfo: args.provider.ipInfo,
      timestamp: Math.floor((args.nowSeconds ?? (() => Date.now()))() / 1000),
      idCredSec,
    });
    state = JSON.stringify({ idRecoveryRequest: request });
  } catch (e) {
    return { ok: false, reason: redactRecoveryError(e, args.seedPhrase, idCredSec) };
  }
  const stateCheck = validateRecoveryRequestState(state);
  if (!stateCheck.ok) return { ok: false, reason: stateCheck.reason };

  const url = new URL(args.provider.recoveryStartUrl);
  url.searchParams.set('state', stateCheck.state);
  const fetchImpl = args.fetchImpl ?? fetch;
  let response: { status: number; body: unknown };
  try {
    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(args.timeoutMs ?? 20_000),
    });
    let body: unknown = null;
    try { body = await res.json(); } catch { return { ok: false, reason: 'recovery_response_not_json' }; }
    response = { status: res.status, body };
  } catch (e) {
    return { ok: false, reason: redactRecoveryError(e, args.seedPhrase, idCredSec) };
  }
  const checked = validateRecoveryResponse(response);
  if (!checked.ok) return { ok: false, reason: checked.reason };

  let attributeRandomness: Record<string, string> | undefined;
  if (Number.isInteger(args.credentialNumber) && (args.credentialNumber as number) >= 0) {
    const chosen = (checked.identityObject as { attributeList?: { chosenAttributes?: Record<string, unknown> } }).attributeList?.chosenAttributes;
    if (chosen && typeof chosen === 'object') {
      attributeRandomness = {};
      for (const attribute of Object.keys(chosen)) {
        attributeRandomness[attribute] = wallet
          .getAttributeCommitmentRandomness(ipIdentity, args.identityIndex, args.credentialNumber as number, attribute as never)
          .toString('hex');
      }
    }
  }
  const identityInput: IdentityInput & { attributeRandomness?: Record<string, string> } = {
    identityProvider: { ipInfo: args.provider.ipInfo, arsInfos: args.provider.arsInfos },
    identityObject: checked.identityObject,
    prfKey,
    idCredSecret: idCredSec,
    randomness,
    ...(attributeRandomness !== undefined ? { attributeRandomness } : {}),
  };
  const shape = validateIdentityInput(identityInput);
  if (shape !== null) return { ok: false, reason: `identity_input_${shape}` };

  return {
    ok: true,
    identityInput,
    meta: {
      ipIdentity,
      identityIndex: args.identityIndex,
      recoveryStartUrl: args.provider.recoveryStartUrl,
      prfKeyPresent: prfKey.length > 0,
      idCredSecretPresent: idCredSec.length > 0,
      randomnessPresent: randomness.length > 0,
    },
  };
}
