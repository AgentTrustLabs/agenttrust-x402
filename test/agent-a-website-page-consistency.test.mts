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
// Minimal document stub: createElement only, for the stale-note tests.
// The stub element carries dataset / className / textContent / remove;
// parents are built by the __staleProbe driver below.
const document = {
  createElement: function (tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      dataset: {},
      className: '',
      textContent: '',
      parentNode: null,
      nextSibling: null,
      remove: function () {
        const p = this.parentNode;
        if (p && Array.isArray(p.children)) {
          const i = p.children.indexOf(this);
          if (i >= 0) p.children.splice(i, 1);
        }
        this.parentNode = null;
      },
    };
    return el;
  },
};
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
    extractFunctionSource('checkoutLifecycleBadge'),
    extractFunctionSource('liveProofProgress'),
    extractFunctionSource('renderLiveProofProgress'),
    extractFunctionSource('formatBlockTimeWib'),
    extractFunctionSource('formatLiveTxTime'),
    extractFunctionSource('buildLiveTxTableHTML'),
    extractFunctionSource('liveTxTableSignature'),
    extractFunctionSource('readinessStateLabel'),
    extractFunctionSource('readinessDetailHtml'),
    extractFunctionSource('confirmedAccountAddress'),
    extractFunctionSource('fundedEvidence'),
    extractFunctionSource('createWalletStageSummary'),
    extractFunctionSource('noAccountProven'),
    extractFunctionSource('provisioningHtml'),
    extractFunctionSource('recoveryGuaranteeHtml'),
    extractFunctionSource('walletReadinessHtml'),
    extractFunctionSource('escapeHtml'),
    extractFunctionSource('formatMicroCcd'),
    extractFunctionSource('ccdscanTxUrl'),
    extractFunctionSource('errText'),
    extractFunctionSource('sessionBalanceAccount'),
    extractFunctionSource('fmtMicroCcd'),
    extractFunctionSource('fmtCcdBalance'),
    extractFunctionSource('shortAccountAddress'),
    extractFunctionSource('middleTruncate'),
    extractFunctionSource('walletCardSignature'),
    extractFunctionSource('walletListSignature'),
    extractFunctionSource('renderWalletListInto'),
    extractFunctionSource('walletActivityHtml'),
    extractFunctionSource('agentWalletCardHtml'),
    extractFunctionSource('auditEventsHtml'),
    extractFunctionSource('explorerAccountUrl'),
    extractFunctionSource('faucetUrlFor'),
    extractFunctionSource('shortKeyHex'),
    extractFunctionSource('fmtStaleTime'),
    extractFunctionSource('markBalanceSpanStale'),
    extractFunctionSource('clearBalanceSpanStale'),
    // Driver for the visible stale note: builds a fake parent + span
    // inside the vm (no host object crosses), marks it stale, reads
    // the inserted note back, then clears and checks it is gone.
    `function __staleProbe() {
      const parent = {
        children: [],
        insertBefore: function (child, ref) {
          child.parentNode = this;
          const i = ref ? this.children.indexOf(ref) : -1;
          if (i >= 0) {
            this.children.splice(i, 0, child);
            if (i > 0) this.children[i - 1].nextSibling = child;
            child.nextSibling = ref;
          } else {
            const last = this.children[this.children.length - 1];
            if (last) last.nextSibling = child;
            this.children.push(child);
            child.nextSibling = null;
          }
        },
      };
      const span = {
        textContent: '18,119.09 CCD',
        title: '',
        dataset: {},
        parentNode: parent,
        nextSibling: null,
        setAttribute: function (k, v) { this[k] = v; },
        removeAttribute: function (k) { delete this[k]; },
      };
      parent.children.push(span);
      markBalanceSpanStale(span, 'Not available — backend unreachable', 1796000000000);
      const note = parent.children.length > 1 ? parent.children[1] : null;
      const marked = {
        noteText: note ? note.textContent : null,
        noteClass: note ? note.className : null,
        spanTitle: span.title,
        spanStale: span.dataset.balanceStale,
      };
      clearBalanceSpanStale(span);
      marked.afterClearChildren = parent.children.length;
      marked.afterClearTitle = span.title;
      marked.afterClearStale = span.dataset.balanceStale === undefined;
      return marked;
    }`,
  ],
  exports: [
    'enrichLiveTxRows', 'shortAddr', 'formatLiveAmount', 'formatLiveFee',
    'formatLiveBlock', 'formatLiveNetwork', 'formatLiveEnergy',
    'liveRowStateBadge', 'checkoutLifecycleBadge', 'liveProofProgress', 'renderLiveProofProgress',
    'formatBlockTimeWib', 'formatLiveTxTime', 'buildLiveTxTableHTML',
    'liveTxTableSignature', 'readinessStateLabel', 'readinessDetailHtml',
    'confirmedAccountAddress', 'fundedEvidence', 'noAccountProven', 'provisioningHtml', 'recoveryGuaranteeHtml',
    'walletReadinessHtml', 'escapeHtml', 'formatMicroCcd', 'ccdscanTxUrl',
    'errText',
    'sessionBalanceAccount',
    'createWalletStageSummary', 'fmtMicroCcd', 'fmtCcdBalance', 'shortAccountAddress', 'middleTruncate', 'walletCardSignature',
    'walletListSignature', 'renderWalletListInto', 'walletActivityHtml',
    'agentWalletCardHtml', 'auditEventsHtml', 'explorerAccountUrl', 'faucetUrlFor', 'shortKeyHex',
    'fmtStaleTime', 'markBalanceSpanStale', 'clearBalanceSpanStale', '__staleProbe',
  ],
  data: { TESTNET_NETWORK_LABELS, READINESS_MISSING_PLAIN },
  free: ['apiJsonTimeout', 'liveTxDetailCache', 'document'],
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
  checkoutLifecycleBadge: (stage: unknown, reason?: unknown) => pageCallSync('checkoutLifecycleBadge', stage, reason ?? null).value as string,
  liveProofProgress: (p: unknown) => pageCallSync('liveProofProgress', p).value as { percent: number | null; label: string },
  renderLiveProofProgress: (p: unknown) => pageCallSync('renderLiveProofProgress', p).value as string,
  formatLiveTxTime: (updatedAt: unknown) => pageCallSync('formatLiveTxTime', updatedAt).value as string,
  formatBlockTimeWib: (v: unknown) => pageCallSync('formatBlockTimeWib', v).value as string,
  buildLiveTxTableHTML: (payments: unknown[]) => pageCallSync('buildLiveTxTableHTML', payments).value as string,
  liveTxTableSignature: (payments: unknown[]) => pageCallSync('liveTxTableSignature', payments).value as string,
  readinessStateLabel: (v: unknown) => pageCallSync('readinessStateLabel', v).value as string,
  readinessDetailHtml: (w: unknown) => pageCallSync('readinessDetailHtml', w).value as string,
  confirmedAccountAddress: (w: unknown) => pageCallSync('confirmedAccountAddress', w).value as string | null,
  fundedEvidence: (w: unknown) => pageCallSync('fundedEvidence', w).value as boolean,
  createWalletStageSummary: (w: unknown) => pageCallSync('createWalletStageSummary', w).value as string,
  noAccountProven: (w: unknown) => pageCallSync('noAccountProven', w).value as boolean,
  provisioningHtml: (w: unknown) => pageCallSync('provisioningHtml', w).value as string,
  recoveryGuaranteeHtml: (w: unknown) => pageCallSync('recoveryGuaranteeHtml', w).value as string,
  walletReadinessHtml: (w: unknown, gate?: unknown) => gate === undefined
    ? pageCallSync('walletReadinessHtml', w).value as string
    : pageCallSync('walletReadinessHtml', w, gate).value as string,
  sessionBalanceAccount: (ctx: unknown) => pageCallSync('sessionBalanceAccount', ctx).value as string | null,
  fmtCcdBalance: (ccd: unknown, micro: unknown) => pageCallSync('fmtCcdBalance', ccd, micro).value as string,
  shortAccountAddress: (addr: unknown) => pageCallSync('shortAccountAddress', addr).value as string,
  middleTruncate: (v: unknown, h?: unknown, t?: unknown) => pageCallSync('middleTruncate', v, h ?? 8, t ?? 8).value as string,
  walletCardSignature: (w: unknown, gate?: unknown) => pageCallSync('walletCardSignature', w, gate ?? null).value as string,
  walletListSignature: (wallets: unknown, gates?: unknown) => pageCallSync('walletListSignature', wallets, gates ?? {}).value as string,
  walletActivityHtml: (payments: unknown, wallet: unknown, archive?: unknown) => pageCallSync('walletActivityHtml', payments, wallet, archive ?? []).value as string,
  agentWalletCardHtml: (w: unknown, gate?: unknown, extra?: unknown, extraInside?: unknown) => pageCallSync('agentWalletCardHtml', w, gate ?? null, extra ?? '', extraInside ?? '').value as string,
  auditEventsHtml: (events: unknown) => pageCallSync('auditEventsHtml', events).value as string,
  staleProbe: () => pageCallSync('__staleProbe').value as Record<string, unknown>,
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
  ok(html.includes('connected owner account'), 'the session card names the connected owner account');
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
  // Re-pin (operator-ordered icon fix): the badges used to read
  // text-then-icon (EMPTY<svg, UNAVAILABLE<svg); they now read
  // icon-then-text like every other status badge, so the pin moves
  // with the order.
  ok(src.includes('badge-inconclusive"><svg'), 'empty badge carries its status icon first');
  ok(src.includes('</svg>EMPTY'), 'empty badge reads icon, then text');
  ok(src.includes('badge-failed"><svg'), 'error badge carries its status icon first');
  ok(src.includes('</svg>UNAVAILABLE'), 'error badge reads icon, then text');
  ok(src.includes("payments.filter(p => p.state === 'finalized')"), 'finalized counted from the list');
  ok(src.includes("payments.filter(p => p.state === 'outcome_unknown')"), 'outcome_unknown counted from the list');
  notOk(src.includes('data-target'), 'no hardcoded count-up targets in the stats loader');
  const dashStart = html.indexOf('id="page-dashboard"');
  const dashEnd = html.indexOf('id="page-providers"', dashStart);
  const dash = html.slice(dashStart, dashEnd);
  notOk(/stat-value">\d/.test(dash), 'no hardcoded stat values in the dashboard markup');
});


// ── My Agents: live wallet record without provisioning fields ────────────

test('25. live 1004 record: funded address confirmed, readiness not reported without a panel gate', () => {
  // The live GET /api/wallets record for agent 1004 (shape observed
  // 2026-12-04): accountAddress + funded + stored balance, and NO
  // provisioning / deploymentStatus / credentialIndex / threshold /
  // paymentReady / paymentReadinessMissing fields at all. Undefined
  // overrides drop those keys when the record crosses into the vm.
  const live = pageWallet({
    accountAddress: '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E',
    fundingStatus: 'funded',
    balanceMicroCcd: '18131047160',
    provisioning: undefined, deploymentStatus: undefined,
    credentialIndex: undefined, threshold: undefined,
    paymentReady: undefined, paymentReadinessMissing: undefined,
    paymentReadiness: undefined, recoveryCredentialStatus: undefined,
  });
  eq(page.confirmedAccountAddress(live), '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E', 'funded record address is the confirmed account');
  notOk(page.noAccountProven(live), 'absent provisioning state proves no absence');
  ok(page.provisioningHtml(live).includes('not reported'), 'provisioning line says not reported');
  const out = page.walletReadinessHtml(live);
  ok(out.includes('<span class="badge-inconclusive">NOT REPORTED</span>'), 'absent verdict reads NOT REPORTED');
  notOk(out.includes('<span class="badge-inconclusive">NOT PAYMENT READY</span>'), 'no false not-ready badge');
  const ready = page.walletReadinessHtml(live, { paymentReady: true, paymentReason: 'ready_expiry_unreported', permissionExpiryUnknown: true });
  ok(ready.includes('<span class="badge-live">PAYMENT READY</span>'), 'panel-ready gate shows PAYMENT READY on the card');
  notOk(ready.includes('NOT PAYMENT READY'), 'no contradicting verdict');
});

test('26. card templates never claim no account from absent provisioning data', () => {
  // ACCOUNT lines: confirmed address, else proven-absence wording,
  // else the honest reported wording.
  eq(html.split("noAccountProven(w) ? 'No confirmed on-chain account yet' : 'No confirmed on-chain account reported'").length - 1, 2, 'two proven-absence wordings in the shared card (ACCOUNT line + address row)');
  // Agents-list pending paragraph only when no account is proven.
  const cardSrc = extractFunctionSource('agentWalletCardHtml');
  ok(extractFunctionSource('loadAgentsPage').includes('!confirmedAddress && noAccountProven(w)'), 'agents-list pending paragraph gated on proven absence');
  ok(html.includes('No confirmed on-chain account reported — the API did not report a provisioning state, so account existence is not established from this record.'), 'agents-list honest fallback present');
  // Wallet-page funding paragraph: same gate.
  ok(cardSrc.includes('noAccountProven(w)'), 'shared card receive panel gated on proven absence');
  ok(html.includes('No confirmed on-chain account reported — the API did not report a provisioning state, so funding readiness is not established from this record.'), 'wallet-page honest fallback present');
  // Readiness renders take the panel gate.
  eq(html.split('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)').length - 1, 2, 'two render sites use the shared card with the panel gate (wallet list + detail; the agents list renders compact rows instead)');
  ok(cardSrc.includes('walletReadinessHtml(w, panelGate)'), 'shared card renders readiness from the panel gate once');
  // The panel refreshes the lists after the gates resolve.
  const panel = extractFunctionSource('renderIdentityPanel');
  ok(panel.includes('void loadAgentWallets()'), 'panel refreshes the wallet list');
  ok(panel.includes('void loadAgentsPage()'), 'panel refreshes the agents list');
  // Provisioning-flow messages for a genuinely new wallet keep the
  // pending wording (that path is genuinely correct), and each of the
  // three outcomes appends the per-stage summary after it.
  eq(html.split("No confirmed on-chain account yet — credential deployment pending.') + createWalletStageSummary(w));").length - 1, 3, 'three provision-flow messages keep the pending wording and append the stage summary');
});

test('27. x402 pre-check refuses on an unconfirmed account without claiming none exists', () => {
  ok(html.includes('has no confirmed on-chain account (status: '), 'pre-check names confirmation, not existence');
  notOk(html.includes('has no on-chain account yet (status: '), 'old existence claim gone');
  ok(html.includes('until its Concordium account is confirmed. No payment attempted.'), 'pre-check states the confirmation requirement');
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
const __calls = {};
const document = {
  querySelectorAll: function (sel) {
    const key = String(sel);
    for (const id of (__state.spanWallets || [])) {
      for (const attr of ['data-live-balance-for', 'data-live-balance-ccd-for']) {
        const k = '[' + attr + '="' + id + '"]';
        if (!__spans[k]) __spans[k] = [{ textContent: '', title: '', dataset: {}, setAttribute: function (a, v) { this[a] = v; }, removeAttribute: function (a) { delete this[a]; } }];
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
  __calls[id] = (__calls[id] || 0) + 1;
  let entry = (__state.balanceTable || {})[id];
  if (Array.isArray(entry)) entry = entry[Math.min(__calls[id] - 1, entry.length - 1)];
  if (entry === null || entry === undefined) return { status: 500, body: null };
  if (entry.__error === true) throw new Error(entry.message || 'api_unreachable');
  return entry;
}
// The vm's wall-clock deadline is 5 s and its timer never fires, so
// the retry backoff below runs on an immediate timer here: the retry
// COUNT and the final text are what this harness asserts, not the
// delay (the browser uses the real setTimeout; the schedule is
// asserted from source in test 38). Assignment, not a declaration:
// the vm already provides a global setTimeout.
setTimeout = function (fn) { fn(); return 0; };
function __snapshot() {
  const out = {};
  const titles = {};
  const stale = {};
  for (const id of (__state.spanWallets || [])) {
    for (const attr of ['data-live-balance-for', 'data-live-balance-ccd-for']) {
      const k = '[' + attr + '="' + id + '"]';
      out[k] = (__spans[k] || []).map(s => s.textContent);
      titles[k] = (__spans[k] || []).map(s => s.title || '');
      stale[k] = (__spans[k] || []).map(s => !!(s.dataset && s.dataset.balanceStale === '1'));
    }
  }
  return { spans: out, titles: titles, stale: stale, calls: __calls };
}
`,
      extractFunctionSource('fmtMicroCcd'),
      extractFunctionSource('fmtCcdBalance'),
      'const BALANCE_FRESH_MS = 60000;',
      'const lastGoodBalanceAt = {};',
      extractFunctionSource('fmtStaleTime'),
      extractFunctionSource('balanceSpanHasGoodValue'),
      extractFunctionSource('markBalanceSpanStale'),
      extractFunctionSource('clearBalanceSpanStale'),
      ('async ' + extractFunctionSource('refreshLiveBalances')),
    ],
    exports: ['refreshLiveBalances'],
    data: {},
    free: ['document', 'CSS', 'apiJsonTimeout', 'walletApiJson', 'fmtMicroCcd', 'fmtCcdBalance', 'BALANCE_FRESH_MS', 'lastGoodBalanceAt', 'fmtStaleTime', 'balanceSpanHasGoodValue', 'markBalanceSpanStale', 'clearBalanceSpanStale'],
  });
  const run = async (wallets: unknown[], balanceTable: Record<string, unknown>, spanWallets: string[], options?: { force?: boolean }) => {
    session.setState({ balanceTable, spanWallets });
    await session.callAsync('refreshLiveBalances', options === undefined ? [wallets] : [wallets, options]);
    const snap = session.snapshot() as { spans: Record<string, string[]>; titles: Record<string, string[]>; stale: Record<string, boolean[]>; calls: Record<string, number> };
    return snap;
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

test('31. hero balance formats the live read; a failure names its cause only before any good value, and preserves the last good value after one', async () => {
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
  const okSnap = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(okSnap.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'live read fills the hero CCD span');
  eq(okSnap.spans['[data-live-balance-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119,091,738 µCCD (18119.091738 CCD)', 'live read fills the legacy span');
  eq(okSnap.calls['w_10d170ca7938666a2fcf26e4'], 1, 'a good read is not retried');
  // A failed re-read after a good value never overwrites it — the
  // number stays, the reason rides on the span as a stale marker.
  // (The freshness skip would also spare this fetch; force it so
  // the preserve path itself is exercised.)
  const badSnap = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 503, body: null } }, ['w_10d170ca7938666a2fcf26e4'], { force: true });
  eq(badSnap.calls['w_10d170ca7938666a2fcf26e4'], 5, 'a forced re-read fetches again (4 attempts on a retryable 503)');
  eq(badSnap.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'a failed re-read keeps the last good hero value');
  eq(badSnap.spans['[data-live-balance-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119,091,738 µCCD (18119.091738 CCD)', 'a failed re-read keeps the last good legacy value');
  ok(badSnap.titles['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0].includes('Not available — balance read failed (HTTP 503)'), 'the failure reason rides on the hero span title');
  ok(badSnap.titles['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0].includes('showing last good balance'), 'the title says the shown value is the last good one');
  eq(badSnap.stale['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], true, 'the hero span is marked stale after a failed re-read');
  // A later good read clears the marker and keeps the live value.
  const goodAgain = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } } }, ['w_10d170ca7938666a2fcf26e4'], { force: true });
  eq(goodAgain.stale['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], false, 'a good read clears the stale marker');
  eq(goodAgain.titles['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '', 'a good read clears the stale title');
  // Control: with no good value yet, the same failure still names
  // its cause in the span, exactly as before.
  const fresh = makeBalanceHarness();
  const freshBad = await fresh.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 503, body: null } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(freshBad.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], 'Not available — balance read failed (HTTP 503)', 'a failed first read still names the HTTP failure in the hero');
  eq(freshBad.spans['[data-live-balance-for="w_10d170ca7938666a2fcf26e4"]'][0], 'Not available — balance read failed (HTTP 503)', 'a failed first read still names the HTTP failure in the legacy span');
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
  ok(card.includes('Advanced / Security'), 'details summary labelled Advanced / Security');
  notOk(card.includes('Wallet details'), 'the old Wallet details label is gone');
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

test('35. wallet list and detail share the card; the agents list renders compact rows', () => {
  for (const name of ['loadAgentWallets', 'showAgentWalletDetail']) {
    const fnSrc = extractFunctionSource(name);
    ok(fnSrc.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)'), name + ' renders the shared card');
    ok(fnSrc.includes('renderWalletListInto'), name + ' renders through the render-once gate');
    ok(fnSrc.includes('void fillWalletActivity('), name + ' fills activity in place');
    ok(fnSrc.includes('bindWalletCardActions'), name + ' binds card actions after a rebuild');
  }
  // The agents list renders compact rows instead of the full wallet card:
  // no Send/Receive/Assets/Activity there; each row links to the Wallet page.
  const agentsSrc = extractFunctionSource('loadAgentsPage');
  notOk(agentsSrc.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId)'), 'loadAgentsPage does not render the shared card');
  ok(agentsSrc.includes('renderWalletListInto'), 'loadAgentsPage renders through the render-once gate');
  ok(agentsSrc.includes('agentCompactRowHtml'), 'loadAgentsPage renders compact agent rows');
  notOk(agentsSrc.includes('void fillWalletActivity('), 'loadAgentsPage does not fill activity');
  ok(extractFunctionSource('agentCompactRowHtml').includes("href=\"#/wallet/' + escapeHtml(walletId) + '\""), 'compact row links to the Wallet page with that agent selected');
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

test('37. balance, wallet list and wallet detail reads require the pairing session (PR1)', async () => {
  // Owner-scoped server-side now: the three reads go through the
  // session helper (walletApiJson) and the server refuses without a
  // live bearer. The harness stubs walletApiJson with the same table
  // apiJsonTimeout used to serve.
  const balances = extractFunctionSource('refreshLiveBalances');
  ok(balances.includes("walletApiJson('/api/wallet/balance?walletId="), 'balance read uses the session helper');
  notOk(balances.includes("apiJsonTimeout('/api/wallet/balance?walletId="), 'balance read no longer uses the session-free helper');
  const wallets = extractFunctionSource('fetchOwnerWallets');
  ok(wallets.includes("walletApiJson('/api/wallets?owner="), 'wallet list read uses the session helper');
  notOk(wallets.includes("apiJsonTimeout('/api/wallets?owner="), 'wallet list read no longer uses the session-free helper');
  const one = extractFunctionSource('fetchAgentWallet');
  ok(one.includes("walletApiJson('/api/wallet?walletId="), 'single wallet read uses the session helper');
  notOk(one.includes("apiJsonTimeout('/api/wallet?walletId="), 'single wallet read no longer uses the session-free helper');
  // The session helper itself is still reserved for the reads that
  // genuinely need a session (A2A task history).
  const a2a = extractFunctionSource('a2aSessionFetch');
  ok(a2a.includes('walletApiJson'), 'A2A task-history reads still use the session helper');
  // Routing: the session-free helper routes /api/wallet/balance,
  // /api/wallets and /api/wallet to the pairing service same-origin.
  const routing = readFileSync(join(root, 'web', 'api-routing.mjs'), 'utf8');
  ok(routing.includes("['/api/wallet', 'pairing']"), '/api/wallet routes to pairing');
  ok(routing.includes("['/api/wallets', 'pairing']"), '/api/wallets routes to pairing');
  // Live proof in the harness: no session stub at all, hero fills.
  const h = makeBalanceHarness();
  const snap = await h.run([{ walletId: 'w_10d170ca7938666a2fcf26e4' }], { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(snap.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'hero fills with no session anywhere in the harness');
});

test('38. a transient balance failure is retried, then fills the hero', async () => {
  const h = makeBalanceHarness();
  const walletArg = [{ walletId: 'w_10d170ca7938666a2fcf26e4' }];
  const flaky = [
    { __error: true, message: 'api_unreachable' },
    { __error: true, message: 'request_timeout' },
    { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } },
  ];
  const snap = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': flaky }, ['w_10d170ca7938666a2fcf26e4']);
  eq(snap.calls['w_10d170ca7938666a2fcf26e4'], 3, 'two transient failures then a success take 3 attempts');
  eq(snap.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'retried read fills the hero');
  // The backoff schedule itself (500 / 1000 / 2000 ms) is asserted
  // from source: the harness timer fires at once, so the test cannot
  // observe the delay, only the attempts.
  ok(extractFunctionSource('refreshLiveBalances').includes('500 * (attempt + 1)'), 'retries back off 500 / 1000 / 2000 ms');
  // A definitive failure is not retried: a 404 wallet is one attempt.
  const h2 = makeBalanceHarness();
  const gone = await h2.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 404, body: { ok: false, error: 'wallet_not_found' } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(gone.calls['w_10d170ca7938666a2fcf26e4'], 1, 'a 404 is definitive, no retry');
  eq(gone.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], 'Not available — balance read failed (HTTP 404)', 'a 404 names itself');
});

test('39. balance failure reasons are told apart in the hero', async () => {
  const h = makeBalanceHarness();
  const walletArg = [{ walletId: 'w_10d170ca7938666a2fcf26e4' }];
  const hero = (snap: { spans: Record<string, string[]> }) => snap.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0];
  const down = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { __error: true, message: 'api_unreachable' } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(hero(down), 'Not available — backend unreachable', 'unreachable backend says so');
  const slow = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { __error: true, message: 'request_timeout' } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(hero(slow), 'Not available — request timed out', 'a timeout says so');
  const node = await h.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 502, body: { ok: false, error: 'node_unavailable' } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(hero(node), 'Not available — Concordium node unavailable', 'a down node says so');
  const hNoAccount = makeBalanceHarness();
  const noAccount = await hNoAccount.run(walletArg, { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: false, reason: 'account_not_found', balanceMicroCcd: null, balanceCcd: null } } }, ['w_10d170ca7938666a2fcf26e4']);
  eq(hero(noAccount), 'Not available', 'a wallet with no on-chain account stays plain Not available');
  eq(noAccount.calls['w_10d170ca7938666a2fcf26e4'], 1, 'a no-account answer is definitive, no retry');
});

test('40. the hero carries a manual balance refresh that re-runs the live read in place', () => {
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(card.includes('class="btn-sm-ghost wallet-balance-refresh-btn"'), 'hero has a Refresh balance button');
  ok(card.includes('data-refresh-balance-for="w_10d170ca7938666a2fcf26e4"'), 'refresh button names its wallet');
  ok(card.includes('>Refresh balance</button>'), 'refresh button is labelled');
  const bind = extractFunctionSource('bindWalletCardActions');
  ok(bind.includes("'.wallet-balance-refresh-btn'"), 'card actions bind the refresh button');
  ok(bind.includes('refreshOneLiveBalance'), 'refresh button re-runs the live balance read');
  ok(bind.includes('btn.dataset.refreshBalanceFor'), 'refresh button reads its wallet from the button');
  const one = extractFunctionSource('refreshOneLiveBalance');
  ok(one.includes('refreshLiveBalances([{ walletId }], { force: true })'), 'manual refresh reuses the same in-place balance refresh, forced');
  ok(one.includes("'Refreshing…'"), 'manual refresh shows it is working');
  // Re-pin (operator-ordered icon fix): the old pin asserted
  // `btn.textContent = 'Refreshing…'` and no innerHTML at all — but
  // a textContent write wipes the button's refresh svg, so the
  // button stayed icon-less until the card re-rendered. The refresh
  // state now swaps through innerHTML with the icon kept, and the
  // original icon + label are restored after the read; the card
  // itself is still never rebuilt (only the button's own markup).
  ok(one.includes('iconHtml'), 'manual refresh keeps the button icon while working');
  ok(one.includes('btn.innerHTML = prevHtml'), 'the button restores its original icon + label after the read');
  notOk(one.includes('btn.textContent'), 'manual refresh never wipes the button children with textContent');
});

// loadAgentWallets in the vm, with the page's document and wallet
// reads stubbed: the mount / status / badge elements persist across
// calls exactly as they do on the page, so a second refresh with the
// same data must leave the status text and the mount untouched. The
// card HTML itself is stubbed (its content is covered by tests 31/34);
// what is asserted here is the status line and the mount.
function makeWalletListHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
let latestAgentIdentities = null;
let latestIdentityGates = null;
let __fetchCalls = 0;
let __bindCalls = 0;
const __elements = {
  'agent-wallets-mount': { innerHTML: '', dataset: {} },
  'agent-wallets-status': { textContent: 'Loading agent wallets…' },
  'agent-wallets-badge': { textContent: 'LOADING', className: 'badge-inconclusive' },
};
const document = {
  getElementById: function (id) { return __elements[id] || null; },
};
function ownerIdentity() {
  return { state: 'session-active', account: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', agentId: '1004', session: null };
}
async function fetchOwnerWallets() {
  __fetchCalls++;
  const w = __state.wallets;
  if (!Array.isArray(w)) throw new Error('wallets_malformed');
  return w;
}
// Session-free list helpers, stubbed: this harness always runs with
// a session-active owner, so the public branch never executes — the
// stubs exist only so the sandbox allowlists the names the loader
// references.
async function fetchPublicOwner() {
  return null;
}
async function fetchWalletsForOwner() {
  throw new Error('wallets_not_connected');
}
function agentWalletCardHtml() { return '<div class="agent-runtime-card">CARD</div>'; }
function walletListRowHtml() { return '<div class="agent-compact-row">ROW</div>'; }
function panelPaymentGateFor() { return null; }
function bindWalletCardActions() { __bindCalls++; }
async function refreshLiveBalances() {}
async function fillWalletActivity() {}
function __snapshot() {
  return {
    mount: __elements['agent-wallets-mount'].innerHTML,
    status: __elements['agent-wallets-status'].textContent,
    badge: __elements['agent-wallets-badge'].textContent,
    fetchCalls: __fetchCalls,
    bindCalls: __bindCalls,
  };
}
`,
      extractFunctionSource('errText'),
      extractFunctionSource('escapeHtml'),
      extractFunctionSource('walletCardSignature'),
      extractFunctionSource('walletListSignature'),
      extractFunctionSource('renderWalletListInto'),
      extractFunctionSource('setBadgeText'),
      extractFunctionSource('walletSelectionIdFromHash'),
      extractFunctionSource('setWalletHeroContextRows'),
      ('async ' + extractFunctionSource('loadAgentWallets')),
    ],
    exports: ['loadAgentWallets'],
    data: {},
    free: ['document', 'ownerIdentity', 'fetchOwnerWallets', 'fetchPublicOwner', 'fetchWalletsForOwner', 'agentWalletCardHtml', 'walletListRowHtml', 'panelPaymentGateFor', 'bindWalletCardActions', 'refreshLiveBalances', 'fillWalletActivity', 'errText', 'escapeHtml', 'walletCardSignature', 'walletListSignature', 'renderWalletListInto', 'setBadgeText', 'walletSelectionIdFromHash', 'setWalletHeroContextRows', 'latestAgentIdentities', 'latestIdentityGates'],
  });
  const run = async (wallets: unknown[]) => {
    session.setState({ wallets });
    // The harness drives the selected-agent view: the wallet id of
    // the fixture wallet selects its card.
    await session.callAsync('loadAgentWallets', [false, 'w_10d170ca7938666a2fcf26e4']);
    const snap = session.snapshot() as { mount: string; status: string; badge: string; fetchCalls: number; bindCalls: number };
    return snap;
  };
  return { run };
}

test('41. a second wallet-list refresh does not move the cards', async () => {
  // The status line sits directly above the cards: the old code reset
  // it to the 1-line 'Loading…' text on EVERY refresh, collapsing its
  // height so the cards jumped up, then back down when the long
  // success text returned. The loading text now shows only on the
  // first load (mount still empty); a refresh keeps the current text
  // until the new data arrives, and the success text is written only
  // when it actually changed.
  const src = extractFunctionSource('loadAgentWallets');
  ok(src.includes("if (statusEl && mount.innerHTML === '') statusEl.textContent = 'Loading agent wallets…';"), 'loading text only when the mount is still empty');
  ok(src.includes('if (statusEl.textContent !== loadedText) statusEl.textContent = loadedText;'), 'success text written only when it changed');
  const agentsSrc = extractFunctionSource('loadAgentsPage');
  ok(agentsSrc.includes("if (statusEl && grid.innerHTML === '') statusEl.textContent = 'Loading your agents…';"), 'agents list has the same first-load-only rule');
  ok(agentsSrc.includes('if (statusEl.textContent !== loadedText) statusEl.textContent = loadedText;'), 'agents success text written only when it changed');
  ok(html.includes('min-height: 57px;'), 'status lines reserve their loaded height');
  const narrow = html.slice(html.indexOf('@media (max-width: 480px)'));
  ok(narrow.includes('min-height: 95px;'), 'status lines reserve the 5-line phone height under 480px');
  const h = makeWalletListHarness();
  const wallets = [liveWallet1004()];
  const first = await h.run(wallets);
  ok(first.status.startsWith('Agent #1004 wallet for owner '), 'first load writes the long success text');
  eq(first.mount, '<div style="margin-bottom:10px;"><a href="#/wallet" class="btn-sm-ghost">← All agent wallets</a></div><div class="agent-runtime-card">CARD</div>', 'first load renders the selected card with its back link');
  eq(first.fetchCalls, 1, 'first load fetches once');
  eq(first.bindCalls, 1, 'first load binds the card actions');
  const second = await h.run(wallets);
  eq(second.status, first.status, 'second refresh leaves the status text untouched');
  eq(second.mount, first.mount, 'second refresh leaves the mount untouched');
  eq(second.fetchCalls, 2, 'second refresh still refetches');
  eq(second.bindCalls, 1, 'second refresh does not rebind (same signature, no rebuild)');
});

test('42. a second balance refresh inside the freshness window does not re-fetch; explicit refreshes always do', async () => {
  ok(html.includes('const BALANCE_FRESH_MS = 60000;'), 'a good read stays fresh for 60 s');
  const h = makeBalanceHarness();
  const walletArg = [{ walletId: 'w_10d170ca7938666a2fcf26e4' }];
  const table = { 'w_10d170ca7938666a2fcf26e4': { status: 200, body: { ok: true, available: true, balanceMicroCcd: '18119091738', balanceCcd: '18119.091738' } } };
  const first = await h.run(walletArg, table, ['w_10d170ca7938666a2fcf26e4']);
  eq(first.calls['w_10d170ca7938666a2fcf26e4'], 1, 'first refresh reads once');
  const second = await h.run(walletArg, table, ['w_10d170ca7938666a2fcf26e4']);
  eq(second.calls['w_10d170ca7938666a2fcf26e4'], 1, 'second refresh inside the window does not re-fetch');
  eq(second.spans['[data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4"]'][0], '18,119.09 CCD', 'the skipped refresh leaves the good value untouched');
  const forced = await h.run(walletArg, table, ['w_10d170ca7938666a2fcf26e4'], { force: true });
  eq(forced.calls['w_10d170ca7938666a2fcf26e4'], 2, 'an explicit refresh re-reads even inside the window');
  // Routing: only the explicit paths force. Route entry, the
  // identity-panel resolve, and the Agents/detail loaders call
  // without force; the Refresh ↻ button and the settled checkout do.
  const wallets = extractFunctionSource('loadAgentWallets');
  ok(wallets.includes('void refreshLiveBalances(wallets, { force: !!forceRefresh });'), 'the wallet list refreshes balances with the caller force flag');
  ok(html.includes("addEventListener('click', () => loadAgentWallets(true))"), 'Refresh ↻ forces the re-read');
  const checkout = extractFunctionSource('runAgentCheckout');
  ok(checkout.includes('void loadAgentWallets(true);'), 'a settled checkout forces the re-read');
  notOk(checkout.includes('void refreshLiveBalances([wallet]);'), 'a settled checkout no longer fires a second, duplicate balance read');
  ok(extractFunctionSource('loadAgentsPage').includes('void refreshLiveBalances(wallets);'), 'the Agents list refreshes balances without force');
  ok(extractFunctionSource('showAgentWalletDetail').includes('void refreshLiveBalances([w]);'), 'the wallet detail refreshes balances without force');
});

// fillWalletActivity in the vm, with the payments read and the
// activity renderer stubbed: the mounts persist across calls exactly
// as they do on the page, so a failed read after a good render must
// leave the mounted rows untouched. The renderer itself is covered
// by tests 32/33; what is asserted here is the preserve rule.
function makeActivityHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
const __mounts = {};
const document = {
  querySelectorAll: function (sel) {
    const m = String(sel).match(/data-wallet-activity-for="([^"]+)"/);
    const id = m ? m[1] : String(sel);
    if (!__mounts[id]) __mounts[id] = { innerHTML: 'Loading payment activity…', dataset: {}, title: '' };
    return [__mounts[id]];
  },
};
const CSS = { escape: function (s) { return String(s); } };
async function fetchPaymentList() {
  if (__state.fail) throw new Error(__state.failMessage || 'api_unreachable');
  return __state.payments || [];
}
function walletActivityHtml() { return '<div class="wallet-activity-row">GOOD ACTIVITY</div>'; }
function errText(err) { return err && err.message ? String(err.message) : 'unknown error'; }
function escapeHtml(s) { return String(s); }
function __snapshot() {
  const out = {};
  for (const id of Object.keys(__mounts)) out[id] = { html: __mounts[id].innerHTML, loaded: __mounts[id].dataset.activityLoaded || '', title: __mounts[id].title || '' };
  return { mounts: out };
}
`,
      ('async ' + extractFunctionSource('fillWalletActivity')),
    ],
    exports: ['fillWalletActivity'],
    data: {},
    free: ['document', 'CSS', 'fetchPaymentList', 'walletActivityHtml', 'errText', 'escapeHtml', 'realTransactionsData'],
  });
  const run = async (wallets: unknown[], fail: boolean, failMessage?: string) => {
    session.setState({ fail, failMessage: failMessage || '', payments: [] });
    await session.callAsync('fillWalletActivity', [wallets]);
    const snap = session.snapshot() as { mounts: Record<string, { html: string; loaded: string; title: string }> };
    return snap;
  };
  return { run };
}

test('43. a failed activity read preserves the last good activity', async () => {
  const h = makeActivityHarness();
  const walletArg = [{ walletId: 'w_10d170ca7938666a2fcf26e4' }];
  const first = await h.run(walletArg, false);
  eq(first.mounts['w_10d170ca7938666a2fcf26e4'].html, '<div class="wallet-activity-row">GOOD ACTIVITY</div>', 'a good read fills the mount');
  eq(first.mounts['w_10d170ca7938666a2fcf26e4'].loaded, '1', 'a good read marks the mount loaded');
  const failed = await h.run(walletArg, true, 'api_unreachable');
  eq(failed.mounts['w_10d170ca7938666a2fcf26e4'].html, '<div class="wallet-activity-row">GOOD ACTIVITY</div>', 'a failed read keeps the last good activity');
  ok(failed.mounts['w_10d170ca7938666a2fcf26e4'].title.includes('api_unreachable'), 'the failure reason rides on the mount title');
  ok(failed.mounts['w_10d170ca7938666a2fcf26e4'].title.includes('retained'), 'the title says the shown activity is retained');
  // Control: with no good content yet, the same failure writes the
  // honest unavailable state.
  const fresh = makeActivityHarness();
  const freshBad = await fresh.run(walletArg, true, 'api_unreachable');
  ok(freshBad.mounts['w_10d170ca7938666a2fcf26e4'].html.includes('Payment activity unavailable'), 'a failed first read still says activity is unavailable');
  ok(freshBad.mounts['w_10d170ca7938666a2fcf26e4'].html.includes('No activity shown'), 'a failed first read shows no rows');
});

// setLivePaymentStatus in the vm, with the summary text tracked by a
// setter so repeated writes are countable: the same message twice
// must write once.
function makePaymentStatusHarness() {
  const session = new CapabilityFreeSession({
    sources: [
      `
let lastLivePaymentSummary = '5 returned records · 1 finalized with evidence · 0 unknown outcomes. Counts apply to the returned list, not all-time activity.';
let __writes = 0;
const __summary = {
  _text: '',
  set textContent(v) { this._text = String(v); __writes++; },
  get textContent() { return this._text; },
};
const __count = { title: '' };
const document = {
  getElementById: function (id) {
    if (id === 'live-payment-summary') return __summary;
    if (id === 'live-tx-count') return __count;
    return null;
  },
};
function __snapshot() { return { writes: __writes, text: __summary.textContent }; }
`,
      extractFunctionSource('setLivePaymentStatus'),
    ],
    exports: ['setLivePaymentStatus'],
    data: {},
    free: ['document', 'lastLivePaymentSummary'],
  });
  const run = async (message: string) => {
    await session.callAsync('setLivePaymentStatus', [message]);
    const snap = session.snapshot() as { writes: number; text: string };
    return snap;
  };
  return { run };
}

test('44. status line and hero are stable: no rewrite when the data is the same', async () => {
  // Hero slot: one line, always — the placeholder is one line and
  // the filled value is one line, so the slot cannot change height
  // between loading and loaded.
  const heroRule = cssRule('.wallet-hero-balance');
  ok(heroRule.includes('min-height: 1.15em;'), 'hero balance reserves exactly one line');
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(card.includes('<div class="wallet-hero-balance"><span data-live-balance-ccd-for="w_10d170ca7938666a2fcf26e4">Loading…</span></div>'), 'hero placeholder is one line');
  // Badge slot: the widest badge text is reserved from first paint.
  ok(cssRule('#agent-wallets-badge').includes('min-width: 126px;'), 'wallet badge reserves its widest text');
  // Activity slot: one row is reserved.
  ok(cssRule('[data-wallet-activity-for]').includes('min-height: 46px;'), 'activity mount reserves one row');
  // Payment summary: the 30 s refresh publishes the same success
  // text for an unchanged payload as the full render, and the
  // status writer skips an identical write — so an unchanged
  // refresh performs no DOM write on the summary at all.
  const loader = extractFunctionSource('loadLiveTxTable');
  ok(loader.includes("setLivePaymentStatus('API response received. Counts describe the displayed list, not an all-time total.');"), 'the unchanged shortcut publishes the same success text as the full render');
  const status = extractFunctionSource('setLivePaymentStatus');
  ok(status.includes('if (summary && summary.textContent !== next) summary.textContent = next;'), 'the status is written only when it changed');
  // Behavioural probe: the same message twice writes once.
  const h = makePaymentStatusHarness();
  const first = await h.run('API response received. Counts describe the displayed list, not an all-time total.');
  eq(first.writes, 1, 'first status write lands');
  const second = await h.run('API response received. Counts describe the displayed list, not an all-time total.');
  eq(second.writes, 1, 'the same status again writes nothing');
  const changed = await h.run('STALE — refresh failed: network unavailable. Last displayed records and counts are retained.');
  eq(changed.writes, 2, 'a different status still writes');
});


// ── UI/layout refactor (2026-12-05): compact banners, truncate + copy,
//    mobile top bar + drawer, compact footer — no functional change ────────

test('45. unconfigured API: one short banner + Settings CTA, long cause behind Details', () => {
  eq(errText(new Error('service_not_configured:Resource')), 'The Resource API is not configured.', 'errText is one short line');
  notOk(errText(new Error('service_not_configured:Resource')).includes('no base URL is set'), 'short line carries no long cause');
  // The long sentence survives only behind a closed Details toggle.
  eq(html.split('No base URL is set for the ').length - 1, 1, 'one long-cause sentence remains, in the registry Details');
  ok(html.includes('No A2A API base URL is configured in this website build, so no request was made.'), 'A2A Details keeps its long cause');
  ok(html.includes('<details class="at-api-details">'), 'long causes sit behind Details');
  ok(html.includes('Configure in Settings'), 'registry banner links to Settings');
  ok(html.includes('Open Settings'), 'A2A banner links to Settings');
  ok(html.includes('id="settings-card-api-config"'), 'Settings explains the API configuration');
  ok(html.includes('AGENTTRUST_RESOURCE_API_BASE_URL'), 'Settings names the build-time variable');
  const a2a = html.slice(html.indexOf('id="a2a-state-panel"'), html.indexOf('id="a2a-card-panel"'));
  ok(a2a.includes('The A2A API is not configured'), 'A2A panel leads with the short line');
});

test('46. long identifiers middle-truncate with the full value on Copy', () => {
  eq(page.middleTruncate('a'.repeat(64), 8, 8), 'aaaaaaaa…aaaaaaaa', '64-hex truncates to 8…8');
  eq(page.middleTruncate('short', 8, 8), 'short', 'short values pass through');
  eq(page.middleTruncate(ADDR_1004, 8, 6), ADDR_1004.slice(0, 8) + '…' + ADDR_1004.slice(-6), 'address truncates to 8…6');
  eq(page.shortAccountAddress(ADDR_1004), ADDR_1004.slice(0, 8) + '…' + ADDR_1004.slice(-6), 'wallet short address unchanged');
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(card.includes('data-copy-address="' + ADDR_1004 + '"'), 'copy button carries the full address');
  ok(card.includes('title="' + ADDR_1004 + '"'), 'truncated address shows the full value on hover');
  const table = page.buildLiveTxTableHTML([paymentRow()]);
  ok(table.includes('class="tx-copy-btn"'), 'live table has a copy button');
  ok(table.includes('data-copy="' + TX_1004_A + '"'), 'copy button carries the full tx hash');
  ok(table.includes('title="' + TX_1004_A + '"'), 'truncated hash shows the full value on hover');
});

test('47. wide tables scroll inside their wrapper and never force page overflow', () => {
  const wrap = cssRule('.tx-table-wrap');
  ok(wrap.includes('overflow-x: auto'), 'table wrapper scrolls horizontally');
  for (const mount of ['dashboard-tx-table-mount', 'wallet-tx-table-mount', 'transactions-page-table-mount', 'page-providers-ranked-list', 'discover-router-table-mount', 'a2a-tasks-list']) {
    ok(html.includes('class="tx-table-wrap" id="' + mount + '"'), mount + ' is wrapped');
  }
  ok(page.buildLiveTxTableHTML([paymentRow()]).includes('<table class="tx-table">'), 'live builder still emits the table');
  const td = cssRule('.tx-table td');
  ok(td.includes('font-family: var(--font-sans)'), 'table narrative is sans-serif');
  ok(td.includes('min-width: 0'), 'table cells may shrink');
  ok(html.includes('.tx-table td code,'), 'technical values keep monospace');
  ok(html.includes("e.target.closest('.tx-copy-btn')"), 'copy clicks are captured before the row navigates');
});

test('48. drawer closes on navigation and the mobile top bar names the page', () => {
  const router = extractFunctionSource('handleRouteChange');
  ok(router.includes('closeDrawer(false)'), 'route change closes the drawer');
  ok(html.includes("link.addEventListener('click', () => closeDrawer(false))"), 'drawer links close on click');
  ok(html.includes('id="mobile-page-title"'), 'mobile top bar has a page title');
  ok(router.includes("document.getElementById('mobile-page-title')"), 'router updates the mobile title');
  for (const [route, title] of [['dashboard', 'Dashboard'], ['wallet', 'Wallet'], ['agents', 'Agents'], ['a2a', 'A2A Tasks'], ['transactions', 'Transactions'], ['discover', 'Discover'], ['providers', 'Providers'], ['analytics', 'Analytics'], ['settings', 'Settings'], ['identity', 'Identity'], ['permissions', 'Permissions']] as Array<[string, string]>) {
    ok(router.includes(route + ": '" + title + "'"), 'route ' + route + ' maps to title ' + title);
  }
  const mq = html.slice(html.indexOf('@media (max-width: 768px)'));
  ok(mq.includes('.at-mobile-page-title'), 'title shows at <=768px');
  const m1180 = html.slice(html.indexOf('@media (max-width: 1180px)'));
  ok(m1180.includes('position: fixed'), 'drawer is fixed, never shifts the layout');
  ok(m1180.includes('transform: translateX(-104%)'), 'drawer sits off-canvas when closed');
});

test('49. footer is one compact band and Settings shows the API configuration', () => {
  ok(html.includes('class="at-footer-compact"'), 'compact footer exists');
  notOk(html.includes('at-footer-grid'), 'four-column footer grid is gone');
  notOk(html.includes('at-footer-col'), 'footer columns are gone');
  ok(html.includes('CCDExplorer (Testnet)'), 'footer keeps the explorer link');
  ok(html.includes('Agent card (JSON)'), 'footer keeps the agent card link');
  ok(html.includes('© 2026 AgentTrust x402 · Concordium Testnet · All figures are live Testnet data'), 'footer keeps the network line');
  ok(html.includes('id="settings-card-api-config"'), 'Settings API card exists');
  ok(html.includes('fillSettingsApiConfig'), 'Settings API card fills from build config');
  const links = cssRule('.at-footer-links');
  ok(links.includes('flex-wrap: wrap'), 'footer links wrap on narrow screens');
});

test('50. routes, actions and live data are unchanged by the layout refactor', () => {
  for (const r of ['dashboard', 'wallet', 'agents', 'a2a', 'transactions', 'discover', 'providers', 'analytics', 'settings', 'identity', 'permissions']) {
    ok(html.includes('data-route="' + r + '"'), 'nav keeps route ' + r);
    ok(html.includes('#/' + r), 'links keep #/' + r);
  }
  ok(html.includes('id="a2a-refresh-btn"'), 'A2A refresh stays');
  ok(html.includes('Refresh balance'), 'balance refresh stays');
  ok(html.includes('data-live-balance-ccd-for'), 'live balance spans stay');
  ok(html.includes('renderWalletListInto'), 'render-once list renderer stays');
  // One badge in the wallet card header: status only, no duplicate network badge.
  const cardSrc = extractFunctionSource('agentWalletCardHtml');
  eq(cardSrc.split('badge-live').length - 1, 1, 'wallet card carries one live badge (status)');
});

test('51. role labels name the owner and the sender; live balances say live chain read; PAYMENT READY says no payment made', () => {
  ok(html.includes('Connected · Owner '), 'header pill reads Connected · Owner');
  ok(html.includes('Owner account (registry owner): '), 'header popover labels the owner account');
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(card.includes('Payment sender (agent wallet):'), 'card address row labels the payment sender');
  ok(card.includes('32VsMpTY…XdDU2E'), 'card shows the sender short address');
  ok(card.includes('Owner:</span>'), 'card carries its own Owner row');
  ok(card.includes('4dWn8miA…evZg4d'), 'card shows the record owner short address');
  notOk(card.includes('>Address:</span>'), 'the bare Address: label is gone');
  ok(card.includes('Concordium Native · live chain read'), 'Assets row carries the live chain read microcopy');
  ok(extractFunctionSource('agentCompactRowHtml').includes('live chain read'), 'My Agents compact balance line carries the live chain read microcopy');
  ok(html.includes('Account Balance <span'), 'owner Account Balance label carries the microcopy');
  ok(html.includes('· live chain read</span>'), 'live chain read microcopy is visible');
  ok(html.includes('id="wallet-field-balance-stale"'), 'owner balance has a visible stale-note slot');
  ok(card.includes('<div style="border-top:1px solid var(--border-hairline);margin-top:10px;"></div>'), 'Activity and the details section are separated by a visible divider');
  const ready = page.walletReadinessHtml(liveWallet1004(), { paymentReady: true, paymentReason: 'ready_expiry_unreported', permissionExpiryUnknown: true });
  ok(ready.includes('ready to pay — no payment made'), 'PAYMENT READY carries the permanent no-payment-made sublabel');
  const notReported = page.walletReadinessHtml(liveWallet1004());
  notOk(notReported.includes('ready to pay — no payment made'), 'no sublabel without a ready verdict');
});

test('52. stale balance is visible next to the number, with the last good read time', () => {
  const r = page.staleProbe();
  ok(typeof r.noteText === 'string' && (r.noteText as string).startsWith('stale — last good '), 'note reads stale — last good <time>');
  eq(r.noteClass, 'balance-stale-note', 'note carries the stale class');
  ok(typeof r.spanTitle === 'string' && (r.spanTitle as string).includes('Not available — backend unreachable'), 'span keeps the failure reason as its title');
  eq(r.spanStale, '1', 'span keeps the stale dataset flag');
  eq(r.afterClearChildren, 1, 'clear removes the note');
  eq(r.afterClearTitle, '', 'clear clears the title');
  eq(r.afterClearStale, true, 'clear clears the stale flag');
});

test('53. lifecycle badges name each observable step and never say Finalized', () => {
  const paired = page.checkoutLifecycleBadge('paired');
  ok(paired.includes('>PAIRED<'), 'paired badge');
  ok(paired.includes('badge-live'), 'paired is a live badge');
  const created = page.checkoutLifecycleBadge('wallet_created');
  ok(created.includes('>WALLET CREATED<'), 'wallet-created badge');
  ok(created.includes('badge-live'), 'wallet-created is a live badge');
  const signed = page.checkoutLifecycleBadge('signed');
  ok(signed.includes('>SIGNED<'), 'signed badge');
  ok(signed.includes('badge-live'), 'signed is a live badge');
  for (const stage of ['broadcast', 'submitted']) {
    const out = page.checkoutLifecycleBadge(stage);
    ok(out.includes('SUBMITTED — AWAITING FINALIZATION'), stage + ' reads submitted, awaiting finalization');
    ok(out.includes('badge-pending'), stage + ' is a pending badge');
  }
  for (const reason of ['user_rejected', 'signing_request_expired', 'session_mismatch']) {
    const out = page.checkoutLifecycleBadge('failed', reason);
    ok(out.includes('>FAILED'), 'failed badge');
    ok(out.includes(reason), 'failed badge carries the existing reason: ' + reason);
    ok(out.includes('badge-failed'), 'failed is a failed badge');
  }
  eq(page.checkoutLifecycleBadge('bogus'), '', 'unknown stage renders nothing');
  for (const stage of ['paired', 'wallet_created', 'signed', 'broadcast', 'submitted', 'failed']) {
    notOk(page.checkoutLifecycleBadge(stage, 'user_rejected').includes('Finalized'), 'lifecycle badge never says Finalized: ' + stage);
  }
  // Strips exist where the flows write them.
  ok(html.includes('id="agent-send-lifecycle"'), 'Send form carries a lifecycle strip');
  ok(html.includes('id="create-agent-lifecycle"'), 'create-agent form carries a lifecycle strip');
  // Wiring: the create flow sets PAIRED after /api/pair and WALLET
  // CREATED only when the provision response says created, and the
  // checkout sets SIGNED after approval, SUBMITTED on confirm, FAILED
  // on refusal / rejection / expiry — from the reasons already used.
  const createSrc = extractFunctionSource('createAgentAndProvision');
  ok(createSrc.includes("setLifecycleBadge('create-agent-lifecycle', 'paired')"), 'pair success sets PAIRED');
  ok(createSrc.includes("setLifecycleBadge('create-agent-lifecycle', 'wallet_created')"), 'provision-created sets WALLET CREATED');
  ok(createSrc.includes("setLifecycleBadge('create-agent-lifecycle', 'failed'"), 'create failures set FAILED');
  eq(createSrc.split("'wallet_created'").length - 1, 1, 'WALLET CREATED is set in exactly one place (created === true only)');
  const checkoutSrc = extractFunctionSource('runAgentCheckout');
  ok(checkoutSrc.includes("setLifecycleBadge('agent-send-lifecycle', 'signed')"), 'approval success sets SIGNED');
  ok(checkoutSrc.includes("setLifecycleBadge('agent-send-lifecycle', 'submitted')"), 'confirm sets SUBMITTED');
  ok(checkoutSrc.includes("setLifecycleBadge('agent-send-lifecycle', 'failed'"), 'refusal / rejection sets FAILED');
  ok(checkoutSrc.includes('// Lifecycle stays SUBMITTED even when finalized'), 'finalized keeps the submitted badge, outcome text separate');
});

test('53b. create reports each wallet stage separately — provisioned is never transaction-ready on its own', () => {
  const provisioned = page.createWalletStageSummary(liveWallet1004());
  ok(provisioned.includes('signing key generated'), 'keypair stage named');
  ok(provisioned.includes('vault record created'), 'vault record stage named');
  ok(provisioned.includes('account deployed on-chain'), 'on-chain stage named');
  ok(provisioned.includes('32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E'), 'on-chain account named in full');
  ok(provisioned.includes('funded'), 'funding stage named');
  ok(provisioned.includes('payment readiness not reported'), 'readiness stays unreported, never assumed ready');
  notOk(provisioned.includes('transaction-ready'), 'a provisioned wallet is never called transaction-ready');
  const pending = page.createWalletStageSummary({ ...liveWallet1004(), accountAddress: null, deploymentStatus: 'not_deployed', fundingStatus: 'unfunded', balanceMicroCcd: '0', provisioning: { state: 'prepared' } });
  ok(pending.includes('account not yet on-chain'), 'undeployed account stays pending');
  ok(pending.includes('not funded'), 'unfunded wallet stays not funded');
  // Wiring: the create flow appends the stage summary on every
  // provision outcome, never only on created === true.
  const createSrc = extractFunctionSource('createAgentAndProvision');
  eq(createSrc.split('createWalletStageSummary(w)').length - 1, 3, 'stage summary appended on all three provision outcomes');
});

test('54. Receive panel carries a QR mount for the confirmed address, capped at 180px', () => {
  const card = page.agentWalletCardHtml(liveWallet1004(), null);
  ok(card.includes('data-wallet-qr-for="w_10d170ca7938666a2fcf26e4"'), 'receive panel has a QR mount');
  ok(card.includes('data-qr-address="32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E"'), 'QR mount carries the full address');
  ok(card.includes('aria-label="QR code for 32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E"'), 'QR mount labels the full address');
  ok(card.includes('max-width:180px;'), 'QR mount caps at 180px');
  const noAccount = page.agentWalletCardHtml(liveWallet1500(), null);
  notOk(noAccount.includes('data-wallet-qr-for'), 'no QR mount without a confirmed address');
  ok(html.includes('[data-wallet-qr-for] canvas,'), 'CSS caps the rendered QR canvas');
  ok(html.includes('[data-wallet-qr-for] table {'), 'CSS caps the rendered QR table');
  const bindSrc = extractFunctionSource('bindWalletCardActions');
  ok(bindSrc.includes('renderReceiveQrCode(panel,'), 'Receive open renders the QR');
  ok(extractFunctionSource('loadQrCodeLib').includes("s.src = 'qrcode.js'"), 'QR lib loads lazily from the vendored file');
});

test('55. diagnostics live under Advanced / Security; audit events carry their labelled owner', () => {
  const gate = { paymentReady: true, paymentReason: 'delegate_authorized', permissionExpiryUnknown: true };
  const card = page.agentWalletCardHtml(liveWallet1004(), gate, '<div class="probe-after">AFTER</div>', '<div class="probe-inside">INSIDE</div>');
  ok(card.includes('<summary>Advanced / Security</summary>'), 'card details read Advanced / Security');
  const detailsStart = card.indexOf('<details class="wallet-details">');
  const detailsEnd = card.indexOf('</details>', detailsStart);
  const inside = card.slice(detailsStart, detailsEnd);
  ok(inside.includes('INSIDE'), 'inside-details content renders inside the toggle');
  notOk(inside.includes('AFTER'), 'after-details content stays outside the toggle');
  ok(card.indexOf('AFTER') > detailsEnd, 'after-details content follows the toggle');
  // Hero, address, Send, Receive, Assets, Activity stay directly visible.
  for (const needle of ['wallet-hero', 'Payment sender (agent wallet):', 'wallet-send-btn', 'wallet-receive-btn', '>Assets<', '>Activity<']) {
    ok(card.indexOf(needle) >= 0 && card.indexOf(needle) < detailsStart, needle + ' stays outside the toggle');
  }
  ok(html.includes('Advanced / Security — session details'), 'wallet-page session dump sits under the same umbrella');
  notOk(html.includes('>Session details</summary>'), 'the bare Session details label is gone');
  // Audit events: the event owner is labelled, never bare.
  const withOwner = page.auditEventsHtml([{ event: 'wallet_provisioned', ownerWalletAddress: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf', detail: 'ok', at: 1795576997 }]);
  ok(withOwner.includes('Audit events (1)'), 'events list headed');
  ok(withOwner.includes('owner <code title="3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf">3o2gp4jw…i9y2Zf</code>'), 'event owner shown labelled, short form with full in title');
  const noOwner = page.auditEventsHtml([{ event: 'wallet_provisioned', detail: 'ok', at: 1795576997 }]);
  notOk(noOwner.includes('owner '), 'no owner label without an event owner');
  ok(page.auditEventsHtml([]).includes('No audit events recorded for this wallet.'), 'empty events stay honest');
  const detailSrc = extractFunctionSource('showAgentWalletDetail');
  ok(detailSrc.includes('auditEventsHtml(events, w.ownerWalletAddress)'), 'detail builds events through the labelled renderer, with the record owner so old events read as history');
  ok(detailSrc.includes('agentWalletCardHtml(w, panelPaymentGateFor(w.agentId), sendForm + detailNotes + detailControls, eventsHtml)'), 'events ride inside details, controls and send stay outside');
});
test('56. owner balance reads the session signer, not the switched extension account', () => {
  const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
  const DELEGATE = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
  eq(page.sessionBalanceAccount({ sessionAccount: DELEGATE, wallet: { account: OWNER } }), DELEGATE, 'session signer wins over the switched extension account');
  eq(page.sessionBalanceAccount({ sessionAccount: OWNER, wallet: { account: DELEGATE } }), OWNER, 'session signer wins when the extension switched the other way');
  eq(page.sessionBalanceAccount({ sessionAccount: null, wallet: { account: OWNER } }), OWNER, 'no session signer falls back to the extension account');
  eq(page.sessionBalanceAccount({ wallet: { account: OWNER } }), OWNER, 'absent sessionAccount falls back to the extension account');
  eq(page.sessionBalanceAccount({ sessionAccount: '', wallet: { account: OWNER } }), OWNER, 'empty session signer falls back');
  eq(page.sessionBalanceAccount({ sessionAccount: null, wallet: { account: null } }), null, 'no account anywhere reads null');
  eq(page.sessionBalanceAccount(null), null, 'no context reads null');
  ok(extractFunctionSource('refreshOwnerBalance').includes('const account = sessionBalanceAccount(ctx);'), 'owner balance read uses the session signer');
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
