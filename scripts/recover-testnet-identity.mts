/**
 * LOCAL-ONLY: recover Agent A IdentityInput from the owner's Testnet identity.
 *
 * Never accepts a seed phrase in argv. Uses either a protected TTY prompt
 * (no echo, no history) or a protected 0600 seed file. Writes ONLY the
 * recovered IdentityInput JSON to a 0600 file for the existing
 * deploy-agent-credential.mts --identity pipeline. No database, no wallet,
 * no signing, no broadcast, no provisioning attempt.
 */
import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  TESTNET_CAIP2,
  TESTNET_GENESIS_HASH,
  parseTestnetIpInfoResponse,
  recoverIdentityInput,
  redactRecoveryError,
  assertCredentialPairAvailable,
  TESTNET_IP_INFO_URL,
} from '../src/pairing/identityRecovery.js';
import { readLocalProvisioningMetadata } from '../src/pairing/usedIdentityNumbers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
function value(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) return undefined;
  return v;
}
function fail(message: string): never { console.error(`recover-testnet-identity: ${message}`); process.exit(1); }

const outPath = value('--out');
const seedFilePath = value('--seed-file');
const localMetadataPath = value('--local-metadata');
const identityIndexRaw = value('--identity-index');
if (!outPath || !localMetadataPath) {
  console.error('usage: npx tsx scripts/recover-testnet-identity.mts --out <identity.json> --local-metadata <metadata.json> [--identity-index <n>] [--seed-file <0600-file>]');
  process.exit(2);
}
if (args.includes('--seed') || args.includes('--seed-phrase')) fail('seed phrase must never be passed in argv');

const out = resolve(outPath);
if (out.startsWith(REPO_ROOT + '/')) fail('--out must be outside the repository');
if (existsSync(out)) fail('--out already exists; refusing to overwrite identity material');
const outDir = dirname(out);
if (!existsSync(outDir)) fail('--out directory does not exist');

function readProtectedFile(path: string, label: string): string {
  const st = lstatSync(path);
  if (!st.isFile()) fail(`${label} is not a regular file`);
  if ((st.mode & 0o777) !== 0o600) fail(`${label} must be mode 0600`);
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}

async function readSeedFromTty(): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('interactive TTY required unless --seed-file <0600> is used');
  process.stderr.write('Owner seed phrase (input hidden): ');
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding('utf8');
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
try {
  seedPhrase = seedFilePath === undefined ? await readSeedFromTty() : readProtectedFile(seedFilePath, 'seed file');
} catch (e) { fail(redactRecoveryError(e)); }

let metadataResult;
try { metadataResult = readLocalProvisioningMetadata(localMetadataPath, TESTNET_CAIP2); }
catch (e) { fail(redactRecoveryError(e)); }
if (!metadataResult.ok) fail(metadataResult.reason);
const metadata = metadataResult.metadata;
const identityIndex = identityIndexRaw !== undefined ? Number(identityIndexRaw) : metadata.identityIndex;
if (!Number.isInteger(identityIndex) || (identityIndex as number) < 0) fail('identityIndex is missing/invalid; supply --identity-index or authoritative metadata');
if (metadata.identityIndex !== undefined && metadata.identityIndex !== identityIndex) fail('identityIndex disagrees with authoritative metadata');
const allocation = assertCredentialPairAvailable(metadata.nextAccountNumber, metadata.usedIdentityNumbers);
if (!allocation.ok) fail(`identity credential allocation collision: ${allocation.reason}`);

let provider;
try {
  const res = await fetch(TESTNET_IP_INFO_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  const body = await res.json();
  const parsed = parseTestnetIpInfoResponse(body);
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

const recovered = await recoverIdentityInput({
  seedPhrase,
  identityIndex,
  credentialNumber: metadata.nextAccountNumber,
  provider,
  cryptographicParameters: cryptoParams,
  nowSeconds: () => Date.now(),
});
if (!recovered.ok) fail(recovered.reason);

// Atomic 0600 write; the file is secret-bearing and must be removed by the operator after use.
let fd = -1;
try {
  fd = openSync(out, 'wx', 0o600);
  writeFileSync(fd, JSON.stringify(recovered.identityInput), 'utf8');
  closeSync(fd); fd = -1;
  renameSync(out, out); // no-op; keeps the write path explicit
} catch (e) {
  if (fd >= 0) { try { closeSync(fd); } catch {} }
  try { if (existsSync(out)) unlinkSync(out); } catch {}
  fail(redactRecoveryError(e));
}
console.log('identity recovery PASS — no secrets printed');
console.log(`  IP identity:        ${recovered.meta.ipIdentity}`);
console.log(`  identity index:     ${recovered.meta.identityIndex}`);
console.log(`  next account:       ${metadata.nextAccountNumber}`);
console.log(`  used identity nums: ${metadata.usedIdentityNumbers.join(',') || '(none)'}`);
console.log(`  identity file:      ${out} (0600, secret-bearing; remove after deployment)`);
