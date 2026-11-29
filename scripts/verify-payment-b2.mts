// Post-payment verification for Agent B SECOND payment (READ-ONLY).
// Verifies: task record, facilitator detail, on-chain tx + block,
// sender/recipient/amount/sponsor, Agent B + Agent A balances/nonces.
// No signing, no broadcast, no state change.
import { AccountAddress, TransactionHash } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const TASK_ID = '6e112e3e-c001-457b-bb0d-5f43f41e3cae';
const DIGEST = '55db45c36df6c1aebed967fcdfc4dfb53dea90a394539613ab87daa334c7e159';
const TX = 'bc3e0a8365a94d7d8937d5511d5525fbd5a28e95b39b4a52c0531b1bad2a9603';

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());

// 1. Task record.
const taskRes = await fetch(`http://127.0.0.1:4020/api/a2a/tasks/${TASK_ID}`);
const task = (await taskRes.json()) as Record<string, unknown>;
console.log('task:', JSON.stringify({
  taskId: task['taskId'],
  callerAgentId: task['callerAgentId'],
  walletId: task['walletId'],
  providerAgentId: task['providerAgentId'],
  paymentStatus: task['paymentStatus'],
  paymentDigest: task['paymentDigest'],
  txHash: task['txHash'],
  taskState: task['taskState'],
  skillId: task['skillId'],
}, null, 1));

// 2. Facilitator detail.
const facRes = await fetch(`http://127.0.0.1:8787/payment/${DIGEST}`);
const fac = (await facRes.json()) as Record<string, unknown>;
console.log('facilitator:', JSON.stringify({
  state: fac['state'],
  finalized: fac['finalized'],
  transactionHash: fac['transactionHash'],
  paymentDigest: fac['paymentDigest'],
}, null, 1));

// 3. On-chain tx (finalized block + summary).
const status = await client.getBlockItemStatus(TransactionHash.fromHexString(TX));
const outcome = status.outcome as string | { blockHash: string; summary: Record<string, unknown> };
if (typeof outcome === 'string') {
  console.log('chain tx status:', outcome);
} else {
  const s = outcome.summary as Record<string, unknown>;
  const sender = (s['sender'] as { address?: string })?.address ?? s['sender'];
  const cost = (s as Record<string, unknown>)['cost'];
  console.log('chain tx:', JSON.stringify({
    outcome: 'finalized',
    blockHash: outcome.blockHash,
    sender,
    cost: typeof cost === 'bigint' ? cost.toString() : String(cost),
    type: s['type'],
    energy: typeof (s['energy'] as bigint | undefined) === 'bigint' ? (s['energy'] as bigint).toString() : String(s['energy']),
  }, null, 1));
  // The transfer details live in the accountTransaction summary.
  const effects = s as Record<string, unknown>;
  console.log('chain summary keys:', Object.keys(s).join(','));
  if (effects['transferred'] !== undefined) {
    console.log('transferred:', JSON.stringify(effects['transferred']));
  }
}

// 4. Balances + nonces.
const big = (v: unknown): string => (typeof v === 'bigint' ? v.toString() : String((v as { value?: bigint })?.value ?? v));
async function read(addr: string, label: string) {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(addr));
  const bal = (info as unknown as { accountAmount: bigint }).accountAmount;
  const nonce = (info as unknown as { accountNonce: { value: bigint } }).accountNonce;
  // accountAmount may be a CcdAmount object; use its microCcdAmount when present.
  const micro = (bal as unknown as { microCcdAmount?: bigint })?.microCcdAmount ?? bal;
  console.log(`${label}: balance_microCCD=${big(micro)}, nonce=${big(nonce.value)}`);
}
await read('4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe', 'Agent B (sender)');
await read('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', 'Provider (recipient)');
await read('3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK', 'Sponsor (fee payer)');
await read('32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E', 'Agent A (must be unchanged)');
