// Preflight chain read for Agent B second payment (READ-ONLY).
// Reads account balances + nonces from the Concordium Testnet node.
// No signing, no broadcast, no state change.
import { AccountAddress } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const big = (v: unknown): string => (typeof v === 'bigint' ? v.toString() : String((v as { value?: bigint })?.value ?? v));

async function read(addr: string, label: string) {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(addr));
  const bal = (info as unknown as { accountAmount: bigint }).accountAmount;
  const nonce = (info as unknown as { accountNonce: { value: bigint } }).accountNonce;
  console.log(`${label}: balance=${big(bal)} microCCD (${(Number(bal) / 1e6).toFixed(6)} CCD), nonce=${big(nonce.value)}`);
}

await read('4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe', 'Agent B (sender)');
await read('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', 'Provider (recipient)');
await read('3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK', 'Sponsor (fee payer)');
await read('32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E', 'Agent A (must be unchanged)');
