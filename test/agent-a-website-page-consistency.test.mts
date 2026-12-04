/**
 * Agent A website page consistency — recovery, wallet session,
 * transactions and dashboard (Workstream E, Testnet Activation Unblock
 * & Provisioning Preflight sprint, 2026-11-23).
 *
 * What the website shows for recovery, the owner wallet session, the
 * transactions table and the dashboard, verified against the page
 * itself: the page functions are extracted VERBATIM from
 * `web/prototype-v5-6.html` and executed in a sandbox with only the
 * helpers they need (same pattern as payment-list-view,
 * agent-website-integration, and agent-a-website-evidence), so the
 * tests assert what the page actually renders. The wallet-session
 * checks use the real `web/wallet-connect.mjs`.
 *
 * Fixture data only — no chain, no broadcast, no funding, no signing
 * with owner credentials. The fixture account address `3whdieGH…` is the
 * long-standing test identifier; it is NEVER presented as a real Agent A
 * address (it happens to exist on Testnet by coincidence, nonce 7 —
 * see the previous sprint's C §3.2). No Agent A account exists on
 * Testnet, no wallet is payment-ready, no policy is activated here.
 *
 * Scope note — this file keeps the page-only checks from the original
 * launcher-consistency suite (recovery wording, readiness reasons,
 * owner/agent separation, session authentication, transactions and
 * dashboard). The provisioning-store and persistent-permission-backend
 * checks are not included: they exercise provisioning and SQLite
 * modules that are not part of the committed tree.
 *
 * Covers:
 *   - Recovery: race-based best effort, never "guaranteed"; exact
 *     not-ready reasons in plain language, all 10 conditions in
 *     backend order; owner/agent separation.
 *   - Wallet: session authentication + ownership checks preserved
 *     (401 → reconnect state); no signing secret exposed; the owner
 *     challenge-signing label is accurate.
 *   - Transactions/Dashboard: automatic history from durable records;
 *     pending / finalized / outcome_unknown distinguished; historical
 *     payments are never counted as Agent A payments; missing
 *     attribution is labelled honestly.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-a-website-page-consistency.test.mts
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok, notOk } from './helpers.mjs';
import { CapabilityFreeSession, staticConstObject } from './vm-sandbox.mts';
import { AccountAddress, getAccountAddress } from '@concordium/web-sdk';
import { createWalletConnection, WalletErrors } from '../web/wallet-connect.mjs';

// Concordium Testnet CAIP-2, as in agent-a-website-evidence and agent-wallet-permissions.
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SPONSOR = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
const PAY_TO = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const AGENT_KEY = '11'.repeat(32);
const CRED_ID = 'aa'.repeat(48);
// Fixture account address (test identifier only — see the header note).
const ADDR_A = AccountAddress.toBase58(getAccountAddress(CRED_ID));
const DIGEST_A = 'a1'.repeat(32);
const DIGEST_B = 'b2'.repeat(32);
const BLOCK_HASH = 'a3'.repeat(32);

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');
const walletConnectSrc = readFileSync(join(root, 'web', 'wallet-connect.mjs'), 'utf8');

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── HTML function extraction (verbatim, sandbox) ──────────────────────────

function extractFunctionSource(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

function extractConstObject(name: string): unknown {
  const start = html.indexOf(`const ${name} = {`);
  ok(start >= 0, `const ${name} exists`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let j = brace; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') {
      depth--;
      if (depth === 0) return staticConstObject(html.slice(brace, j + 1));
    }
  }
  throw new Error(`unbalanced const ${name}`);
}

const READINESS_MISSING_PLAIN = extractConstObject('READINESS_MISSING_PLAIN') as Record<string, string>;

// Extract one CSS rule block (selector + declarations) verbatim from
// the page, for the layout assertions in test 28.
function cssRule(selector: string): string {
  const start = html.indexOf(selector + ' {');
  ok(start >= 0, `CSS rule ${selector} exists`);
  const end = html.indexOf('}', start);
  ok(end > start, `CSS rule ${selector} closes`);
  return html.slice(start, end + 1);
}

const TESTNET_NETWORK_LABELS = extractConstObject('TESTNET_NETWORK_LABELS') as Record<string, string>;

// Detail-fetch stub for the enrichment tests: maps a paymentDigest to the
// { status, body } apiJsonTimeout would return, or an Error to throw.
// The stub itself lives INSIDE the capability-free session (see
// PAGE_PREAMBLE): it reads the table from the JSON state the host syncs
// before each call, and counts calls in vm-side counters the host reads
// back as a snapshot. No host function or object ever crosses into the vm.
const detailStub = new Map<string, { status: number; body: unknown } | Error>();
const detailFetchCalls = new Map<string, number>();

// One capability-free session for the page functions, so the enrichment
// cache (liveTxDetailCache) persists across calls exactly as it does on
// the page. The extracted functions run inside the vm from source
// strings; the host syncs the detail table as JSON before each call and
// reads the fetch-call counters back from the snapshot.
const PAGE_PREAMBLE = `
const __counters = { apiJsonTimeout: {} };
async function apiJsonTimeout(path) {
  const id = decodeURIComponent(String(path).split('/').pop() || '');
  __counters.apiJsonTimeout[id] = (__counters.apiJsonTimeout[id] || 0) + 1;
  const table = __state.detailTable || {};
  const entry = table[id];
  if (entry !== undefined && entry !== null && entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  if (!entry) throw new Error('api_unreachable');
  return entry;
}
function __snapshot() {
  return { apiJsonTimeoutCalls: __counters.apiJsonTimeout };
}
function __resetApiCounters() {
  __counters.apiJsonTimeout = {};
  return JSON.stringify({ ok: true });
}
`;
const pageSession = new CapabilityFreeSession({
  sources: [
    PAGE_PREAMBLE,
    'const liveTxDetailCache = new Map();',
    'async ' + extractFunctionSource('enrichLiveTxRows'),
    extractFunctionSource('shortAddr'),
    extractFunctionSource('formatLiveAmount'),
    extractFunctionSource('formatLiveFee'),
    extractFunctionSource('formatLiveBlock'),
    extractFunctionSource('formatLiveNetwork'),
    extractFunctionSource('formatLiveEnergy'),
    extractFunctionSource('liveRowStateBadge'),
    extractFunctionSource('liveProofProgress'),
    extractFunctionSource('renderLiveProofProgress'),
    extractFunctionSource('formatBlockTimeWib'),
    extractFunctionSource('formatLiveTxTime'),
    extractFunctionSource('buildLiveTxTableHTML'),
    extractFunctionSource('liveTxTableSignature'),
    extractFunctionSource('readinessStateLabel'),
    extractFunctionSource('readinessDetailHtml'),
    extractFunctionSource('confirmedAccountAddress'),
    extractFunctionSource('provisioningHtml'),
    extractFunctionSource('recoveryGuaranteeHtml'),
    extractFunctionSource('walletReadinessHtml'),
    extractFunctionSource('escapeHtml'),
    extractFunctionSource('formatMicroCcd'),
    extractFunctionSource('ccdscanTxUrl'),
    extractFunctionSource('errText'),
    extractFunctionSource('fmtMicroCcd'),
    extractFunctionSource('fmtCcdBalance'),
    extractFunctionSource('shortAccountAddress'),
    extractFunctionSource('walletCardSignature'),
    extractFunctionSource('walletListSignature'),
    extractFunctionSource('renderWalletListInto'),
    extractFunctionSource('walletActivityHtml'),
    extractFunctionSource('agentWalletCardHtml'),
    extractFunctionSource('explorerAccountUrl'),
    extractFunctionSource('faucetUrlFor'),
    extractFunctionSource('shortKeyHex'),
  ],
  exports: [
    'enrichLiveTxRows', 'shortAddr', 'formatLiveAmount', 'formatLiveFee',
    'formatLiveBlock', 'formatLiveNetwork', 'formatLiveEnergy',
    'liveRowStateBadge', 'liveProofProgress', 'renderLiveProofProgress',
    'formatBlockTimeWib', 'formatLiveTxTime', 'buildLiveTxTableHTML',
    'liveTxTableSignature', 'readinessStateLabel', 'readinessDetailHtml',
    'confirmedAccountAddress', 'provisioningHtml', 'recoveryGuaranteeHtml',
    'walletReadinessHtml', 'escapeHtml', 'formatMicroCcd', 'ccdscanTxUrl',
    'errText', 'fmtMicroCcd', 'fmtCcdBalance', 'shortAccountAddress', 'walletCardSignature',
    'walletListSignature', 'renderWalletListInto', 'walletActivityHtml',
    'agentWalletCardHtml', 'explorerAccountUrl', 'faucetUrlFor', 'shortKeyHex',
  ],
  data: { TESTNET_NETWORK_LABELS, READINESS_MISSING_PLAIN },
  free: ['apiJsonTimeout', 'liveTxDetailCache'],
  controls: ['__resetApiCounters'],
});

const refreshDetailCalls = (snapshot: Record<string, unknown>) => {
  const calls = (snapshot.apiJsonTimeoutCalls ?? {}) as Record<string, number>;
  detailFetchCalls.clear();
  for (const [k, v] of Object.entries(calls)) detailFetchCalls.set(k, v);
};
const pageCallSync = (name: string, ...args: unknown[]) => {
  pageSession.setState({ detailTable: Object.fromEntries(detailStub.entries()) });
  const r = pageSession.callSync(name, args);
  refreshDetailCalls(r.snapshot);
  return r;
};
const pageCallAsync = async (name: string, ...args: unknown[]) => {
  pageSession.setState({ detailTable: Object.fromEntries(detailStub.entries()) });
  const r = await pageSession.callAsync(name, args);
  refreshDetailCalls(r.snapshot);
  return r;
};
// Host-side view of the page functions. enrichLiveTxRows mutates its
// rows in place on the page; the vm-side mutation comes back as JSON, so
// the wrapper writes the returned rows back into the host array (same
// identity, so the tests' `rows` const sees the enrichment). errText
// takes a host Error, which the session revives inside the vm so
// `err.message` reads work.
const errText = (err: unknown) => pageCallSync('errText', err).value as string;
const page = {
  enrichLiveTxRows: async (payments: unknown[]) => {
    // The old harness mutated the shared host row objects in place, so a
    // caller holding a direct reference to a row saw the enrichment.
    // JSON crossing returns new objects, so the write-back must reproduce
    // that observable effect BOTH ways: replace the array elements AND
    // mutate each original object in place with the enriched fields.
    // (Enrichment only adds fields, never removes them.)
    const originals = [...(payments as unknown[])];
    const r = await pageCallAsync('enrichLiveTxRows', payments);
    const rows = r.args[0] as unknown[];
    rows.forEach((enriched, i) => {
      const orig = originals[i];
      if (orig && typeof orig === 'object' && enriched && typeof enriched === 'object') {
        Object.assign(orig as Record<string, unknown>, enriched as Record<string, unknown>);
      }
    });
    (payments as unknown[]).splice(0, payments.length, ...rows);
    return r.value as unknown[];
  },
  shortAddr: (addr: unknown) => pageCallSync('shortAddr', addr).value as string,
  formatLiveAmount: (p: unknown) => pageCallSync('formatLiveAmount', p).value as string,
  formatLiveFee: (p: unknown) => pageCallSync('formatLiveFee', p).value as string,
  formatLiveBlock: (p: unknown) => pageCallSync('formatLiveBlock', p).value as string,
  formatLiveNetwork: (p: unknown) => pageCallSync('formatLiveNetwork', p).value as string,
  formatLiveEnergy: (p: unknown) => pageCallSync('formatLiveEnergy', p).value as string,
  liveRowStateBadge: (state: unknown) => pageCallSync('liveRowStateBadge', state).value as string,
  liveProofProgress: (p: unknown) => pageCallSync('liveProofProgress', p).value as { percent: number | null; label: string },
  renderLiveProofProgress: (p: unknown) => pageCallSync('renderLiveProofProgress', p).value as string,
  formatLiveTxTime: (updatedAt: unknown) => pageCallSync('formatLiveTxTime', updatedAt).value as string,
  formatBlockTimeWib: (v: unknown) => pageCallSync('formatBlockTimeWib', v).value as string,
  buildLiveTxTableHTML: (payments: unknown[]) => pageCallSync('buildLiveTxTableHTML', payments).value as string,
  liveTxTableSignature: (payments: unknown[]) => pageCallSync('liveTxTableSignature', payments).value as string,
  readinessStateLabel: (v: unknown) => pageCallSync('readinessStateLabel', v).value as string,
  readinessDetailHtml: (w: unknown) => pageCallSync('readinessDetailHtml', w).value as string,
  confirmedAccountAddress: (w: unknown) => pageCallSync('confirmedAccountAddress', w).value as string | null,
  provisioningHtml: (w: unknown) => pageCallSync('provisioningHtml', w).value as string,
  recoveryGuaranteeHtml: (w: unknown) => pageCallSync('recoveryGuaranteeHtml', w).value as string,
  walletReadinessHtml: (w: unknown, gate?: unknown) => gate === undefined
    ? pageCallSync('walletReadinessHtml', w).value as string
    : pageCallSync('walletReadinessHtml', w, gate).value as string,
  fmtCcdBalance: (ccd: unknown, micro: unknown) => pageCallSync('fmtCcdBalance', ccd, micro).value as string,
  shortAccountAddress: (addr: unknown) => pageCallSync('shortAccountAddress', addr).value as string,
  walletCardSignature: (w: unknown, gate?: unknown) => pageCallSync('walletCardSignature', w, gate ?? null).value as string,
  walletListSignature: (wallets: unknown, gates?: unknown) => pageCallSync('walletListSignature', wallets, gates ?? {}).value as string,
  walletActivityHtml: (payments: unknown, wallet: unknown, archive?: unknown) => pageCallSync('walletActivityHtml', payments, wallet, archive ?? []).value as string,
  agentWalletCardHtml: (w: unknown, gate?: unknown, extra?: unknown) => pageCallSync('agentWalletCardHtml', w, gate ?? null, extra ?? '').value as string,
};

/** The API-shaped wallet object the page consumes (as `serialiseWallet` returns it). */
function pageWallet(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    walletId: 'w_' + 'a1'.repeat(12),
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    accountAddress: null,
    signingPublicKeyHex: AGENT_KEY,
    status: 'active',
    fundingStatus: 'unfunded',
    deploymentStatus: 'not_deployed',
    recoveryCredentialStatus: 'not_installed',
    credentialIndex: null,
    threshold: 1,
    paymentReady: false,
    paymentReadinessMissing: ['account', 'agent_credential', 'recovery_credential', 'signing_key', 'signing_binding', 'funded', 'sponsor', 'policy', 'suspension', 'network'],
    paymentReadiness: {
      accountAddress: null, agentCredential: 'not_deployed', recoveryCredential: 'not_installed',
      signingKey: 'absent', signingBinding: 'absent', funded: false, sponsor: 'unavailable',
      policy: 'denied', suspension: 'unknown', network: 'unknown',
      recoveryGuarantee: 'none',
    },
    provisioning: { state: 'not_started', accountAddress: null, detail: 'no provisioning attempt recorded and no account on the wallet record' },
    ...over,
  };
}

/** A bare stored list row (the facilitator list carries no sender/block/fee/verification). */
function bareListRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paymentDigest: DIGEST_A,
    transactionHash: DIGEST_A,
    state: 'finalized',
    amount: '1',
    payTo: PAY_TO,
    network: CAIP2,
    sponsor: SPONSOR,
    updatedAt: 1795000000000,
    ...over,
  };
}

/** The facilitator detail record for a payment (flat shape, as GET /api/payments/:id returns it). */
function detailA(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    paymentDigest: DIGEST_A,
    transactionHash: DIGEST_A,
    state: 'finalized',
    finalized: true,
    amount: '1',
    payTo: PAY_TO,
    network: CAIP2,
    sponsor: SPONSOR,
    blockHeight: '50970567',
    blockHash: BLOCK_HASH,
    sender: ADDR_A,
    recipient: PAY_TO,
    verification: {
      available: true, observed: 'finalized', source: 'concordium-grpc', finalized: true,
      blockHash: BLOCK_HASH, blockHeight: '50970567', blockSlotTime: '2026-11-18T11:01:24.585Z',
      sender: ADDR_A, sponsor: SPONSOR, feeMicroCcd: '4800331', energy: '635',
      recipient: PAY_TO, transferAmount: '1', error: null,
    },
    updatedAt: 1795000000000,
    ...over,
  };
}

// ═══ B. My Agents — recovery, readiness reasons, owner/agent separation ═

test('10. recovery is shown as race-based best effort when verified, and as none when not — never guaranteed', () => {
  // Primary path: the backend's paymentReadiness carries the guarantee.
  const verified = pageWallet({
    recoveryCredentialStatus: 'verified',
    threshold: 1,
    paymentReadiness: { recoveryGuarantee: 'race_based_best_effort' },
  });
  const g1 = page.recoveryGuaranteeHtml(verified) as string;
  ok(g1.includes('best effort (race)'), 'race wording shown when verified');
  ok(g1.includes('not a guarantee'), 'explicitly not a guarantee');
  notOk(g1.toLowerCase().includes('guaranteed'), 'never "guaranteed" when verified');
  // Fallback derivation: verified recovery + threshold 1 without the backend field still renders best effort.
  const derived = page.recoveryGuaranteeHtml(pageWallet({
    recoveryCredentialStatus: 'verified',
    threshold: 1,
    paymentReadiness: { recoveryGuarantee: undefined },
  })) as string;
  ok(derived.includes('best effort (race)'), 'derived best effort without the backend field');
  const none = page.recoveryGuaranteeHtml(pageWallet({ recoveryCredentialStatus: 'not_installed', threshold: 1 })) as string;
  ok(none.includes('RECOVERY GUARANTEE:</span> none'), 'no recovery credential → none');
  notOk(none.toLowerCase().includes('guaranteed'), 'never "guaranteed" when absent');
  notOk(/guaranteed/i.test(html), 'the word guaranteed never appears on the page at all');
  const recStart = html.indexOf('function recoveryGuaranteeHtml');
  const recEnd = html.indexOf('function walletReadinessHtml', recStart);
  notOk(html.slice(recStart, recEnd).toLowerCase().includes('guaranteed'), 'recovery renderer never says guaranteed');
});

test('11. a not-ready wallet lists the exact missing reasons in plain language, in backend order', () => {
  const out = page.walletReadinessHtml(pageWallet()) as string;
  ok(out.includes('<span class="badge-inconclusive">NOT PAYMENT READY</span>'), 'not ready badge');
  const labels = ['Account', 'Agent credential', 'Recovery credential', 'Signing key', 'Signing binding', 'Funded', 'Sponsor', 'Policy', 'Suspension', 'Network'];
  let prev = -1;
  for (const label of labels) {
    const at = out.indexOf(label + ':');
    ok(at > prev, label + ' present in backend order');
    prev = at;
  }
  for (const m of ['account', 'agent_credential', 'recovery_credential', 'signing_key', 'signing_binding', 'funded', 'sponsor', 'policy', 'suspension', 'network']) {
    ok(out.includes('<code>' + m + '</code>'), 'missing code listed: ' + m);
    const plain = READINESS_MISSING_PLAIN[m];
    ok(typeof plain === 'string' && plain.length > 0 && out.includes(plain), 'plain reason for ' + m + ': ' + plain);
  }
  ok(out.includes('✗ Account: no account'), 'account condition reads not met');
});

test('12. owner wallet is separated from agent wallets and never shown as signing agent payments', () => {
  ok(html.includes('owner identity wallet'), 'owner identity wallet is named as such');
  ok(html.split('never by this wallet').length - 1 >= 2, 'owner wallet does not sign agent payments — stated in the static note and the session note');
  ok(html.includes('Session Challenge Signing'), 'signing field names the session challenge, not x402');
  notOk(html.includes('x402 Signing Engine'), 'no x402 Signing Engine label remains');
  ok(html.includes('id="agent-wallets-mount"'), 'agent wallets have their own mount');
  const walletPageStart = html.indexOf('PAGE 5: #/wallet');
  const walletPageEnd = html.indexOf('PAGE 6', walletPageStart);
  const walletPage = html.slice(walletPageStart, walletPageEnd > walletPageStart ? walletPageEnd : walletPageStart + 4000);
  ok(walletPage.includes('Concordium Account Session'), 'owner session card present');
  ok(walletPage.includes('Agent Wallets'), 'agent wallets section present');
  const ui = extractFunctionSource('updateWalletMainUI');
  ok(ui.includes("fSigning.textContent = state === 'session-active' ? 'Enabled (session active)' : 'Disabled (no session)'"), 'signing field only ever reflects the session state');
});

// ═══ C. Wallet — session authentication, ownership, secrets, labels ═══════

test('13. authenticatedJson throws session_unavailable with no request when no live session exists', async () => {
  let calls = 0;
  const conn = createWalletConnection({
    fetchFn: async () => {
      calls++;
      return new Response('{}', { status: 200 });
    },
  });
  let err: unknown = null;
  try {
    await conn.authenticatedJson('/api/wallets');
  } catch (e) {
    err = e;
  }
  ok(err instanceof Error && err.message === WalletErrors.SESSION_UNAVAILABLE, 'session_unavailable');
  eq(err instanceof Error ? err.message : '', 'session_unavailable', 'exact error value');
  eq(calls, 0, 'no request was made without a session');
  conn.dispose();
});

test('14. a 401 from the wallet API maps to the reconnect message and shows no agent wallet data', () => {
  const msg = errText(new Error('wallets_http_401: session_revoked'));
  ok(msg.includes('reconnect your Concordium Wallet'), 'reconnect message');
  ok(msg.includes('No agent wallet data shown'), 'no data shown on 401');
  const fetchSrc = extractFunctionSource('fetchOwnerWallets');
  ok(fetchSrc.includes("throw new Error('wallets_http_' + status"), 'fetchOwnerWallets throws wallets_http_<status> on non-200');
  ok(fetchSrc.includes("if (!owner) throw new Error('wallet_not_connected')"), 'no owner identity → wallet_not_connected, no request');
});

test('15. no signing secret is exposed by the wallet UI or the authenticated fetch', () => {
  notOk(/AGENT_SIGNING_SECRET|privateKey|private_key/.test(html), 'page carries no signing secret identifier');
  notOk(/AGENT_SIGNING_SECRET|privateKey/.test(walletConnectSrc), 'wallet-connect module carries no signing secret identifier');
  notOk(/console\.log/.test(walletConnectSrc), 'the session token is never logged');
  ok(walletConnectSrc.includes('authorization: `Bearer ${credential.token}`'), 'the token is sent only as an Authorization header');
});

test('16. the owner challenge-signing label is accurate', () => {
  ok(html.includes('Session Challenge Signing'), 'Session Challenge Signing label');
  ok(html.includes("Agent payments are signed by each agent's own key, never by this wallet."), 'signing note');
  notOk(html.includes('x402 Signing Engine'), 'old label gone');
});

// ═══ D. Transactions / Dashboard — durable history, honest attribution ════

test('22. the Transactions table renders exactly the durable rows; historical rows are never Agent A payments', async () => {
  detailStub.clear(); detailFetchCalls.clear();
  const dB = detailA();
  dB.paymentDigest = DIGEST_B;
  dB.transactionHash = DIGEST_B;
  detailStub.set(DIGEST_A, { status: 200, body: detailA() });
  detailStub.set(DIGEST_B, { status: 200, body: dB });
  const rows = [bareListRow(), bareListRow({ paymentDigest: DIGEST_B, transactionHash: DIGEST_B, agentId: '1004', walletId: 'wallet-a-1004' })];
  await page.enrichLiveTxRows(rows);
  const out = page.buildLiveTxTableHTML(rows) as string;
  // The unattributed historical row is labelled honestly.
  ok(out.includes('not recorded'), 'unattributed row says not recorded');
  // The attributed row names its agent and wallet.
  ok(out.includes('Agent #1004'), 'attributed row names Agent #1004');
  ok(out.includes('title="Agent wallet: wallet-a-1004"'), 'agent wallet id in the title');
  // Exactly the two durable rows render — both short hashes appear, once each.
  eq((out.match(/a1a1a1a1…a1a1a1a1/g) || []).length, 1, 'first row rendered once');
  eq((out.match(/b2b2b2b2…b2b2b2b2/g) || []).length, 1, 'second row rendered once');
  // No simulated payment: the table never invents a row beyond the list.
  eq(page.liveTxTableSignature(rows), page.liveTxTableSignature(rows), 'signature is deterministic for the same list');
});

test('23. pending, finalized, and outcome_unknown are distinguished and never conflated', async () => {
  detailStub.clear(); detailFetchCalls.clear();
  detailStub.set(DIGEST_A, { status: 200, body: detailA() });
  const finalized = bareListRow();
  await page.enrichLiveTxRows([finalized]);
  const outF = page.buildLiveTxTableHTML([finalized]) as string;
  ok(outF.includes('>Finalized<'), 'finalized badge');
  ok(outF.includes('Finality evidence available'), 'finality evidence available');
  // outcome_unknown is never finalized, even with genuine chain evidence.
  const outU = page.buildLiveTxTableHTML([bareListRow({ state: 'outcome_unknown', transactionHash: null })]) as string;
  ok(outU.includes('Outcome unknown · not finalized'), 'outcome_unknown badge');
  notOk(outU.includes('>Finalized<'), 'no finalized badge');
  notOk(outU.includes('Finality evidence available'), 'no evidence-available claim');
  notOk(outU.includes('100%'), 'no percentage');
  const withEvidence = bareListRow({ state: 'outcome_unknown', finalized: false, verification: detailA().verification });
  eq(page.liveProofProgress(withEvidence).percent, null, 'no percent without stored finalized');
  ok((page.buildLiveTxTableHTML([withEvidence]) as string).includes('Finality evidence unavailable'), 'proof reads Finality evidence unavailable');
  // Pending states are distinct from outcome_unknown.
  for (const state of ['observed', 'submitting']) {
    const out = page.buildLiveTxTableHTML([bareListRow({ state })]) as string;
    ok(out.includes('Not finalized — ' + state.toUpperCase()), state + ' badge');
    notOk(out.includes('>Finalized<'), 'no finalized badge for ' + state);
  }
  const pendingEvidence = { available: true, observed: 'pending', finalized: false, source: 'concordium-grpc', blockHash: BLOCK_HASH };
  eq(page.liveProofProgress({ state: 'observed', verification: pendingEvidence }).percent, null, 'pending observation is not proof');
});

test('24. dashboard metrics come from the live list only; empty and error states are honest', () => {
  const src = extractFunctionSource('loadRealStats');
  ok(src.includes('fetchPaymentList()'), 'stats read the live payment list');
  ok(src.includes('No payment records yet — the facilitator has settled nothing.'), 'empty state is honest');
  ok(src.includes('badge-inconclusive">EMPTY'), 'empty badge');
  ok(src.includes('badge-failed">UNAVAILABLE'), 'error badge');
  ok(src.includes("payments.filter(p => p.state === 'finalized')"), 'finalized counted from the list');
  ok(src.includes("payments.filter(p => p.state === 'outcome_unknown')"), 'outcome_unknown counted from the list');
  notOk(src.includes('data-target'), 'no hardcoded count-up targets in the stats loader');
  const dashStart = html.indexOf('id="page-dashboard"');
  const dashEnd = html.indexOf('id="page-providers"', dashStart);
  const dash = html.slice(dashStart, dashEnd);
  notOk(/stat-value">\d/.test(dash), 'no hardcoded stat values in the dashboard markup');
});

test('28. wallet card fields collapse by card width and long values wrap', () => {
  // The bar collapses on its own width: auto-fit tracks are sized
  // against the grid container, so a narrow card on a wide-viewport
  // phone drops to one column without depending on the viewport.
  const barRule = cssRule('.runtime-pipeline-bar');
  ok(barRule.includes('grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))'), 'bar uses auto-fit minmax columns');
  const barChildRule = cssRule('.runtime-pipeline-bar > *');
  ok(barChildRule.includes('min-width: 0'), 'bar children may shrink below content size');
  ok(barChildRule.includes('overflow-wrap: anywhere'), 'bar children wrap long values');
  const barCodeRule = cssRule('.runtime-pipeline-bar code');
  ok(barCodeRule.includes('overflow-wrap: anywhere'), 'bar code wraps');
  ok(barCodeRule.includes('word-break: break-all'), 'bar code breaks long addresses');
  // The existing viewport override stays as an additional layer.
  ok(html.includes('@media (max-width: 768px)'), '768px override still present');
  const mq = html.slice(html.indexOf('@media (max-width: 768px)'));
  ok(mq.includes('.runtime-pipeline-bar,'), '768px override still collapses the bar');
  // Long values on the card (Receive line, funding line) and in the
  // wallet-page identity panel (registry owner, wallet address) wrap.
  const cardCodeRule = cssRule('.agent-runtime-card code,\n    #identity-panel code');
  ok(cardCodeRule.includes('overflow-wrap: anywhere'), 'card and identity-panel code wraps');
  ok(cardCodeRule.includes('word-break: break-all'), 'card and identity-panel code breaks long addresses');
  const rolesRule = cssRule('#identity-roles > div,\n    #identity-gates > div');
  ok(rolesRule.includes('overflow-wrap: anywhere'), 'identity role/gate lines wrap');
});


// ── Wallet redesign: render-once, hero, activity, details ───────────────
// The four finalized settlements, as recorded live (hashes + blocks +
// UTC slot times from the submission evidence): three 25 Nov 2026, one
// demo 30 Nov 2026, 1 µCCD each. The mockup's placeholder hashes
// (0x3f9a…, 0x8d12…, 0x1a4e…) are NEVER used here.
const ADDR_1004 = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const TX_1004_A = 'fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81';
const TX_1500_A = '6422a24186745847f17f5d74722013181ff6012116c2e45481e1bc9987755251';
const TX_1500_B = 'bc3e0a8365a94d7d8937d5511d5525fbd5a28e95b39b4a52c0531b1bad2a9603';
const TX_1004_DEMO = '3cbc613941396ed5cca29757d2a7e2abdd2bfd726660c6c4bb7a9a197c28aa2e';

/** The live wallet record shape: funded, no provisioning state reported. */
function liveWallet1004(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    walletId: 'w_10d170ca7938666a2fcf26e4',
    agentId: '1004',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    accountAddress: ADDR_1004,
    signingPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: '22'.repeat(32),
    status: 'active',
    fundingStatus: 'funded',
    balanceMicroCcd: '18131047160',
    createdAt: '2026-11-25T03:03:17.000Z',
    ...over,
  };
}

function liveWallet1500(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    walletId: 'w_1500fixture',
    agentId: '1500',
    ownerWalletAddress: OWNER,
    network: CAIP2,
    accountAddress: null,
    signingPublicKeyHex: AGENT_KEY,
    recoveryPublicKeyHex: '22'.repeat(32),
    status: 'active',
    fundingStatus: 'funded',
    balanceMicroCcd: '1000000',
    createdAt: '2026-11-25T07:48:52.000Z',
    ...over,
  };
}

function paymentRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paymentDigest: 'd1'.repeat(32),
    transactionHash: TX_1004_A,
    state: 'finalized',
    amount: '1',
    asset: 'CCD',
    agentId: '1004',
    walletId: 'w_10d170ca7938666a2fcf26e4',
    sender: ADDR_1004,
    recipient: OWNER,
    blockHeight: '51258594',
    updatedAt: Date.UTC(2026, 10, 25, 3, 3, 17),
    ...over,
  };
}

const FOUR_PAYMENTS = [
  paymentRow(),
  paymentRow({ paymentDigest: 'd2'.repeat(32), transactionHash: TX_1500_A, agentId: '1500', walletId: 'w_1500fixture', sender: undefined, blockHeight: '51267157', updatedAt: Date.UTC(2026, 10, 25, 7, 48, 52) }),
  paymentRow({ paymentDigest: 'd3'.repeat(32), transactionHash: TX_1500_B, agentId: '1500', walletId: 'w_1500fixture', sender: undefined, blockHeight: '51268084', updatedAt: Date.UTC(2026, 10, 25, 8, 19, 46) }),
  paymentRow({ paymentDigest: 'd4'.repeat(32), transactionHash: TX_1004_DEMO, agentId: '1004', walletId: 'w_10d170ca7938666a2fcf26e4', sender: ADDR_1004, blockHeight: '51496776', updatedAt: Date.UTC(2026, 10, 30, 15, 30, 32) }),
  paymentRow({ paymentDigest: 'f0'.repeat(32), transactionHash: 'f0'.repeat(32), state: 'outcome_unknown', updatedAt: Date.UTC(2026, 10, 26, 0, 0, 0) }),
];

const ARCHIVE_ROWS = [
  {
    rank: 1,
    hash: 'b271dc8b69fcd0296b4087c01cb308646d7bc55c22f35001fb9702b6eddcfdbb',
    shortHash: 'b271dc8b...eddcfdbb',
    block: '50652456',
    amount: '1 µCCD',
    fee: '4.620843 CCD',
    timestamp: '11 Nov 2026 09:16 WIB',
    provider: 'AgentTrust Gateway (Token #1004 Testnet)',
    service: 'Sponsored x402 Settlement #1',
    url: 'https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=b271dc8b69fcd0296b4087c01cb308646d7bc55c22f35001fb9702b6eddcfdbb',
  },
];

// renderWalletListInto takes a builder function, which cannot cross
// into the vm as a host value — so the harness defines the builder
// inside the vm and counts its runs there.
function makeListRenderHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
const __counters = { builds: 0 };
function renderOnce(mount, signature, html) {
  return renderWalletListInto(mount, signature, function () { __counters.builds++; return html; });
}
function __snapshot() { return { builds: __counters.builds }; }
`,
      extractFunctionSource('renderWalletListInto'),
    ],
    exports: ['renderOnce'],
    data: {},
    free: ['renderWalletListInto'],
  });
  const render = (mount: Record<string, unknown>, signature: string, html: string) => {
    const r = session.callSync('renderOnce', [mount, signature, html]);
    return {
      rebuilt: r.value as boolean,
      mount: r.args[0] as Record<string, unknown>,
      builds: (r.snapshot as { builds: number }).builds,
    };
  };
  return { render };
}

// refreshLiveBalances needs a document stub whose spans persist across
// calls, plus a stubbed balance read — both live inside the vm.
function makeBalanceHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
const __spans = {};
const document = {
  querySelectorAll: function (sel) {
    const key = String(sel);
    for (const id of (__state.spanWallets || [])) {
      for (const attr of ['data-live-balance-for', 'data-live-balance-ccd-for']) {
        const k = '[' + attr + '="' + id + '"]';
        if (!__spans[k]) __spans[k] = [{ textContent: '' }];
      }
    }
    if (!__spans[key]) __spans[key] = [];
    return __spans[key];
  },
};
const CSS = { escape: function (s) { return String(s); } };
async function walletApiJson(path) {
  const m = String(path).match(/walletId=([^&]*)/);
  const id = m ? decodeURIComponent(m[1]) : '';
  const entry = (__state.balanceTable || {})[id];
  if (entry === null || entry === undefined) return { status: 500, body: null };
  if (entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  return entry;
}
function __snapshot() {
  const out = {};
  for (const id of (__state.spanWallets || [])) {
    for (const attr of ['data-live-balance-for', 'data-live-balance-ccd-for']) {
      const k = '[' + attr + '="' + id + '"]';
      out[k] = (__spans[k] || []).map(s => s.textContent);
    }
  }
  return { spans: out };
}
`,
      extractFunctionSource('fmtMicroCcd'),
      extractFunctionSource('fmtCcdBalance'),
      ('async ' + extractFunctionSource('refreshLiveBalances')),
    ],
    exports: ['refreshLiveBalances'],
    data: {},
    free: ['document', 'CSS', 'walletApiJson', 'fmtMicroCcd', 'fmtCcdBalance'],
  });
  const run = async (wallets: unknown[], balanceTable: Record<string, unknown>, spanWallets: string[]) => {
    session.setState({ balanceTable, spanWallets });
    await session.callAsync('refreshLiveBalances', [wallets]);
    const snap = session.snapshot() as { spans: Record<string, string[]> };
    return snap.spans;
  };
  return { run };
}

test('29. wallet lists rebuild only when the signature changes', () => {
  const h = makeListRenderHarness();
  const first = h.render({ dataset: {}, innerHTML: '' }, 'sig-a', '<div>card A</div>');
  eq(first.rebuilt, true, 'first render rebuilds');
  eq(first.builds, 1, 'builder ran once');
  eq(first.mount.innerHTML as string, '<div>card A</div>', 'mount holds the built html');
  const second = h.render(first.mount, 'sig-a', '<div>card A changed</div>');
  eq(second.rebuilt, false, 'same signature skips the rebuild');
  eq(second.builds, 1, 'builder did not run again');
  eq(second.mount.innerHTML as string, '<div>card A</div>', 'untouched DOM keeps its content');
  const third = h.render(second.mount, 'sig-b', '<div>card B</div>');
  eq(third.rebuilt, true, 'changed signature rebuilds');
  eq(third.builds, 2, 'builder ran for the rebuild');
  eq(third.mount.innerHTML as string, '<div>card B</div>', 'mount holds the new html');
  const fourth = h.render({ dataset: { walletListSignature: 'sig-b' }, innerHTML: '' }, 'sig-b', '<div>card B</div>');
  eq(fourth.rebuilt, true, 'empty mount rebuilds even with a matching signature');
});

test('30. wallet list signature tracks record fields and the panel gate', () => {
  const w = liveWallet1004();
  const a = page.walletListSignature([w], {});
  eq(page.walletListSignature([liveWallet1004()], {}), a, 'identical records share a signature');
  notOk(page.walletListSignature([{ ...w, balanceMicroCcd: '18119091738' }], {}) === a, 'balance change changes the signature');
  notOk(page.walletListSignature([{ ...w, status: 'paused' }], {}) === a, 'status change changes the signature');
  const gateReady = { '1004': { paymentReady: true, paymentReason: 'delegate_authorized', permissionExpiryUnknown: false } };
  const gateNotReady = { '1004': { paymentReady: false, paymentReason: 'permission_denied', permissionExpiryUnknown: false } };
  notOk(page.walletListSignature([w], gateReady) === a, 'panel gate resolving changes the signature');
  notOk(page.walletListSignature([w], gateReady) === page.walletListSignature([w], gateNotReady), 'gate decision change changes the signature');
  eq(page.walletListSignature([w], gateReady), page.walletListSignature([liveWallet1004()], gateReady), 'same record plus same gate shares a signature');
});

test('31. hero balance formats the live read and says Not available on failure', async () => {
  eq(page.fmtCcdBalance('18119.091738', '18119091738'), '18,119.09 CCD', 'live read formats to 2 decimals');
  eq(page.fmtCcdBalance(null, '18131047160'), '18,131.05 CCD', 'micro-only read derives CCD');
  eq(page.fmtCcdBalance('not-a-number', null), 'Not available', 'unparsable read is honest');
  eq(page.fmtCcdBalance(null, null), 'Not available', 'absent read is honest');
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  eq(card.split('data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"').length - 1, 2, 'hero and Assets share the live CCD span');
  ok(card.includes('Loading live balance…'), 'hero starts loading, not a placeholder number');
  ok(card.includes('18,131,047,160 µCCD — funding observation from the wallet record, not a chain read'), 'µCCD line is labelled a funding observation');
  const h = makeBalanceHarness();
  const walletArg = [{ walletId: 'w_10d170ca7938666a2fcf26e4' }];
  const okSpans = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(okSpans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'live read fills the hero CCD span');
  eq(okSpans['[data-live-balance-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119,091,738 µCCD (18119.091738 CCD)', 'live read fills the legacy span');
  const badSpans = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 503, body: null } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(badSpans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], 'Not available', 'failed read shows Not available in the hero');
  eq(badSpans['[data-live-balance-for="w_10d170ca7938666a2fcf26e4"]'][0], 'Not available', 'failed read shows Not available in the legacy span');
});

test('32. activity shows the real finalized payments, never a placeholder', () => {
  const html1004 = page.walletActivityHtml(FOUR_PAYMENTS, liveWallet1004(), []);
  ok(html1004.includes('fe610c16…7eb13a81'), '1004 row shows the 25 Nov hash');
  ok(html1004.includes('3cbc6139…7c28aa2e'), '1004 row shows the 30 Nov demo hash');
  ok(html1004.includes('https://testnet.ccdscan.io/?dcount=1&amp;dentity=transaction&amp;dhash=fe610c1604d8cd23ae5dd02db49342423acb4dcbdf6bcc1187d0ba2b7eb13a81'), '1004 row links the full hash');
  ok(html1004.includes('25 Nov 2026'), '1004 row shows the real 25 Nov date');
  ok(html1004.includes('30 Nov 2026'), '1004 row shows the real 30 Nov date');
  ok(html1004.includes('Sent 1 µCCD'), '1004 rows are sends from this wallet');
  ok(html1004.includes('Finalized'), '1004 rows carry the Finalized label');
  notOk(html1004.includes('6422a241'), '1500 payments do not appear on the 1004 card');
  notOk(html1004.includes('bc3e0a83'), '1500 second payment does not appear on the 1004 card');
  notOk(html1004.includes('f0f0f0f0'), 'outcome_unknown records are not payments');
  notOk(html1004.includes('0x3f9a'), 'mockup placeholder hash never appears');
  const html1500 = page.walletActivityHtml(FOUR_PAYMENTS, liveWallet1500(), []);
  ok(html1500.includes('6422a241…87755251'), '1500 row shows the first 25 Nov hash');
  ok(html1500.includes('bc3e0a83…ad2a9603'), '1500 row shows the second 25 Nov hash');
  ok(html1500.includes('Received 1 µCCD'), '1500 rows are receipts for that wallet');
  notOk(html1500.includes('fe610c16'), '1004 payments do not appear on the 1500 card');
  eq(page.walletActivityHtml([], liveWallet1004(), []), '<p style="font-size:12.5px;color:var(--text-secondary);margin:0;">No finalized payments recorded for this wallet yet.</p>', 'empty activity is an honest empty state');
});

test('33. archive rows stay labelled archive, never live payments', () => {
  const html = page.walletActivityHtml([], liveWallet1004(), ARCHIVE_ROWS);
  ok(html.includes('Historical archive — finality not confirmed'), 'archive section is labelled');
  ok(html.includes('b271dc8b…eddcfdbb'), 'archive row shows its real hash');
  ok(html.includes('11 Nov 2026'), 'archive row shows its real date');
  ok(html.includes('Archive'), 'archive rows carry the Archive label');
  ok(html.includes('Archive records are not counted as live payments.'), 'archive is excluded from live counts');
  notOk(html.includes('Finalized'), 'no Finalized label on archive-only activity');
});

test('34. wallet details start closed and keep every diagnostic field', () => {
  const gate = { paymentReady: true, paymentReason: 'delegate_authorized', permissionExpiryUnknown: true };
  const card = page.agentWalletCardHtml(liveWallet1004(), gate);
  ok(card.includes('<details class="wallet-details">'), 'details section present');
  notOk(card.includes('<details class="wallet-details" open'), 'details start closed');
  ok(card.includes('Wallet details'), 'details summary labelled');
  ok(card.includes(ADDR_1004), 'full account address inside details');
  ok(card.includes('FUNDING:</span> funded'), 'funding value kept');
  ok(card.includes('PROVISIONING:</span> not reported'), 'provisioning wording kept');
  ok(card.includes('RECOVERY:</span>'), 'recovery line kept');
  ok(card.includes('RECOVERY GUARANTEE:</span>'), 'recovery guarantee kept');
  ok(card.includes('DEPLOYMENT:</span>'), 'deployment line kept');
  ok(card.includes('PAYMENT READY'), 'payment decision follows the panel gate');
  ok(card.includes('CREATED:</span>'), 'created line kept');
  ok(card.includes('32VsMpTY…XdDU2E'), 'address row truncates as designed');
  ok(card.includes('data-copy-address="' + ADDR_1004 + '"'), 'copy button carries the full address');
  ok(card.includes('https://ccdexplorer.io/testnet/account/' + ADDR_1004), 'explorer link uses the full address');
  ok(card.includes('<a class="wallet-send-btn" href="#/agents/w_10d170ca7938666a2fcf26e4">'), 'Send opens the wallet detail send form');
  ok(card.includes('class="wallet-receive-btn"'), 'Receive button present');
  ok(card.includes('Concordium CCD'), 'Assets row names the asset');
  ok(card.includes('data-wallet-activity-for="w_10d170ca7938666a2fcf26e4"'), 'Activity mount present');
  const noGate = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(noGate.includes('NOT REPORTED'), 'no panel gate means NOT REPORTED, never not-ready');
});

test('35. all three render sites share the card and fill activity in place', () => {
  for (const name of ['loadAgentWallets', 'loadAgentsPage', 'showAgentWalletDetail']) {
    const fnSrc = extractFunctionSource(name);
    ok(fnSrc.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)'), name + ' renders the shared card');
    ok(fnSrc.includes('renderWalletListInto'), name + ' renders through the render-once gate');
    ok(fnSrc.includes('void fillWalletActivity('), name + ' fills activity in place');
    ok(fnSrc.includes('bindWalletCardActions'), name + ' binds card actions after a rebuild');
  }
  notOk(extractFunctionSource('loadAgentWallets').includes('mount.innerHTML = wallets.map'), 'wallet list no longer rebuilds from the map');
  notOk(extractFunctionSource('loadAgentsPage').includes('grid.innerHTML = wallets.map'), 'agents list no longer rebuilds from the map');
  const detail = extractFunctionSource('showAgentWalletDetail');
  ok(detail.includes('if (detailRebuilt)'), 'detail scrolls only on a rebuild');
  ok(detail.includes('panel.scrollIntoView'), 'detail still scrolls on a rebuild');
  const balances = extractFunctionSource('refreshLiveBalances');
  ok(balances.includes('data-live-balance-ccd-for'), 'balance refresh updates the hero CCD spans');
  ok(balances.includes("'Not available'"), 'balance refresh stays honest on failure');
  ok(balances.includes('spans.forEach((s) => { s.textContent = text; })'), 'balance refresh updates values in place');
});

test('36. wallet card styles: hero, orange Send, collapsible details, narrow action row', () => {
  const heroRule = cssRule('.wallet-hero-balance');
  ok(heroRule.includes('font-size: clamp(28px, 7vw, 40px)'), 'hero balance is large');
  const sendRule = cssRule('.wallet-send-btn');
  ok(sendRule.includes('background: #F97316'), 'Send is the orange call to action');
  ok(sendRule.includes('color: #FFFFFF'), 'Send text stays readable on orange');
  ok(cssRule('.wallet-details').includes('border: 1px solid var(--border-hairline)'), 'details section is a bordered panel');
  ok(cssRule('.wallet-details summary').includes('cursor: pointer'), 'details summary is clickable');
  const actionsRule = cssRule('.wallet-actions');
  ok(actionsRule.includes('grid-template-columns: 1fr 1fr'), 'actions sit side by side on wide cards');
  const narrow = html.slice(html.indexOf('@media (max-width: 480px)'));
  ok(narrow.includes('.wallet-actions'), 'actions collapse below 480px');
  ok(narrow.includes('grid-template-columns: 1fr'), 'actions stack to one column when narrow');
  ok(cssRule('.runtime-pipeline-bar').includes('grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))'), 'diagnostic bar still collapses by card width');
});

// ═══ runner ═════════════════════════════════════════════════════════════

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
console.log(`\nagent-a-website-page-consistency: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
