/**
 * Wallet challenges are bound to the action they were issued for: a
 * challenge signed for provisioning cannot pause, resume, or revoke a
 * wallet, and a control challenge names its exact action.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PairingStore } from '../src/pairing/pairing.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: OWNER, verifyKey: rawPub }) };
}

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => { tests.push([name, fn]); };

test('01. a challenge only authorizes the action it names', async () => {
  const key = makeTestKey();
  const wallet = {
    walletId: 'w_a', agentId: '1004', ownerWalletAddress: OWNER, network: CAIP2, genesisHash: GENESIS,
    accountAddress: null, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'unfunded',
    balanceMicroCcd: null, createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed', credentialIndex: null, threshold: null,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
  const calls: string[] = [];
  const walletManager = {
    get: (id: string) => (id === 'w_a' ? wallet : null),
    pause: () => { calls.push('pause'); wallet.status = 'paused'; return { ok: true }; },
    resume: () => { calls.push('resume'); wallet.status = 'active'; return { ok: true }; },
    revoke: () => { calls.push('revoke'); wallet.status = 'revoked'; return { ok: true }; },
  };
  const handler = createPairingHandler({
    store: new PairingStore({}),
    session: new WalletSession(),
    config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
    getAccountInfo: async () => key.accountInfo as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    walletManager,
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const challengeFor = async (action?: string) => {
    const r = await post('/api/wallet/challenge', { ownerWalletAddress: OWNER, agentId: '1004', ...(action ? { action } : {}) });
    eq(r.status, 200, 'challenge issued: ' + JSON.stringify(r.body));
    const signature = await signMessage(AccountAddress.fromBase58(OWNER), r.body.message, key.signer as never);
    return { challengeId: r.body.challengeId as string, message: r.body.message as string, signature };
  };
  try {
    // Default challenge is for provisioning: it must not pause the wallet.
    const provision = await challengeFor();
    ok(provision.message.includes('action=provision'), 'default challenge names provision');
    const cross = await post('/api/wallet/control', {
      walletId: 'w_a', ownerWalletAddress: OWNER, action: 'pause',
      challengeId: provision.challengeId, signature: provision.signature,
    });
    eq(cross.status, 403, 'provision challenge cannot pause');
    eq(cross.body.error, 'challenge_action_mismatch', 'mismatch named');
    eq(calls.length, 0, 'no control action ran');

    // A revoke challenge must not pause either.
    const revoke = await challengeFor('revoke');
    ok(revoke.message.includes('action=revoke'), 'revoke challenge names revoke');
    const cross2 = await post('/api/wallet/control', {
      walletId: 'w_a', ownerWalletAddress: OWNER, action: 'pause',
      challengeId: revoke.challengeId, signature: revoke.signature,
    });
    eq(cross2.status, 403, 'revoke challenge cannot pause');
    eq(calls.length, 0, 'still no control action ran');

    // The matching challenge works exactly once.
    const pause = await challengeFor('pause');
    ok(pause.message.includes('action=pause'), 'pause challenge names pause');
    const done = await post('/api/wallet/control', {
      walletId: 'w_a', ownerWalletAddress: OWNER, action: 'pause',
      challengeId: pause.challengeId, signature: pause.signature,
    });
    eq(done.status, 200, 'matching challenge pauses: ' + JSON.stringify(done.body));
    eq(calls.join(','), 'pause', 'pause ran once');
    const replay = await post('/api/wallet/control', {
      walletId: 'w_a', ownerWalletAddress: OWNER, action: 'pause',
      challengeId: pause.challengeId, signature: pause.signature,
    });
    eq(replay.status, 403, 'consumed challenge cannot run again');
    eq(calls.join(','), 'pause', 'pause still ran only once');

    // Unknown challenge actions are refused at issuance.
    const bogus = await post('/api/wallet/challenge', { ownerWalletAddress: OWNER, agentId: '1004', action: 'transfer' });
    eq(bogus.status, 400, 'unknown challenge action refused');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failed++; console.error('FAIL ' + name + ': ' + (e instanceof Error ? e.message : String(e))); }
}
console.log(`wallet-challenge-action: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
