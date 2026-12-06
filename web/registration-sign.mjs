// Browser entry for signing the approved CIS-8004 registration from the
// review page through the Concordium Wallet for Web extension.
//
// The extension's official API is provider.sendTransaction(account, type,
// payload) with SDK-typed payload fields (never raw hex/numbers), so this
// module is bundled with the real @concordium/web-sdk and the page only
// calls these functions. No key material is ever handled here.
import {
  AccountTransactionType,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
} from '@concordium/web-sdk';

/** Build the Update payload from the unsigned transaction JSON shown on the page. */
export function buildUpdatePayload(txJson) {
  const payload = txJson && txJson.payload ? txJson.payload : {};
  const header = txJson && txJson.header ? txJson.header : {};
  return {
    amount: CcdAmount.fromMicroCcd(BigInt(String(payload.amount ?? '0'))),
    address: ContractAddress.create(BigInt(payload.address.index), BigInt(payload.address.subindex ?? 0)),
    receiveName: ReceiveName.fromStringUnchecked(payload.receiveName),
    message: Parameter.fromHexString(payload.message),
    maxContractExecutionEnergy: Energy.create(BigInt(String(header.executionEnergyAmount))),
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
    parameterHex: Array.from(p.message.buffer, (b) => b.toString(16).padStart(2, '0')).join(''),
  };
}

/**
 * Ask the wallet to sign and submit the registration. Resolves with the
 * transaction hash the wallet returns; the wallet broadcasts only after the
 * operator confirms in its own UI.
 */
export async function sendRegistration(provider, account, txJson) {
  const payload = buildUpdatePayload(txJson);
  return provider.sendTransaction(account, AccountTransactionType.Update, payload);
}
