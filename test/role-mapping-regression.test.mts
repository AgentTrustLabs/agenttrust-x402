/**
 * Per-token role mapping regression tests.
 *
 * Ownership is per token — there is no single global owner account:
 *   agent #1004: owner 4dWn…, sender 32Vs…, payTo 4dWn…,
 *     sponsor 3xRV…, operator grantor 3o2g… (owner of #1500 only);
 *   agent #1500: owner 3o2g…;
 *   3dX7… is a retired historical payTo and is never an owner or a payTo.
 *
 * Pins, against the live shape verified on staging:
 *   1. The static per-token owner table: #1004 → 4dWn…, #1500 → 3o2g…,
 *      unknown tokens → null (never another token's owner, never the
 *      grantor). 3o2g… is the operator grantor, not the owner of #1004.
 *   2. The payTo guard: the owner of #1004 IS the agreed provider
 *      recipient, so it passes; the grantor, the sponsor, and the
 *      retired recipient are refused as payTo.
 *   3. GET /api/agent reports the same roles the registry, the wallet
 *      record, and the payment requirement state: owner 4dWn…,
 *      operator grantor 4dWn…, sender 32Vs…, sponsor 3xRV…,
 *      payTo 4dWn…, paidReady, no mismatches. A grantor-keyed wallet
 *      and a grantor config are each flagged as mismatches.
 *   4. Old signing events naming 3o2g… render as history under the
 *      current 4dWn… record: labelled with their date and marked
 *      'historical owner at event time', never as a live authorization.
 *      Events naming the current owner carry no such marker.
 *
 * Offline: stub registry / wallet / x402; the page function is extracted
 * verbatim from web/prototype-v5-6.html and run in a capability-free VM.
 * No chain, no broadcast, no signing.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/role-mapping-regression.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, ok, notOk, throws } from './helpers.mjs';
import { CapabilityFreeSession } from './vm-sandbox.mts';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';
import {
  AGENT_OWNER_ACCOUNTS,
  OPERATOR_GRANTOR,
  PROVIDER_PAY_TO,
  RETIRED_HISTORICAL_PAY_TO,
  SPONSOR_FEE_PAYER,
  agreedPayToProblem,
  assertAgreedPayTo,
  isOperatorGrantor,
  ownerAccountForAgent,
  providerPayToProblem,
} from '../src/core/walletRoles.js';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SENDER_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const GRANTOR = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const RETIRED = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

// ── 1. per-token owner table ─────────────────────────────────────────────

test('01. owner of #1004 is 4dWn…, owner of #1500 is 3o2g…', () => {
  eq(ownerAccountForAgent('1004'), OWNER_1004, '#1004 owner');
  eq(ownerAccountForAgent('1500'), GRANTOR, '#1500 owner');
  eq(AGENT_OWNER_ACCOUNTS['1004'], OWNER_1004, 'table names the #1004 owner');
  eq(AGENT_OWNER_ACCOUNTS['1500'], GRANTOR, 'table names the #1500 owner');
  eq(ownerAccountForAgent(' 1004 '), OWNER_1004, 'surrounding whitespace is trimmed');
});

test('02. unknown tokens resolve to null, never to another owner or the grantor', () => {
  eq(ownerAccountForAgent('9999'), null, 'unknown token');
  eq(ownerAccountForAgent(''), null, 'empty token');
  eq(ownerAccountForAgent('1005'), null, 'unlisted token');
  for (const v of Object.values(AGENT_OWNER_ACCOUNTS)) {
    notOk(v === RETIRED, 'no token owner is the retired payTo');
    notOk(v === SPONSOR, 'no token owner is the sponsor');
  }
});

test('03. 3o2g… is the operator grantor, not the owner of #1004', () => {
  ok(isOperatorGrantor(GRANTOR), 'grantor matches itself');
  eq(OPERATOR_GRANTOR, GRANTOR, 'grantor constant');
  notOk(isOperatorGrantor(OWNER_1004), 'the #1004 owner is not the grantor');
  notOk(isOperatorGrantor(SENDER_1004), 'the #1004 sender is not the grantor');
  notOk(isOperatorGrantor(RETIRED), 'the retired payTo is not the grantor');
  notOk(ownerAccountForAgent('1004') === GRANTOR, '#1004 owner is not the grantor');
});

// ── 2. payTo guard ───────────────────────────────────────────────────────

test('04. the owner of #1004 IS the agreed provider recipient and passes the guard', () => {
  eq(PROVIDER_PAY_TO, OWNER_1004, 'agreed payTo is the #1004 owner');
  eq(agreedPayToProblem(PROVIDER_PAY_TO), null, 'agreed recipient passes');
  eq(providerPayToProblem(OWNER_1004), null, 'role-only check does not reject the owner');
  assertAgreedPayTo(OWNER_1004);
});

test('05. grantor, sponsor, and retired recipient are refused as payTo', () => {
  eq(agreedPayToProblem(GRANTOR), 'provider payTo is the operator grantor', 'grantor fails');
  eq(agreedPayToProblem(SPONSOR), 'provider payTo is the sponsor / fee payer', 'sponsor fails');
  eq(agreedPayToProblem(RETIRED), 'provider payTo is the retired historical payTo', 'retired fails');
  eq(providerPayToProblem(GRANTOR), agreedPayToProblem(GRANTOR), 'grantor reason is the role reason');
  eq(providerPayToProblem(RETIRED), agreedPayToProblem(RETIRED), 'retired reason is the role reason');
  throws(() => assertAgreedPayTo(GRANTOR), 'operator grantor', 'throwing form names the grantor role');
  throws(() => assertAgreedPayTo(RETIRED), 'retired historical payTo', 'throwing form names the retired role');
});

// ── 3. GET /api/agent reports the same roles as the live sources ────────

function walletRecord(ownerWalletAddress: string) {
  return {
    walletId: 'w_test',
    agentId: '1004',
    ownerWalletAddress,
    network: CAIP2,
    genesisHash: GENESIS,
    accountAddress: SENDER_1004,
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
        extra: { feePayer: SPONSOR },
      },
    ],
  };
}

async function startAgentServer(opts: {
  walletOwner: string;
  grantor: string | null;
  payTo?: string;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const deps: Parameters<typeof createPairingHandler>[0] = {
    store: new PairingStore({ now: () => 1_000_000_000_000 }),
    session: new WalletSession(),
    config: {
      network: CAIP2,
      defaultAgentId: '1004',
      ...(opts.grantor === null ? {} : { ownerPrimaryAccount: opts.grantor }),
    },
    getAccountInfo: async () => null,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    resolveAgentOwner: async () => ({ ok: true as const, ownerAccount: OWNER_1004, agentWallet: OWNER_1004, status: 'Active' }),
    walletManager: { findByAgent: () => ({ ok: true, wallet: walletRecord(opts.walletOwner) }) } as never,
    x402: { provider: { challenge: () => challengeBody(opts.payTo ?? OWNER_1004) }, client: {} } as never,
  };
  const server = createServer(createPairingHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function getAgent(port: number) {
  const res = await fetch(`http://127.0.0.1:${port}/api/agent?agentId=1004`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test('06. live-shaped state: roles agree, paidReady, no mismatches', async () => {
  const s = await startAgentServer({ walletOwner: OWNER_1004, grantor: OWNER_1004 });
  try {
    const r = await getAgent(s.port);
    eq(r.status, 200, 'status');
    eq(r.body.registry.ownerAccount, OWNER_1004, 'registry owner');
    eq(r.body.wallet.ownerWalletAddress, OWNER_1004, 'wallet keyed to the owner');
    eq(r.body.wallet.accountAddress, SENDER_1004, 'sender account');
    eq(r.body.roles.owner, OWNER_1004, 'role owner');
    eq(r.body.roles.operatorGrantor, OWNER_1004, 'role operator grantor');
    eq(r.body.roles.sender, SENDER_1004, 'role sender');
    eq(r.body.roles.sponsorFeePayer, SPONSOR, 'role sponsor');
    eq(r.body.roles.payTo, OWNER_1004, 'role payTo');
    notOk(r.body.roles.sender === r.body.roles.owner, 'sender is never the owner');
    notOk(r.body.roles.payTo === r.body.roles.sender, 'payTo is never the sender');
    eq(r.body.paidReady, true, 'paid ready');
    eq(r.body.mismatches.length, 0, 'no mismatches');
  } finally { await s.close(); }
});

test('07. grantor-keyed wallet is a mismatch; paid stays disabled', async () => {
  const s = await startAgentServer({ walletOwner: GRANTOR, grantor: OWNER_1004 });
  try {
    const r = await getAgent(s.port);
    eq(r.body.walletForRegistryOwner, false, 'wallet is not keyed to the registry owner');
    eq(r.body.paidReady, false, 'paid not ready');
    ok(r.body.mismatches.some((m: string) => m.includes('keyed to grantor')), 'mismatch names the keying');
    ok(r.body.mismatches.some((m: string) => m.includes(GRANTOR)), 'mismatch names the grantor');
  } finally { await s.close(); }
});

test('08. grantor config is a mismatch even when the wallet is owner-keyed', async () => {
  const s = await startAgentServer({ walletOwner: OWNER_1004, grantor: GRANTOR });
  try {
    const r = await getAgent(s.port);
    eq(r.body.roles.operatorGrantor, GRANTOR, 'grantor as configured');
    eq(r.body.paidReady, true, 'paid gate does not depend on the grantor config');
    ok(
      r.body.mismatches.some((m: string) => m.includes('AGENTTRUST_OWNER_PRIMARY_ACCOUNT')),
      'mismatch names the env var to fix',
    );
    ok(r.body.mismatches.some((m: string) => m.includes(OWNER_1004)), 'mismatch names the registry owner');
  } finally { await s.close(); }
});

test('09. retired payTo is flagged and paid stays disabled', async () => {
  const s = await startAgentServer({ walletOwner: OWNER_1004, grantor: OWNER_1004, payTo: RETIRED });
  try {
    const r = await getAgent(s.port);
    eq(r.body.payment.payTo, RETIRED, 'payTo as configured');
    eq(r.body.paidReady, false, 'paid not ready');
    ok(r.body.mismatches.some((m: string) => m.includes(RETIRED)), 'mismatch names the retired payTo');
  } finally { await s.close(); }
});

// ── 4. old signing events render as history, not live authorization ─────

function extractFrom(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = source.indexOf('{', start); j < html.length; j++) {
    if (source[j] === '{') depth++;
    else if (source[j] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const pageSession = new CapabilityFreeSession({
  sources: [
    extractFrom(html, 'escapeHtml'),
    extractFrom(html, 'shortAccountAddress'),
    extractFrom(html, 'auditEventsHtml'),
  ],
  exports: ['auditEventsHtml'],
  data: {},
  free: ['escapeHtml', 'shortAccountAddress'],
});

const pageEventsHtml = (events: unknown, currentOwner?: string) =>
  pageSession.callSync('auditEventsHtml', currentOwner === undefined ? [events] : [events, currentOwner]).value as string;

// Live-shaped old signing events: signed while 3o2g… owned the record,
// recipient 4dWn…, 1 microCCD — plus one event signed after the migration.
const OLD_SIGNED = {
  at: 1796350921,
  walletId: 'w_10d170ca7938666a2fcf26e4',
  agentId: '1004',
  ownerWalletAddress: GRANTOR,
  network: CAIP2,
  event: 'wallet_signed',
  detail: 'digest=514fb942745fff9a… params={"recipient":"4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d","amountMicroCcd":"1","context":"embedded-wallet"}',
};
const NEW_SIGNED = { ...OLD_SIGNED, at: 1796383464, ownerWalletAddress: OWNER_1004 };

test('10. an old event under the current owner is marked historical, with its date', () => {
  const out = pageEventsHtml([OLD_SIGNED, NEW_SIGNED], OWNER_1004);
  ok(out.includes('historical owner at event time'), 'old event carries the historical marker');
  eq(out.split('historical owner at event time').length - 1, 1, 'exactly one event is marked historical');
  ok(out.includes('3o2gp4jw'), 'old event owner still shown, short form');
  ok(out.includes('4dWn8miA'), 'current event owner shown');
  ok(out.includes('wallet_signed'), 'event names shown');
});

test('11. without a current owner the renderer stays silent about history, never crashes', () => {
  const out = pageEventsHtml([OLD_SIGNED, NEW_SIGNED]);
  notOk(out.includes('historical owner at event time'), 'no marker without a current owner to compare against');
  ok(out.includes('3o2gp4jw'), 'old event owner still shown');
  ok(out.includes('4dWn8miA'), 'current event owner shown');
  const empty = pageEventsHtml([], OWNER_1004);
  ok(empty.includes('No audit events recorded'), 'empty list renders the empty state');
});

// ── runner ───────────────────────────────────────────────────────────────

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nrole-mapping-regression: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
