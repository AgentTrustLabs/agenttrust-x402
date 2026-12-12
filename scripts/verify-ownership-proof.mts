/**
 * Verify an operator ownership proof for the AgentTrust staging owner.
 *
 * Read-only against the chain: reads the account's credentials with the
 * official GrpcAccountInfoProvider and verifies the wallet signature with
 * the official verifyMessageSignature. Writes ONLY the local single-use
 * nonce ledger (a JSON file), never chain state.
 *
 * Usage:
 *   npx tsx scripts/verify-ownership-proof.mts <proof.json>
 *   proof.json = { account, network, message, signature }
 *
 * Exit 0 only when: network is Testnet, account is the expected owner,
 * message is well-formed and unexpired, the signature verifies against the
 * on-chain credentials, and the nonce has never been consumed before.
 * No private key, seed or passphrase is read, written or printed.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { verifyMessageSignature } from '@concordium/web-sdk';
import { GrpcAccountInfoProvider } from '../services/facilitator/src/grpcAccountInfoProvider.js';
import { TESTNET } from '../src/core/types.js';

const EXPECTED_OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const DOMAIN = 'domain=agenttrust-staging';
const LEDGER = '/home/ubuntu/agenttrust-d1d3-staging/ownership-nonces.json';

type Proof = { account?: unknown; network?: unknown; message?: unknown; signature?: unknown };

function fail(reason: string): never {
  console.log(JSON.stringify({ verdict: 'FAIL', reason }));
  process.exit(1);
}

const path = process.argv[2];
if (!path) fail('usage: verify-ownership-proof.mts <proof.json>');
if (!existsSync(path)) fail('proof_file_not_found');
const proof = JSON.parse(readFileSync(path, 'utf8')) as Proof;
const { account, network, message, signature } = proof;
if (typeof account !== 'string') fail('account_missing');
if (typeof network !== 'string' || network !== TESTNET.caip2) fail('wrong_network');
if (typeof message !== 'string') fail('message_missing');
if (signature === undefined || signature === null) fail('signature_missing');
if (account !== EXPECTED_OWNER) fail('account_not_expected_owner');

const lines = message.split('\n');
if (lines[0] !== 'agenttrust-ownership-proof') fail('wrong_domain_line');
const fields = new Map<string, string>();
for (const line of lines.slice(1)) {
  const i = line.indexOf('=');
  if (i < 0) fail('malformed_message_line');
  fields.set(line.slice(0, i), line.slice(i + 1));
}
if (!message.includes(DOMAIN)) fail('wrong_domain');
if (fields.get('account') !== account) fail('message_account_mismatch');
if (fields.get('network') !== network) fail('message_network_mismatch');
const nonce = fields.get('nonce') ?? '';
if (!/^[0-9a-f]{64}$/.test(nonce)) fail('bad_nonce');
const expiresRaw = fields.get('expires') ?? '';
if (!/^\d+$/.test(expiresRaw)) fail('bad_expiry');
const expires = Number(expiresRaw);
const nowSec = Math.floor(Date.now() / 1000);
if (nowSec > expires) fail('challenge_expired');
if (expires - nowSec > 600) fail('expiry_too_far');

// Single use: the nonce ledger is checked BEFORE the signature so a replay
// is reported as a replay, and consumed only AFTER a valid signature.
const ledger: string[] = existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, 'utf8')) as string[]) : [];
if (ledger.includes(nonce)) fail('nonce_replayed');

const provider = new GrpcAccountInfoProvider({ host: TESTNET.grpcHost.replace(/^https?:\/\//, ''), port: TESTNET.grpcPort, network: TESTNET.caip2 });
const info = await provider.getAccountInfo(account, TESTNET.caip2);
if (!info) fail('account_not_found');

let ok = false;
try {
  ok = await verifyMessageSignature(message, signature as never, info);
} catch {
  ok = false;
}
if (!ok) fail('invalid_signature');

ledger.push(nonce);
writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
console.log(
  JSON.stringify({
    verdict: 'VERIFIED',
    account,
    network,
    nonce,
    expires,
    verifiedAt: new Date().toISOString(),
    method: 'verifyMessageSignature (official web-sdk) over on-chain credentials (GrpcAccountInfoProvider)',
    replayGuard: `nonce consumed in ${LEDGER}`,
  }),
);
