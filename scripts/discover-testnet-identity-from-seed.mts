/**
 * LOCAL-ONLY: discover authoritative Testnet Agent A identity metadata from
 * seed phrase + on-chain credential evidence. No encrypted backup required.
 *
 * The operator seed is accepted only via hidden TTY or a protected 0600 file.
 * The script writes NON-SECRET metadata only, and performs no auth/signing,
 * provisioning attempt, deployment, funding, or broadcast.
 */
import { existsSync, lstatSync, openSync, readFileSync, writeFileSync, closeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress, CredentialRegistrationId } from '@concordium/web-sdk';
import { TESTNET_CAIP2, TESTNET_GENESIS_HASH, redactRecoveryError } from '../src/pairing/identityRecovery.js';
import {
  findIdentityIndexFromOnChainCredential,
  deriveUsedIdentityNumbersFromOnChain,
  buildLocalMetadata,
} from '../src/pairing/identityMetadataDiscovery.js';
import { backupFileProblem } from '../src/pairing/usedIdentityNumbers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
function value(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) return undefined;
  return v;
}
function fail(message: string): never { console.error(`discover-testnet-identity-from-seed: ${message}`); process.exit(1); }

const walletAddress = value('--wallet-address');
const outPath = value('--out');
const seedFilePath = value('--seed-file');
const walletId = value('--wallet-id');
const signingPublicKeyHex = value('--signing-public-key');
const identityName = value('--identity-name') ?? '(seed-derived Testnet identity)';
const maxRaw = value('--max-identity-index') ?? '25';
if (!walletAddress || !outPath) {
  console.error('usage: npx tsx scripts/discover-testnet-identity-from-seed.mts --wallet-address <account> --out <metadata.json> [--seed-file <0600>] [--wallet-id <id>] [--signing-public-key <64-hex>] [--identity-name <name>] [--max-identity-index <n>]');
  process.exit(2);
}
if (args.includes('--seed') || args.includes('--seed-phrase')) fail('seed phrase must never be passed in argv');
const maxIdentityIndex = Number(maxRaw);
if (!Number.isInteger(maxIdentityIndex) || maxIdentityIndex < 0) fail('--max-identity-index must be a non-negative integer');

const out = resolve(outPath);
if (out.startsWith(REPO_ROOT + '/')) fail('--out must be outside the repository');
if (existsSync(out)) fail('--out already exists; refusing to overwrite metadata');
if (!existsSync(dirname(out))) fail('--out directory does not exist');

function protectedSeedFile(path: string): string {
  const problem = backupFileProblem(path);
  if (problem !== null) fail(`seed file: ${problem}`);
  const st = lstatSync(path);
  if (!st.isFile() || (st.mode & 0o777) !== 0o600) fail('seed file must be a regular 0600 file');
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}

async function readSeed(): Promise<string> {
  if (seedFilePath !== undefined) return protectedSeedFile(seedFilePath);
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('hidden TTY required unless --seed-file <0600> is used');
  process.stderr.write('Owner seed phrase (input hidden): ');
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true); stdin.resume(); stdin.setEncoding('utf8');
  let raw = '';
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === '\n' || ch === '\r') { cleanup(); resolvePromise(); return; }
          if (ch === '\u0003' || ch === '\u0004') { cleanup(); reject(new Error('input cancelled')); return; }
          if (ch === '\u007f' || ch === '\b') { raw = raw.slice(0, -1); continue; }
          raw += ch;
        }
      };
      const cleanup = () => { stdin.off('data', onData); stdin.setRawMode?.(wasRaw ?? false); stdin.pause(); };
      stdin.on('data', onData);
    });
  } finally { stdin.setRawMode?.(wasRaw ?? false); }
  process.stderr.write('\n');
  return raw.trim();
}

let seedPhrase: string;
try { seedPhrase = await readSeed(); }
catch (e) { fail(redactRecoveryError(e)); }

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
let cryptoParams;
let accountInfo;
try {
  const cs = await client.getConsensusStatus();
  if (String(cs.genesisBlock) !== TESTNET_GENESIS_HASH) fail('node genesis is not Concordium Testnet');
  cryptoParams = await client.getCryptographicParameters();
  accountInfo = await client.getAccountInfo(AccountAddress.fromBase58(walletAddress));
} catch (e) { fail(redactRecoveryError(e)); }

const onChainCredentialIds = Object.values(accountInfo.accountCredentials ?? {})
  .map((c: any) => c?.value?.contents?.credId)
  .filter((v: unknown): v is string => typeof v === 'string' && v.length === 96);

let match;
try {
  const r = await findIdentityIndexFromOnChainCredential({
    seedPhrase, ipIdentity: 0, targetAccountAddress: walletAddress,
    onChainCredentialIds, cryptographicParameters: cryptoParams, maxIdentityIndex,
  });
  if (!r.ok) fail(r.reason);
  match = r.match;
} catch (e) { fail(redactRecoveryError(e)); }

async function credentialExists(credentialId: string): Promise<boolean> {
  try {
    await client.getAccountInfo(CredentialRegistrationId.fromHexString(credentialId));
    return true;
  } catch (e: any) {
    const code = e?.code;
    const message = String(e?.message ?? '');
    if (code === 'NOT_FOUND' || /not found/i.test(message)) return false;
    throw e;
  }
}

let used;
try {
  const r = await deriveUsedIdentityNumbersFromOnChain({
    seedPhrase, ipIdentity: 0, identityIndex: match.identityIndex,
    cryptographicParameters: cryptoParams, credentialExists,
  });
  if (!r.ok) fail(r.reason);
  used = r;
} catch (e) { fail(redactRecoveryError(e)); }
try { (client as unknown as { close?: () => void }).close?.(); } catch {}

const metadata = buildLocalMetadata({
  identityName,
  nextAccountNumber: used.nextAccountNumber,
  usedIdentityNumbers: used.usedIdentityNumbers,
  identityIndex: match.identityIndex,
  accountCredentialCounter: match.credentialCounter,
  accountAddress: match.accountAddress,
  network: TESTNET_CAIP2,
  ...(walletId ? { walletId } : {}),
  ...(signingPublicKeyHex ? { signingPublicKeyHex } : {}),
});

let fd = -1;
try {
  fd = openSync(out, 'wx', 0o600);
  writeFileSync(fd, JSON.stringify(metadata, null, 2), 'utf8');
  closeSync(fd); fd = -1;
} catch (e) {
  if (fd >= 0) { try { closeSync(fd); } catch {} }
  fail(redactRecoveryError(e));
}
console.log('seed-only identity metadata discovery PASS — no secrets printed');
console.log(`  identityIndex:       ${metadata.identityIndex}`);
console.log(`  nextAccountNumber:   ${metadata.nextAccountNumber}`);
console.log(`  usedIdentityNumbers: ${metadata.usedIdentityNumbers.join(',') || '(none)'}`);
console.log(`  owner account:       ${metadata.accountAddress}`);
console.log(`  metadata file:       ${out} (0600, non-secret)`);
