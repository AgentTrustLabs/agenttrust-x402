/**
 * LOCAL-ONLY: discover authoritative Testnet identity metadata for Agent A.
 * Reads an encrypted Concordium mobile-wallet backup and a protected seed,
 * confirms identityIndex via the official IDP recovery API, matches the
 * derived credential against the on-chain owner account, and writes ONLY
 * non-secret metadata for the existing recovery helper.
 */
import { existsSync, lstatSync, openSync, readFileSync, writeFileSync, closeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptMobileWalletExport } from '@concordium/web-sdk/nodejs';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress } from '@concordium/web-sdk';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  TESTNET_IP_INFO_URL,
  parseTestnetIpInfoResponse,
  redactRecoveryError,
} from '../src/pairing/identityRecovery.js';
import {
  findIdentityIndexFromBackup,
  findIdentityIndexFromOnChainCredential,
  buildLocalMetadata,
} from '../src/pairing/identityMetadataDiscovery.js';
import { backupFileProblem, readPasswordFile } from '../src/pairing/usedIdentityNumbers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
function value(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) return undefined;
  return v;
}
function fail(message: string): never { console.error(`discover-testnet-identity-metadata: ${message}`); process.exit(1); }

const backupPath = value('--backup');
const passwordPath = value('--password-file');
const seedFilePath = value('--seed-file');
const walletAddress = value('--wallet-address');
const outPath = value('--out');
const maxRaw = value('--max-identity-index') ?? '25';
if (!backupPath || !passwordPath || !walletAddress || !outPath) {
  console.error('usage: npx tsx scripts/discover-testnet-identity-metadata.mts --backup <0600-encrypted-backup.json> --password-file <0600-file> --wallet-address <account> --out <metadata.json> [--seed-file <0600-file>] [--max-identity-index <n>]');
  process.exit(2);
}
if (args.includes('--seed') || args.includes('--seed-phrase')) fail('seed phrase must never be passed in argv');
const maxIdentityIndex = Number(maxRaw);
if (!Number.isInteger(maxIdentityIndex) || maxIdentityIndex < 0) fail('--max-identity-index must be a non-negative integer');

const out = resolve(outPath);
if (out.startsWith(REPO_ROOT + '/')) fail('--out must be outside the repository');
if (existsSync(out)) fail('--out already exists; refusing to overwrite metadata');

function protectedFile(path: string, label: string): string {
  const problem = backupFileProblem(path);
  if (problem !== null) fail(`${label}: ${problem}`);
  const st = lstatSync(path);
  if (!st.isFile()) fail(`${label} is not a regular file`);
  if ((st.mode & 0o777) !== 0o600) fail(`${label} must be mode 0600`);
  return readFileSync(path, 'utf8');
}

async function readSeed(): Promise<string> {
  if (seedFilePath !== undefined) return protectedFile(seedFilePath, 'seed file').replace(/\r?\n$/, '');
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('interactive TTY required unless --seed-file <0600> is used');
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
let backupJson: unknown;
let password: string;
try {
  seedPhrase = await readSeed();
  backupJson = JSON.parse(protectedFile(backupPath, 'backup'));
  password = readPasswordFile(passwordPath).ok ? (readPasswordFile(passwordPath) as { ok: true; password: string }).password : '';
} catch (e) { fail(redactRecoveryError(e)); }
if (!password) fail('password file could not be read');

let decrypted: unknown;
try { decrypted = decryptMobileWalletExport(backupJson as never, password); }
catch (e) { fail(redactRecoveryError(e)); }
if (!decrypted || typeof decrypted !== 'object' || !Array.isArray((decrypted as { identities?: unknown }).identities)) fail('backup has no identities array');

let provider;
try {
  const res = await fetch(TESTNET_IP_INFO_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  const parsed = parseTestnetIpInfoResponse(await res.json());
  if (!parsed.ok) fail(parsed.reason);
  provider = parsed.provider;
} catch (e) { fail(redactRecoveryError(e)); }

let cryptoParams;
try {
  const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
  const cs = await client.getConsensusStatus();
  if (String(cs.genesisBlock) !== TESTNET_GENESIS_HASH) fail('node genesis is not Concordium Testnet');
  try { cryptoParams = await client.getCryptographicParameters(); }
  finally { try { (client as unknown as { close?: () => void }).close?.(); } catch {} }
} catch (e) { fail(redactRecoveryError(e)); }

let backupDiscovery;
try {
  const r = await findIdentityIndexFromBackup({
    seedPhrase,
    ipIdentity: 0,
    identities: (decrypted as { identities: unknown[] }).identities,
    maxIdentityIndex,
    confirmWithRecovery: true,
    provider,
    cryptographicParameters: cryptoParams,
  });
  if (!r.ok) fail(r.reason);
  backupDiscovery = r.discovery;
} catch (e) { fail(redactRecoveryError(e)); }

let accountInfo;
try {
  const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
  try { accountInfo = await client.getAccountInfo(AccountAddress.fromBase58(walletAddress)); }
  finally { try { (client as unknown as { close?: () => void }).close?.(); } catch {} }
} catch (e) { fail(redactRecoveryError(e)); }
const credentialIds = Object.values(accountInfo.accountCredentials ?? {})
  .map((c: any) => c?.value?.contents?.credId)
  .filter((v: unknown): v is string => typeof v === 'string' && v.length === 96);

let chainMatch;
try {
  const r = await findIdentityIndexFromOnChainCredential({
    seedPhrase, ipIdentity: 0, targetAccountAddress: walletAddress,
    onChainCredentialIds: credentialIds, cryptographicParameters: cryptoParams, maxIdentityIndex,
  });
  if (!r.ok) fail(r.reason);
  chainMatch = r.match;
} catch (e) { fail(redactRecoveryError(e)); }
if (chainMatch.identityIndex !== backupDiscovery.identityIndex) fail('backup identityIndex and on-chain identityIndex disagree');
if (!backupDiscovery.usedIdentityNumbers.includes(chainMatch.credentialCounter)) fail('owner credential counter is outside authoritative used set');

const metadata = buildLocalMetadata({
  identityName: backupDiscovery.identityName,
  nextAccountNumber: backupDiscovery.nextAccountNumber,
  usedIdentityNumbers: backupDiscovery.usedIdentityNumbers,
  identityIndex: backupDiscovery.identityIndex,
  accountCredentialCounter: chainMatch.credentialCounter,
  accountAddress: chainMatch.accountAddress,
  network: TESTNET_CAIP2,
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
console.log('identity metadata discovery PASS — no secrets printed');
console.log(`  identity:           ${metadata.identityName}`);
console.log(`  identityIndex:      ${metadata.identityIndex}`);
console.log(`  nextAccountNumber:  ${metadata.nextAccountNumber}`);
console.log(`  usedIdentityNumbers: ${metadata.usedIdentityNumbers.join(',') || '(none)'}`);
console.log(`  owner account:      ${metadata.accountAddress}`);
console.log(`  metadata file:      ${out} (0600, non-secret)`);
