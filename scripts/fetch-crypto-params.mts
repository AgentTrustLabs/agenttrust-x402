/**
 * Fetch Concordium Testnet global cryptographic parameters, read-only,
 * and write them to a LOCAL file (0600) for deploy-agent-credential.mts.
 *
 * No wallet material, seed, private key, or password is used or transmitted.
 * Run: npx tsx scripts/fetch-crypto-params.mts <output-file>
 */
import { writeFileSync } from 'node:fs';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const out = process.argv[2];
if (!out || out.startsWith('--')) {
  console.error('usage: npx tsx scripts/fetch-crypto-params.mts <output-file>');
  process.exit(2);
}
const host = process.env.AGENTTRUST_NODE_HOST ?? 'grpc.testnet.concordium.com';
const port = Number(process.env.AGENTTRUST_NODE_PORT ?? 20000);
const client = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl());
try {
  const p = await client.getCryptographicParameters();
  writeFileSync(out, JSON.stringify({
    onChainCommitmentKey: p.onChainCommitmentKey,
    bulletproofGenerators: p.bulletproofGenerators,
    genesisString: p.genesisString,
  }), { mode: 0o600 });
  console.log(`wrote Testnet cryptographic parameters to ${out} (0600); genesis=${p.genesisString}`);
} finally {
  try { (client as unknown as { close?: () => void }).close?.(); } catch { /* ignore */ }
}
