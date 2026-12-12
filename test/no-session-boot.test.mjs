/**
 * No-session boot behaviour of the app page.
 *
 * A fresh browser context has no owner session: the wallet connection
 * is not created yet when the page boots, so the session-authenticated
 * reads fail closed with Error('session_unavailable') before any
 * request is sent. That is the normal unauthenticated condition, not
 * a page error: the boot path must render the honest no-session state
 * instead of letting the rejection go unhandled. Every other failure
 * (an unexpected session error, an API error, a network failure) must
 * stay visible and must not be presented as the unauthenticated
 * state, and the owner-gated pages must stay unavailable.
 *
 * The page functions are extracted verbatim from
 * `web/prototype-v5-6.html` and executed with only the helpers they
 * need (same pattern as the page-consistency suite), so the checks
 * assert what the page actually does. Fixture stubs only: no network,
 * no chain, no signing, no credentials.
 *
 * Run: node test/no-session-boot.test.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, ok } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// Extract one top-level function verbatim from the page source.
function extractFunctionSource(name) {
  const found = html.indexOf(`function ${name}(`);
  ok(found >= 0, `function ${name} exists`);
  const start = html.slice(Math.max(0, found - 6), found) === "async " ? found - 6 : found;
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

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function element() {
  return {
    innerHTML: '',
    textContent: '',
    hidden: false,
    disabled: false,
    title: '',
    querySelectorAll: () => [],
  };
}

function documentWith(elements) {
  return { getElementById: (id) => elements[id] ?? null };
}

// Run the extracted loadExternalPairings with a stubbed session read.
async function runPairings(walletApiJson) {
  const host = element();
  const source = extractFunctionSource('loadExternalPairings');
  const load = new Function(
    'document',
    'walletApiJson',
    'escapeHtml',
    'externalScope',
    `${source}\nreturn loadExternalPairings();`,
  );
  await load(documentWith({ 'external-pairings': host }), walletApiJson, escapeHtml, null);
  return host;
}

async function expectRejection(promise, message, label) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  ok(caught instanceof Error, `${label}: error is surfaced, not swallowed`);
  eq(caught.message, message, `${label}: exact error`);
}

test('pairings load without a session resolves with the honest no-session state', async () => {
  const host = await runPairings(async () => {
    throw new Error('session_unavailable');
  });
  ok(
    host.innerHTML.includes('No active owner session'),
    `no-session state shown (got: ${host.innerHTML})`,
  );
  ok(!host.innerHTML.includes('none'), 'empty pairing list is not claimed without a session');
});

test('wallet page without a session keeps the connect-wallet state', async () => {
  const mount = element();
  const status = element();
  const badge = element();
  let badgeText = '';
  const source = extractFunctionSource('loadAgentWallets');
  const load = new Function(
    'document',
    'ownerIdentity',
    'walletSelectionIdFromHash',
    'setWalletHeroContextRows',
    'setBadgeText',
    `${source}\nreturn loadAgentWallets();`,
  );
  await load(
    documentWith({
      'agent-wallets-mount': mount,
      'agent-wallets-status': status,
      'agent-wallets-badge': badge,
    }),
    () => null,
    () => null,
    () => {},
    (el, text) => {
      badgeText = text;
    },
  );
  eq(mount.innerHTML, '', 'no wallet cards without a session');
  ok(
    status.textContent.includes('Connect your Concordium Wallet'),
    `connect-wallet state shown (got: ${status.textContent})`,
  );
  eq(badgeText, 'UNAVAILABLE', 'wallet badge stays unavailable');
});

test('agents page without owner access stays unavailable and gated', async () => {
  const elements = {
    'agents-list-grid': element(),
    'agents-empty-state': element(),
    'agents-status-line': element(),
    'create-agent-owner-label': element(),
    'open-connect-agent-btn': element(),
    'agent-connect-panel': element(),
    'agents-owner-state': element(),
    'agent-wallet-detail-panel': element(),
    'agent-role-summary': element(),
  };
  let badgeText = '';
  const source = extractFunctionSource('loadAgentsPage');
  const load = new Function(
    'document',
    'ownerIdentity',
    'agentDetailIdFromHash',
    'agentPageAccess',
    'escapeHtml',
    'shortAccountAddress',
    'setAgentsBadge',
    `${source}\nreturn loadAgentsPage();`,
  );
  await load(
    documentWith(elements),
    () => null,
    () => null,
    async () => ({ ok: false, reason: 'no_active_owner_session' }),
    escapeHtml,
    (value) => String(value),
    (text) => {
      badgeText = text;
    },
  );
  eq(badgeText, 'UNAVAILABLE — NO OWNER ACCESS', 'agents badge stays unavailable');
  eq(elements['agents-list-grid'].innerHTML, '', 'no agent rows without owner access');
  eq(elements['open-connect-agent-btn'].disabled, true, 'create stays disabled');
  ok(
    elements['agents-status-line'].innerHTML.includes('connect your Concordium Wallet'),
    `connect state shown (got: ${elements['agents-status-line'].innerHTML})`,
  );
});

test('pairings load with a live session still renders the pairing list', async () => {
  const calls = [];
  const empty = await runPairings(async (path) => {
    calls.push(path);
    return { status: 200, body: { pairings: [] } };
  });
  eq(calls[0], '/api/external/pairings', 'session read path unchanged');
  ok(empty.innerHTML.includes('none'), `empty list rendered (got: ${empty.innerHTML})`);

  const listed = await runPairings(async () => ({
    status: 200,
    body: {
      pairings: [
        {
          pairingId: 'pair-1',
          initiatorId: '1004',
          recipientId: '2000',
          status: 'active',
          revokedAt: null,
        },
      ],
    },
  }));
  ok(listed.innerHTML.includes('pair-1'), 'pairing id rendered');
  ok(listed.innerHTML.includes('active'), 'pairing status rendered');
});

test('unexpected session error from the pairings load is surfaced', async () => {
  await expectRejection(
    runPairings(async () => {
      throw new Error('session_validation_failed');
    }),
    'session_validation_failed',
    'unexpected session error',
  );
});

test('network failure from the pairings load is not shown as no-session', async () => {
  await expectRejection(
    runPairings(async () => {
      throw new Error('api_unreachable');
    }),
    'api_unreachable',
    'network failure',
  );
});

test('api failure from the pairings load keeps its own unavailable state', async () => {
  const host = await runPairings(async () => ({
    status: 500,
    body: { error: 'internal_error' },
  }));
  ok(
    host.innerHTML.includes('unavailable (internal_error)'),
    `api error state shown (got: ${host.innerHTML})`,
  );
  ok(!host.innerHTML.includes('No active owner session'), 'api failure is not the no-session state');
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(e.message).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nno-session-boot: ${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
