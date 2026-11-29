// Read the transfer + sponsor details of the second payment tx (READ-ONLY).
import { TransactionHash } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const TX = 'bc3e0a8365a94d7d8937d5511d5525fbd5a28e95b39b4a52c0531b1bad2a9603';
const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const status = await client.getBlockItemStatus(TransactionHash.fromHexString(TX));
const outcome = status.outcome as { blockHash: string; summary: Record<string, unknown> };
const s = outcome.summary as Record<string, unknown>;
const big = (v: unknown): string => (typeof v === 'bigint' ? v.toString() : String((v as { value?: bigint })?.value ?? v));
console.log('blockHash:', outcome.blockHash);
console.log('sender:', (s['sender'] as { address?: string })?.address ?? s['sender']);
console.log('sponsor:', (s['sponsor'] as { address?: string })?.address ?? s['sponsor']);
console.log('energyCost:', big(s['energyCost']));
console.log('transfer:', JSON.stringify(s['transfer'], (k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
console.log('transactionType:', s['transactionType']);
