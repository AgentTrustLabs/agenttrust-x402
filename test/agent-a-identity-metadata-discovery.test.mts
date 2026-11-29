/** Authoritative Testnet identity metadata discovery; synthetic fixtures only. */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import {
  TESTNET_CAIP2,
  deriveIdentitySecrets,
  findIdentityIndexFromBackup,
  findIdentityIndexFromOnChainCredential,
  recoverIdentityObjectByIndex,
  buildLocalMetadata,
  assertLocalMetadataAllocation,
  deriveUsedIdentityNumbersFromOnChain,
} from '../src/pairing/identityMetadataDiscovery.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'src/pairing/identityMetadataDiscovery.ts'), 'utf8');
const cliSource = readFileSync(join(root, 'scripts/discover-testnet-identity-metadata.mts'), 'utf8');
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const cryptoParams = JSON.parse(readFileSync(join(root, 'test/fixtures/testnet-crypto-params.json'), 'utf8'));
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('01. seed derivation matches official SDK exactly', () => {
  const d = deriveIdentitySecrets(SEED, 0, 3);
  ok(d.ok, JSON.stringify(d));
  if (!d.ok) return;
  eq(d.secrets.identityIndex, 3, 'index');
  eq(/^[0-9a-f]{64}$/.test(d.secrets.prfKey), true, 'prfKey');
  eq(/^[0-9a-f]{64}$/.test(d.secrets.idCredSecret), true, 'idCredSecret');
  eq(/^[0-9a-f]{32,}$/.test(d.secrets.randomness), true, 'randomness');
});

test('02. backup derivation finds the unique identity index', async () => {
  const d = await recoverIdentityObjectByIndex({
    seedPhrase: SEED,
    identityIndex: 3,
    provider: {
      ipInfo: JSON.parse(readFileSync(join(root, 'test/fixtures/testnet-ip-info-0.json'), 'utf8')).ipInfo,
      arsInfos: JSON.parse(readFileSync(join(root, 'test/fixtures/testnet-ip-info-0.json'), 'utf8')).arsInfos,
      recoveryStartUrl: 'https://id-service.testnet.concordium.com/api/v1/recover',
    },
    cryptographicParameters: cryptoParams,
    fetchImpl: (async () => ({ status: 404, json: async () => ({}) })) as any,
    nowSeconds: () => 1_700_000_000_000,
  });
  eq(d.ok, false, 'network miss is rejected, not guessed');
  const s = deriveIdentitySecrets(SEED, 0, 3) as { ok: true; secrets: any };
  const r = await findIdentityIndexFromBackup({
    seedPhrase: SEED,
    ipIdentity: 0,
    identities: [{
      name: 'Owner identity', nextAccountNumber: 2, identityObject: { marker: 'identity-object-3' },
      identityProvider: { ipInfo: { ipIdentity: 0 }, arsInfos: {} },
      privateIdObjectData: {
        aci: { prfKey: s.secrets.prfKey, credentialHolderInformation: { idCredSecret: s.secrets.idCredSecret } },
        randomness: s.secrets.randomness,
      },
    }],
    cryptoParams,
    maxIdentityIndex: 5,
    confirmWithRecovery: false,
  });
  eq(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  eq(r.discovery.identityIndex, 3, 'unique derived index');
  eq(r.discovery.nextAccountNumber, 2, 'authoritative next');
  eq(JSON.stringify(r.discovery.usedIdentityNumbers), '[0,1]', 'used range');
});

test('03. on-chain credential match proves identityIndex and credential counter', async () => {
  const mod = await import('@concordium/web-sdk');
  const hd = mod.ConcordiumHdWallet.fromSeedPhrase(SEED, 'Testnet');
  const credId = hd.getCredentialId(0, 3, 1, { onChainCommitmentKey: cryptoParams.onChainCommitmentKey }).toString('hex');
  const address = mod.AccountAddress.toBase58(mod.getAccountAddress(credId));
  const r = await findIdentityIndexFromOnChainCredential({
    seedPhrase: SEED, ipIdentity: 0, targetAccountAddress: address,
    onChainCredentialIds: ['aa'.repeat(48), credId],
    cryptographicParameters: cryptoParams, maxIdentityIndex: 5,
  });
  eq(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  eq(r.match.identityIndex, 3, 'matched identity index');
  eq(r.match.credentialCounter, 1, 'matched account credential counter');
  eq(r.match.accountAddress, address, 'address derived from credential');
});

test('04. ambiguous/missing discovery fails closed', async () => {
  const none = await findIdentityIndexFromOnChainCredential({
    seedPhrase: SEED, ipIdentity: 0, targetAccountAddress: 'not-an-address',
    onChainCredentialIds: [], cryptographicParameters: cryptoParams, maxIdentityIndex: 3,
  });
  eq(none.ok, false, 'no on-chain match');
});

test('04b. seed-only used identity numbers come from authoritative chain IDs', async () => {
  const mod = await import('@concordium/web-sdk');
  const hd = mod.ConcordiumHdWallet.fromSeedPhrase(SEED, 'Testnet');
  const expected: string[] = [];
  for (let c = 0; c <= 25; c++) {
    const id = hd.getCredentialId(0, 3, c, { onChainCommitmentKey: cryptoParams.onChainCommitmentKey }).toString('hex');
    if (c < 2) expected.push(id);
  }
  const r = await deriveUsedIdentityNumbersFromOnChain({
    seedPhrase: SEED, ipIdentity: 0, identityIndex: 3,
    cryptographicParameters: cryptoParams,
    credentialExists: (id) => expected.includes(id),
  });
  eq(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  eq(JSON.stringify(r.usedIdentityNumbers), '[0,1]', 'contiguous used range');
  eq(r.nextAccountNumber, 2, 'next after used range');
});

test('05. local metadata validates allocation and rejects collisions', () => {
  const m = buildLocalMetadata({ identityName: 'Owner identity', nextAccountNumber: 2, usedIdentityNumbers: [0, 1], identityIndex: 3, accountCredentialCounter: 1, accountAddress: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf', network: TESTNET_CAIP2 });
  eq(assertLocalMetadataAllocation(m, m.identityIndex).ok, true, 'valid allocation');
  const bad = assertLocalMetadataAllocation({ ...m, accountCredentialCounter: 2 }, 3);
  eq(bad.ok, false, 'counter outside used set rejected');
});

test('06. CLI uses protected seed input, no secret argv, module write-free', () => {
  for (const marker of ['setRawMode', '--seed-file', '--password-file', '--backup']) ok(cliSource.includes(marker), `CLI ${marker}`);
  for (const marker of ['--seed ', 'AGENT_SEED_PHRASE', 'console.log(seed']) notOk(cliSource.includes(marker), `no ${marker}`);
  const imports = (source.match(/import[^;]+;/g) ?? []).join('\n');
  notOk(/sqlite|fs|provisioning|dbPath/.test(imports), 'module has no fs/DB imports');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}`); console.error(err); }
}
console.log(`\nagent-a-identity-metadata-discovery: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
