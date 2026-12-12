/**
 * Agent discovery endpoint tests (`GET /api/agent`, `src/pairing/server.ts`).
 *
 * Exercises the read-only discovery route over a real loopback socket:
 * the configured default agent is resolved against a fixture registry
 * (`resolveAgentOwner`), the wallet record is read through a fixture
 * wallet manager shaped like `AgenticWalletManager.findByAgent`, the
 * pairing state comes from a real `PairingStore` with a real signature,
 * and the payment requirement comes from a fixture x402 provider
 * challenge. No network beyond loopback, no chain, no broadcast. Keys
 * are generated in-test.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-discovery.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW_MS = 1_000_000_000_000;
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const GRANTOR = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SENDER = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const FEE_PAYER = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';

function makeTestKey(address: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() {
      return 1n;
    },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address, verifyKey: rawPub }) };
}

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

type ResolveOwner =
  | (() => Promise<{ ok: true; ownerAccount: string; agentWallet: string | null; status: string | null }>)
  | (() => Promise<{ ok: false; reason: string }>)
  | (() => Promise<never>);

function registryOk(ownerAccount: string = OWNER): ResolveOwner {
  return async () => ({ ok: true as const, ownerAccount, agentWallet: ownerAccount, status: 'Active' });
}

function registryFailed(reason: string): ResolveOwner {
  return async () => ({ ok: false as const, reason });
}

function registryThrows(): ResolveOwner {
  return async () => {
    throw new Error('registry down');
  };
}

function walletRecord(ownerWalletAddress: string) {
  return {
    walletId: 'w_test',
    agentId: '1004',
    ownerWalletAddress,
    network: CAIP2,
    genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    accountAddress: SENDER,
    signingPublicKeyHex: '00'.repeat(32),
    status: 'active',
    fundingStatus: 'funded',
    balanceMicroCcd: 1_000_000n,
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
  };
}

function challengeBody(payTo: string) {
  return {
    x402Version: 2,
    error: 'X-PAYMENT header is required',
    resource: { url: 'https://example.com/protected' },
    accepts: [
      {
        scheme: 'exact',
        network: CAIP2,
        asset: 'CCD',
        amount: '1',
        payTo,
        maxTimeoutSeconds: 60,
        extra: { feePayer: FEE_PAYER },
      },
    ],
  };
}

async function buildServer(opts: {
  resolveAgentOwner?: ResolveOwner | null;
  walletResult?: { ok: true; wallet: ReturnType<typeof walletRecord> } | { ok: false; reason: string };
  x402?: boolean;
  payTo?: string;
  pair?: boolean;
  omitOwnerPrimaryAccount?: boolean;
  ownerPrimaryAccount?: string;
}): Promise<ServerHandle> {
  const pairing = new PairingStore({ now: () => NOW_MS });
  if (opts.pair) {
    const key = makeTestKey(OWNER);
    const c = pairing.issueChallenge('1004', CAIP2);
    const sig = await signMessage(AccountAddress.fromBase58(OWNER), c.message, key.signer as never);
    await pairing.verifyAndPair({
      agentId: '1004',
      walletAddress: OWNER,
      challengeId: c.id,
      signature: sig,
      accountInfo: key.accountInfo as never,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
  }
  const deps: Parameters<typeof createPairingHandler>[0] = {
    store: pairing,
    session: new WalletSession(),
    config: {
      network: CAIP2,
      defaultAgentId: '1004',
      ...(opts.omitOwnerPrimaryAccount ? {} : { ownerPrimaryAccount: opts.ownerPrimaryAccount ?? GRANTOR }),
    },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    ...(opts.resolveAgentOwner !== null && opts.resolveAgentOwner !== undefined
      ? { resolveAgentOwner: opts.resolveAgentOwner as never }
      : {}),
    ...(opts.walletResult !== undefined
      ? { walletManager: { findByAgent: () => opts.walletResult } as never }
      : {}),
    ...(opts.x402 === false
      ? {}
      : { x402: { provider: { challenge: () => challengeBody(opts.payTo ?? OWNER) }, client: {} } as never }),
  };
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('01. grantor-keyed wallet and grantor config are both flagged; paid stays disabled', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: true, wallet: walletRecord(GRANTOR) },
    pair: true,
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.ok, true, 'ok');
    eq(r.json.agentId, '1004', 'agent id');
    eq(r.json.network, CAIP2, 'network');
    eq(r.json.registry.ownerAccount, OWNER, 'registry owner');
    eq(r.json.registry.agentWallet, OWNER, 'registry agent wallet');
    eq(r.json.registry.status, 'Active', 'registry status');
    eq(r.json.wallet.walletId, 'w_test', 'wallet id');
    eq(r.json.wallet.accountAddress, SENDER, 'sender account');
    eq(r.json.wallet.status, 'active', 'wallet status');
    eq(r.json.wallet.fundingStatus, 'funded', 'wallet funding');
    eq(r.json.wallet.ownerWalletAddress, GRANTOR, 'wallet grantor');
    eq(r.json.walletReason, null, 'no wallet reason');
    eq(r.json.walletForRegistryOwner, false, 'wallet is not keyed to the registry owner');
    eq(r.json.pairing.state, 'paired', 'pairing state');
    eq(r.json.pairing.walletAddress, OWNER, 'pairing wallet is the owner account');
    eq(r.json.payment.payTo, OWNER, 'payTo');
    eq(r.json.payment.amountMicroCcd, '1', 'amount');
    eq(r.json.payment.feePayer, FEE_PAYER, 'fee payer');
    eq(r.json.roles.owner, OWNER, 'role owner');
    eq(r.json.roles.operatorGrantor, GRANTOR, 'role operator/grantor');
    eq(r.json.roles.sender, SENDER, 'role sender');
    eq(r.json.roles.sponsorFeePayer, FEE_PAYER, 'role sponsor');
    eq(r.json.roles.payTo, OWNER, 'role payTo');
    eq(r.json.paidReady, false, 'paid not ready while the wallet is grantor-keyed');
    eq(r.json.mismatches.length, 2, 'two mismatches: grantor-keyed wallet and grantor config');
    ok(r.json.mismatches.some((m: string) => m.includes('keyed to grantor')), 'wallet mismatch names the keying');
    ok(r.json.mismatches.some((m: string) => m.includes('AGENTTRUST_OWNER_PRIMARY_ACCOUNT')), 'config mismatch names the env var to fix');
    ok(r.json.mismatches.every((m: string) => m.includes(GRANTOR) && m.includes(OWNER)), 'both mismatches name the grantor and the registry owner');
    ok(typeof r.json.sources.registry === 'string' && r.json.sources.registry.length > 0, 'registry source named');
    ok(typeof r.json.sources.wallet === 'string' && r.json.sources.wallet.length > 0, 'wallet source named');
    ok(typeof r.json.sources.pairing === 'string' && r.json.sources.pairing.length > 0, 'pairing source named');
    ok(typeof r.json.sources.payment === 'string' && r.json.sources.payment.length > 0, 'payment source named');
  } finally {
    await h.close();
  }
});

test('02. registry lookup failure fails closed with 502 and serves no owner', async () => {
  const h = await buildServer({ resolveAgentOwner: registryFailed('registry record names no owner') });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 502, 'status');
    eq(r.json.error, 'registry_unavailable', 'error');
    notOk(JSON.stringify(r.json).includes(OWNER), 'no owner served on failure');
  } finally {
    await h.close();
  }
  const h2 = await buildServer({ resolveAgentOwner: registryThrows() });
  try {
    const r = await api(h2.port, '/api/agent?agentId=1004');
    eq(r.status, 502, 'throw status');
    eq(r.json.error, 'registry_unavailable', 'throw error');
  } finally {
    await h2.close();
  }
});

test('03. no resolver wired fails closed with 503', async () => {
  const h = await buildServer({ resolveAgentOwner: null });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 503, 'status');
    eq(r.json.error, 'discovery_unavailable', 'error');
  } finally {
    await h.close();
  }
});

test('04. missing wallet is reported, never substituted', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: false, reason: 'wallet_not_found' },
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.wallet, null, 'wallet null');
    eq(r.json.walletReason, 'wallet_not_found', 'reason');
    eq(r.json.paidReady, false, 'paid not ready');
    eq(r.json.roles.sender, null, 'no sender invented');
    ok(r.json.mismatches.some((m: string) => m.includes('wallet_not_found')), 'mismatch names the reason');
  } finally {
    await h.close();
  }
});

test('05. ambiguous wallet is reported, never silently picked', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: false, reason: 'ambiguous_wallet' },
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.wallet, null, 'wallet null');
    eq(r.json.walletReason, 'ambiguous_wallet', 'reason');
    eq(r.json.paidReady, false, 'paid not ready');
  } finally {
    await h.close();
  }
});

test('06. consistent state reports paidReady with no mismatches', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: true, wallet: walletRecord(OWNER) },
    pair: true,
    ownerPrimaryAccount: OWNER,
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.walletForRegistryOwner, true, 'wallet keyed to the registry owner');
    eq(r.json.paidReady, true, 'paid ready');
    eq(r.json.mismatches.length, 0, 'no mismatches');
  } finally {
    await h.close();
  }
});

test('07. x402 unwired reports payment null', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: true, wallet: walletRecord(OWNER) },
    x402: false,
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.payment, null, 'payment null');
    eq(r.json.paymentReason, 'x402_unavailable', 'reason');
    eq(r.json.roles.payTo, null, 'no payTo invented');
    eq(r.json.paidReady, false, 'paid not ready');
  } finally {
    await h.close();
  }
});

test('08. a payTo that is not the agreed recipient is flagged', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: true, wallet: walletRecord(OWNER) },
    payTo: GRANTOR,
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.payment.payTo, GRANTOR, 'payTo as configured');
    eq(r.json.paidReady, false, 'paid not ready');
    ok(r.json.mismatches.some((m: string) => m.includes(GRANTOR)), 'mismatch names the payTo');
  } finally {
    await h.close();
  }
});

test('09. an unconfigured grantor is reported as null with a mismatch, never a fallback owner', async () => {
  const h = await buildServer({
    resolveAgentOwner: registryOk(),
    walletResult: { ok: true, wallet: walletRecord(OWNER) },
    omitOwnerPrimaryAccount: true,
  });
  try {
    const r = await api(h.port, '/api/agent?agentId=1004');
    eq(r.status, 200, 'status');
    eq(r.json.roles.operatorGrantor, null, 'no grantor invented');
    ok(
      r.json.mismatches.some((m: string) => m.includes('not configured')),
      'mismatch names the missing configuration',
    );
    ok(!JSON.stringify(r.json).includes(GRANTOR), 'no fallback owner served');
  } finally {
    await h.close();
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} — ${(e as Error).message}`);
  }
}
console.log(`\nagent-discovery: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
