// Browser entry for signing the approved CIS-8004 registration from the
// review page through the Concordium Wallet for Web extension.
//
// WHY THIS SHAPE: the extension's compatibility layer deliberately OVERWRITES
// the Update payload's `message` with `Parameter.empty()` and re-serializes it
// from the separate `parameters` + `schema` arguments
// (concordium-browser-wallet: wallet-api/compatibility.ts +
// shared/utils/payload-helpers.ts `parsePayload`). Passing an already-encoded
// `message` therefore signs an EMPTY parameter, which the contract rejects.
// We pass the same schema-driven path the extension uses, and verify locally
// that it reproduces the approved parameter bytes before opening the wallet.
import {
  AccountTransactionType,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
} from '@concordium/web-sdk';
import { serializeReceiveContractParameters } from '@concordium/rust-bindings';

/** Build the Update payload the extension expects (message intentionally left to the wallet). */
export function buildUpdatePayload(txJson) {
  const payload = txJson && txJson.payload ? txJson.payload : {};
  const header = txJson && txJson.header ? txJson.header : {};
  return {
    amount: CcdAmount.fromMicroCcd(BigInt(String(payload.amount ?? '0'))),
    address: ContractAddress.create(BigInt(payload.address.index), BigInt(payload.address.subindex ?? 0)),
    receiveName: ReceiveName.fromStringUnchecked(payload.receiveName),
    message: Parameter.empty(),
    maxContractExecutionEnergy: Energy.create(BigInt(String(header.executionEnergyAmount))),
  };
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Re-serialize the contract parameters exactly like the extension does
 * (schema-driven, module schema of the deployed contract) and compare with the
 * approved parameter bytes. Returns the comparison; never signs.
 */
export function verifyParameters({ schemaHex, contractName, entrypoint, parameters, expectedParameterHex }) {
  const producedHex = serializeReceiveContractParameters(
    JSON.stringify(parameters),
    schemaHex,
    contractName,
    entrypoint,
    0,
    true,
  );
  return {
    producedHex,
    producedLength: producedHex.length / 2,
    expectedLength: expectedParameterHex.length / 2,
    matches: producedHex === expectedParameterHex,
  };
}

/** Human-readable summary of what the wallet is about to sign (no secrets). */
export function describeUpdate(txJson) {
  const p = buildUpdatePayload(txJson);
  return {
    contractIndex: p.address.index.toString(),
    contractSubindex: p.address.subindex.toString(),
    receiveName: p.receiveName.toString(),
    amountMicroCcd: p.amount.microCcdAmount.toString(),
    energy: p.maxContractExecutionEnergy.value.toString(),
    messageHexAtBoundary: toHex(p.message.buffer),
  };
}

/**
 * Ask the wallet to sign and submit the registration with the schema-driven
 * parameter path. Resolves with the transaction hash the wallet returns; the
 * wallet broadcasts only after the operator confirms in its own UI.
 */
export async function sendRegistration(provider, account, txJson, parameters, schemaBase64, schemaVersion = 0) {
  const payload = buildUpdatePayload(txJson);
  return provider.sendTransaction(
    account,
    AccountTransactionType.Update,
    payload,
    parameters,
    { type: 'module', value: schemaBase64 },
    schemaVersion,
  );
}
