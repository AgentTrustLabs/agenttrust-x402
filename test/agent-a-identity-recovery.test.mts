/** Secure local Testnet IdentityInput recovery (no real secrets, no network). */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import {
  TESTNET_IP_INFO_URL,
  recoverIdentityInput,
  parseTestnetIpInfoResponse,
  validateRecoveryResponse,
  validateRecoveryRequestState,
  redactRecoveryError,
  assertCredentialPairAvailable,
} from '../src/pairing/identityRecovery.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'src/pairing/identityRecovery.ts'), 'utf8');
const cliSource = readFileSync(join(root, 'scripts/recover-testnet-identity.mts'), 'utf8');
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const VALID_IP_INFO = [{
  ipInfo: {
    ipIdentity: 0,
    ipDescription: { name: 'Concordium testnet IP', description: 'x', url: '' },
    ipVerifyKey: 'aa'.repeat(32),
    ipCdiVerifyKey: 'bb'.repeat(32),
  },
  arsInfos: { '1': { arIdentity: 1, arDescription: { name: 'AR', description: 'x', url: '' }, arPublicKey: 'cc'.repeat(32) } },
  metadata: { recoveryStart: 'https://id-service.testnet.concordium.com/api/v1/recover', issuanceStart: 'https://example.test/issue' },
}];

test('01. Testnet IP metadata is parsed from official wallet-proxy shape', () => {
  eq(TESTNET_IP_INFO_URL, 'https://wallet-proxy.testnet.concordium.com/v2/ip_info');
  const r = parseTestnetIpInfoResponse(VALID_IP_INFO);
  eq(r.ok, true, 'parses');
  if (!r.ok) return;
  eq(r.provider.ipInfo.ipIdentity, 0, 'IP index 0');
  eq(r.provider.recoveryStartUrl, 'https://id-service.testnet.concordium.com/api/v1/recover', 'recovery start');
});

test('02. invalid IP metadata fails closed', () => {
  eq(parseTestnetIpInfoResponse([]).ok, false, 'empty');
  eq(parseTestnetIpInfoResponse([{ ...VALID_IP_INFO[0], metadata: { recoveryStart: 'http://insecure.test/recover' } }]).ok, false, 'insecure URL');
  eq(parseTestnetIpInfoResponse([{ ...VALID_IP_INFO[0], ipInfo: { ...VALID_IP_INFO[0].ipInfo, ipIdentity: 1 } }]).ok, false, 'wrong IP');
});

test('03. recovery request state has the official fields only', () => {
  const request = { idRecoveryRequest: { v: 0, value: { idCredPub: 'ab'.repeat(32), timestamp: 1700000000, proof: 'cd'.repeat(16) } } };
  const state = JSON.stringify(request);
  eq(validateRecoveryRequestState(state).ok, true, 'valid state');
  const bad = validateRecoveryRequestState(JSON.stringify({ v: 0, value: { unexpected: true } }));
  eq(bad.ok, false, 'unexpected fields rejected');
});

test('04. recovery response validation', () => {
  const good = validateRecoveryResponse({ status: 200, body: { v: 0, value: { preIdentityObject: {}, attributeList: {}, signature: 'ab'.repeat(32) } } });
  eq(good.ok, true, 'valid response');
  eq(validateRecoveryResponse({ status: 404, body: {} }).ok, false, '404 rejected');
  eq(validateRecoveryResponse({ status: 200, body: { v: 0, value: { preIdentityObject: {} } } }).ok, false, 'missing fields rejected');
  eq(validateRecoveryResponse({ status: 200, body: { v: 0, value: 'x' } }).ok, false, 'non-object rejected');
});

test('05. secret material is redacted from errors', () => {
  const seed = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  const msg = redactRecoveryError(new Error(`failed with ${seed} and secret ff`.replace('ff', 'aa'.repeat(32))), seed);
  notOk(msg.includes(seed), 'seed absent');
  notOk(msg.includes('aa'.repeat(32)), 'idCredSec absent');
  ok(msg.includes('redacted'), 'redaction marker');
});

test('06. credential pair allocation rejects collisions', () => {
  eq(assertCredentialPairAvailable(0, [0, 1]).ok, false, 'agent collision');
  eq(assertCredentialPairAvailable(0, [1]).ok, false, 'recovery collision');
  eq(assertCredentialPairAvailable(2, [0, 1]).ok, true, 'free pair');
  eq(assertCredentialPairAvailable(25, []).ok, false, '25 has no recovery pair');
});


const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const cryptoParams = JSON.parse(readFileSync(join(root, 'test/fixtures/testnet-crypto-params.json'), 'utf8'));
const fakeIpInfo = JSON.parse(readFileSync(join(root, 'test/fixtures/testnet-ip-info-0.json'), 'utf8'));

test('08. SDK v12 derivation produces all IdentityInput secrets from the seed', async () => {
  let capturedState = '';
  const fetchImpl = async (url: string, init?: any) => {
    capturedState = new URL(String(url)).searchParams.get('state') ?? '';
    return {
      status: 200,
      json: async () => ({ v: 0, value: { preIdentityObject: {}, attributeList: {}, signature: 'ab'.repeat(32) } }),
    } as any;
  };
  const r = await recoverIdentityInput({
    seedPhrase: SEED,
    identityIndex: 0,
    provider: {
      ipInfo: fakeIpInfo.ipInfo,
      arsInfos: fakeIpInfo.arsInfos,
      recoveryStartUrl: fakeIpInfo.metadata.recoveryStart,
    },
    cryptographicParameters: cryptoParams,
    fetchImpl: fetchImpl as any,
    nowSeconds: () => 1_700_000_000_000,
  });
  eq(r.ok, true, 'recover succeeds');
  if (!r.ok) return;
  eq(/^[0-9a-f]{64,}$/.test(r.identityInput.prfKey), true, 'prfKey is hex');
  eq(/^[0-9a-f]{64,}$/.test(r.identityInput.idCredSecret), true, 'idCredSecret is hex');
  eq(/^[0-9a-f]{32,}$/.test(r.identityInput.randomness), true, 'randomness is hex');
  ok(typeof r.identityInput.identityObject === 'object', 'identityObject present');
  eq(validateRecoveryRequestState(capturedState).ok, true, 'official request state sent');
  const state = JSON.parse(capturedState);
  const val = state.idRecoveryRequest?.value ?? state.value;
  ok(typeof val?.idCredPub === 'string' && typeof val?.proof === 'string', 'SDK request fields');
});

test('09. invalid seed and non-200 IDP response fail closed', async () => {
  const provider = { ipInfo: fakeIpInfo.ipInfo, arsInfos: fakeIpInfo.arsInfos, recoveryStartUrl: fakeIpInfo.metadata.recoveryStart };
  const badSeed = await recoverIdentityInput({ seedPhrase: 'not a valid mnemonic', identityIndex: 0, provider, cryptographicParameters: cryptoParams });
  eq(badSeed.ok, false, 'invalid seed rejected');
  const badResponse = await recoverIdentityInput({
    seedPhrase: SEED, identityIndex: 0, provider, cryptographicParameters: cryptoParams,
    fetchImpl: (async () => ({ status: 404, json: async () => ({}) })) as any,
  });
  eq(badResponse.ok, false, '404 rejected');
});

test('07. implementation uses official SDK APIs and protected input only', () => {
  for (const marker of [
    'ConcordiumHdWallet.fromSeedPhrase',
    'createIdentityRecoveryRequest',
    'getPrfKey',
    'getIdCredSec',
    'getSignatureBlindingRandomness',
  ]) ok(source.includes(marker), `uses ${marker}`);
  for (const marker of ['setRawMode', '--seed-file', '--local-metadata']) ok(cliSource.includes(marker), `CLI uses ${marker}`);
  for (const marker of ['--seed ', 'AGENT_SEED_PHRASE', 'console.log(seed']) notOk(cliSource.includes(marker), `no ${marker}`);
});

test('10. recovery module performs no DB or provisioning writes', () => {
  const imports = source.split('import ')[1] ?? '';
  notOk(/sqlite|provisioning|dbPath|writeFile|appendFile/.test(imports), 'module has no DB/file-write imports');
  ok(!source.includes('node:fs'), 'module does not import node:fs');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}`); console.error(err); }
}
console.log(`\nagent-a-identity-recovery: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
