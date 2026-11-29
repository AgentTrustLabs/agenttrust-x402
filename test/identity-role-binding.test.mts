/**
 * Path S identity UI trigger tests (audit §9 Phase B item 9 — the wallet
 * page must offer verification, show its status, and explain failures).
 *
 * UNIT: role derivation is pure. The bindWalletUI wiring test drives the
 * real bindWalletUI with fake DOM elements, a fake provider, and a fake
 * fetch — no browser, no real wallet, no network, no transaction. The
 * fake verify endpoint returns VERIFIED/REJECTED shapes; the wallet
 * signature is a dummy object, never a real key.
 */

import { eq, ok, notOk } from './helpers.mjs';
import { identityRoleForAccount } from '../web/identity-verify.mjs';
import { bindWalletUI } from '../web/wallet-connect.mjs';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_1004 = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const OPERATOR_1004 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const OWNER_1500 = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf'; // also 1500's operator — same account
const OLD_PAY_TO = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const SPONSOR = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── 1. role derivation ───────────────────────────────────────────────────────

test('01. 4dWn… is token-owner for agent 1004', () => {
  eq(identityRoleForAccount(1004, OWNER_1004), 'token-owner', 'owner role');
  eq(identityRoleForAccount('1004', OWNER_1004), 'token-owner', 'string agent id works');
});

test('02. 3o2g… is operator for agent 1004', () => {
  eq(identityRoleForAccount(1004, OPERATOR_1004), 'operator', 'operator role');
});

test('03. payTo and sponsor are never bindable', () => {
  eq(identityRoleForAccount(1004, OLD_PAY_TO), null, 'payTo has no role');
  eq(identityRoleForAccount(1004, SPONSOR), null, 'sponsor has no role');
});

test('04. unknown agent and unknown account have no role', () => {
  eq(identityRoleForAccount(9999, OWNER_1004), null, 'unknown agent');
  eq(identityRoleForAccount(1004, '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK'), null, 'unknown account');
  eq(identityRoleForAccount(1004, null as any), null, 'null account');
  eq(identityRoleForAccount(1500, null as any), null, 'null account for 1500');
});

test('04a. 3o2g… is token-owner for agent 1500 (its operator role is the same account)', () => {
  eq(identityRoleForAccount(1500, OWNER_1500), 'token-owner', '1500 owner role');
  eq(identityRoleForAccount('1500', OWNER_1500), 'token-owner', 'string agent id works');
});

test('04b. other accounts have no role for agent 1500', () => {
  eq(identityRoleForAccount(1500, OWNER_1004), null, '1004 owner has no 1500 role');
  eq(identityRoleForAccount(1500, OLD_PAY_TO), null, 'payTo has no 1500 role');
  eq(identityRoleForAccount(1500, SPONSOR), null, 'sponsor has no 1500 role');
});

// ── 2. bindWalletUI wiring ───────────────────────────────────────────────────

function fakeEl(): any {
  const listeners: Record<string, Array<(e?: unknown) => unknown>> = {};
  const el: any = {
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    listeners,
    addEventListener(type: string, fn: (e?: unknown) => unknown) {
      (listeners[type] ??= []).push(fn);
    },
    setAttribute() {},
    async click() {
      for (const fn of listeners.click ?? []) await fn();
    },
  };
  return el;
}

function setupWorld(account: string, verifyBody: any, agentTokenId = 1004) {
  const seen: Array<{ method: string; path: string; body?: any }> = [];
  const signCalls: Array<[string, string]> = [];
  const fetchFn = async (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    seen.push({ method: init?.method ?? 'GET', path, body });
    if (path === '/api/config') {
      return { status: 200, json: async () => ({ network: CAIP2, defaultAgentId: String(agentTokenId) }) };
    }
    if (path === '/identity/challenge') {
      return {
        status: 200,
        json: async () => ({
          challengeId: 'c1',
          challenge: `AgentTrust identity verification\naccount=${account}\nagent=${agentTokenId}\nrole=token-owner\nnetwork=${CAIP2}\nnonce=${'ab'.repeat(16)}\nexpires=1795918000`,
          expiresAt: 1795918000,
        }),
      };
    }
    if (path === '/identity/verify-signature') {
      return { status: 200, json: async () => verifyBody };
    }
    return { status: 404, json: async () => null };
  };
  const provider: any = {
    connect: async () => account,
    requestAccounts: async () => [account],
    getMostRecentlySelectedAccount: async () => account,
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (acc: string, message: string) => {
      signCalls.push([acc, message]);
      return { '0': { '0': 'aa'.repeat(64) } };
    },
  };
  const connectButton = fakeEl();
  const disconnectButton = fakeEl();
  const verifyButton = fakeEl();
  const statusEl = fakeEl();
  let latestCtx: any = null;
  const connection: any = bindWalletUI(
    { connectButton, disconnectButton, verifyButton, statusEl },
    {
      pairOnConnect: false,
      fetchFn,
      detectProvider: async () => provider,
      onStateChange: (_state: string, ctx: any) => {
        latestCtx = ctx;
      },
    },
  );
  return { connection, connectButton, disconnectButton, verifyButton, statusEl, seen, signCalls, getCtx: () => latestCtx };
}

const VERIFIED_BODY = {
  status: 'VERIFIED',
  verifiedAt: '2026-11-29T02:00:00.000Z',
  verificationExpiresAt: '2027-02-27T02:00:00.000Z',
};

test('05. verify button: disabled before connect, enabled with role after connect, click runs challenge → sign → verify → VERIFIED', async () => {
  const w = setupWorld(OWNER_1004, VERIFIED_BODY);
  eq(w.verifyButton.disabled, true, 'disabled before connect');
  eq(w.verifyButton.textContent, 'Verify account control', 'label before connect');
  eq(w.verifyButton.title, 'Connect the wallet first.', 'title before connect');
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected after connect');
  eq(w.verifyButton.disabled, false, 'enabled after connect');
  ok(w.verifyButton.textContent.includes('token-owner (agent 1004)'), 'label names role + agent');
  await w.verifyButton.click();
  const challengeCall = w.seen.find((c) => c.path === '/identity/challenge');
  ok(challengeCall, 'challenge requested');
  eq(challengeCall.body.account, OWNER_1004, 'challenge account');
  eq(challengeCall.body.agentTokenId, 1004, 'challenge agent');
  eq(challengeCall.body.role, 'token-owner', 'challenge role');
  eq(w.signCalls.length, 1, 'wallet asked to sign once');
  eq(w.signCalls[0][0], OWNER_1004, 'sign account');
  ok(w.signCalls[0][1].includes('account=4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d'), 'signed the issued challenge');
  ok(w.seen.some((c) => c.path === '/identity/verify-signature'), 'verify submitted');
  eq(w.getCtx().identity.status, 'VERIFIED', 'identity VERIFIED in context');
  ok(String(w.statusEl.textContent).includes('Identity: VERIFIED'), 'status block shows VERIFIED');
  ok(String(w.statusEl.textContent).includes('Identity verified: 2026-11-29T02:00:00.000Z'), 'status shows verifiedAt');
  ok(String(w.statusEl.textContent).includes('Identity expires: 2027-02-27T02:00:00.000Z'), 'status shows expiry');
});

test('06. operator account shows the operator role on the button', async () => {
  const w = setupWorld(OPERATOR_1004, VERIFIED_BODY);
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected');
  eq(w.verifyButton.disabled, false, 'enabled for operator');
  ok(w.verifyButton.textContent.includes('operator (agent 1004)'), 'operator label');
});

test('07. payTo account gets no role — button stays disabled after connect', async () => {
  const w = setupWorld(OLD_PAY_TO, VERIFIED_BODY);
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected (config does not gate the account)');
  eq(w.verifyButton.disabled, true, 'disabled for unbindable account');
  eq(w.verifyButton.title, 'This account has no verifiable role for agent 1004.', 'no-role title');
  notOk(w.seen.some((c) => c.path === '/identity/challenge'), 'no challenge issued for an unbindable account');
});

test('08. rejected signature renders the failure explanation + reasonCode in the status block', async () => {
  const w = setupWorld(OWNER_1004, { status: 'REJECTED', reasonCode: 'invalid_signature' });
  await w.connectButton.click();
  await w.verifyButton.click();
  eq(w.getCtx().identity.status, 'REJECTED', 'identity REJECTED');
  eq(w.getCtx().identity.lastError, 'invalid_signature', 'reasonCode recorded');
  ok(String(w.statusEl.textContent).includes('Identity: REJECTED'), 'status shows REJECTED');
  ok(String(w.statusEl.textContent).includes('Identity error: invalid_signature'), 'status shows reasonCode');
  ok(String(w.statusEl.textContent).includes('does not match this account'), 'status shows explanation');
});

// ── runner ───────────────────────────────────────────────────────────────────
test('09. agent 1500: button offers token-owner + operator (dual role), click runs challenge → sign → verify → VERIFIED', async () => {
  const w = setupWorld(OWNER_1500, VERIFIED_BODY, 1500);
  eq(w.verifyButton.disabled, true, 'disabled before connect');
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected after connect');
  eq(w.verifyButton.disabled, false, 'enabled after connect');
  // R-M06: 3o2g… holds BOTH roles for 1500, so the button names both.
  ok(w.verifyButton.textContent.includes('token-owner + operator (agent 1500)'), 'label names both roles + agent 1500');
  await w.verifyButton.click();
  const challengeCall = w.seen.find((c) => c.path === '/identity/challenge');
  ok(challengeCall, 'challenge requested');
  eq(challengeCall.body.account, OWNER_1500, 'challenge account');
  eq(challengeCall.body.agentTokenId, 1500, 'challenge agent');
  eq(challengeCall.body.role, 'token-owner', 'challenge role');
  eq(w.signCalls.length, 1, 'wallet asked to sign once');
  eq(w.signCalls[0][0], OWNER_1500, 'sign account');
  ok(w.signCalls[0][1].includes('account=3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf'), 'signed the issued challenge');
  ok(w.signCalls[0][1].includes('agent=1500'), 'signed challenge names agent 1500');
  ok(w.seen.some((c) => c.path === '/identity/verify-signature'), 'verify submitted');
  eq(w.getCtx().identity.status, 'VERIFIED', 'identity VERIFIED in context');
  ok(String(w.statusEl.textContent).includes('Identity: VERIFIED'), 'status block shows VERIFIED');
});

test('10. agent 1500: 4dWn… has no role — button stays disabled after connect', async () => {
  const w = setupWorld(OWNER_1004, VERIFIED_BODY, 1500);
  await w.connectButton.click();
  eq(w.connection.getState(), 'connected-unverified', 'connected');
  eq(w.verifyButton.disabled, true, 'disabled for account with no 1500 role');
  eq(w.verifyButton.title, 'This account has no verifiable role for agent 1500.', 'no-role title');
  notOk(w.seen.some((c) => c.path === '/identity/challenge'), 'no challenge issued');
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
console.log(`\nidentity-role-binding: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
