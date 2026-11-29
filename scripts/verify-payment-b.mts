/**
 * Independent on-chain verification for the Agent B first x402 payment.
 * Reads the tx status + both accounts directly from the Testnet node.
 * No signing, no broadcast, no DB writes.
 *
 * Tx: 6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251
 * Expected: sender 4jaNVVej… (Agent B), recipient 4dWn… (provider),
 * amount 1 microCCD, FINALIZED.
 */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { TransactionHash } from '@concordium/web-sdk';
import { AccountAddress } from '@concordium/web-sdk';

const TX_HASH = '6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251';
const SENDER = '4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe';
const RECIPIENT = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());

function big(v: unknown): string {
  return typeof v === 'bigint' ? v.toString() : String(v);
}

async function main(): Promise<void> {
  // --- Tx status ---
  const status = await client.getBlockItemStatus(TransactionHash.fromHexString(TX_HASH));
  const out = status.outcome as unknown as Record<string, unknown>;
  // Finalized variant carries blockHash + summary; other variants carry a
  // status string. Detect by shape, not by a string comparison.
  const isFinalized = out && typeof out === 'object' && 'summary' in out;
  console.log('finalized:', isFinalized);
  if (isFinalized) {
    const summary = out.summary as Record<string, unknown>;
    console.log('  blockHash:', String((out.blockHash as { toString(): string }).toString()));
    console.log('  type:', String(summary.type));
    console.log('  transactionType:', String(summary.transactionType));
    const sender = summary.sender as { address?: string } | undefined;
    console.log('  sender:', sender?.address ?? 'n/a');
    console.log('  senderCost (microCCD):', big((summary.cost as { microCcdAmount?: bigint } | bigint | undefined)?.microCcdAmount ?? summary.cost));
    console.log('  energyCost:', big((summary.energyCost as { value?: bigint } | bigint | undefined)?.value ?? summary.energyCost));
    const sponsor = summary.sponsor as { cost?: { microCcdAmount?: bigint }; sponsor?: { address?: string } } | undefined;
    if (sponsor) {
      console.log('  sponsor:', sponsor.sponsor?.address ?? 'n/a', 'sponsorCost (microCCD):', big(sponsor.cost?.microCcdAmount ?? 'n/a'));
    }
    const transfer = summary.transfer as { tag?: string; amount?: { microCcdAmount?: bigint }; to?: { address?: string } } | undefined;
    if (transfer) {
      console.log('  transfer tag:', transfer.tag);
      console.log('  transfer amount (microCCD):', big(transfer.amount?.microCcdAmount ?? 'n/a'));
      console.log('  transfer to:', transfer.to?.address ?? 'n/a');
    }
  } else {
    console.log('  outcome:', JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  }

  // --- Accounts ---
  for (const [label, addr] of [
    ['Agent B (sender)', SENDER],
    ['Provider (recipient)', RECIPIENT],
    ['Sponsor (fee payer)', SPONSOR],
  ] as const) {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(addr));
    const bal = info.accountAmount.microCcdAmount;
    const nonce = info.accountNonce;
    console.log(`${label}: balance=${big(bal)} microCCD (${(Number(bal) / 1e6).toFixed(6)} CCD), nonce=${big(nonce.value)}`);
  }
}

main().catch((e) => {
  console.error('VERIFY FAILED:', (e as Error).message);
  process.exit(1);
});
