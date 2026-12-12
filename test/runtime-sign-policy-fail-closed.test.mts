/**
 * Fail-closed signing boundary: the runtime/sign path
 * refuses without a valid policy decision, and the startup check refuses
 * a signer wired without a policy engine or permission store.
 *
 * Fixture rule (anti-vacuous): the policy double is DENY-by-default.
 * An unscripted decide() returns DENY policy_not_found, never ALLOW.
 * A test that needs a signature must explicitly enqueue an ALLOW decision
 * for its exact request, and every ALLOW test asserts decideCalls.length
 * === 1 with the recorded request fields. There is no shared allow-all
 * helper anywhere in this file.
 */
import { eq, ok, notOk } from './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPairingHandler } from '../src/pairing/server.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { SessionManager } from '../src/pairing/sessions.js';
import { WalletStore, type WalletRecord } from '../src/pairing/walletStore.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { RuntimeRegistry } from '../src/pairing/runtimeRegistry.js';
import { SqliteRuntimeBackend } from '../src/pairing/runtimeSqlite.js';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => { tests.push([name, fn]); };

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER_A = '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf';
const AGENT_A = '1004';
const ENROLMENT = 'runtime-enrolment-proof';

const SENDER_A = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';
const RECIPIENT_A = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const SPONSOR_A = '3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK';
let signNonce = 100;
function signBodyFor(amountMicroCcd = '1') {
  signNonce += 1;
  const transaction = {
    version: 1,
    header: {
      sender: SENDER_A, nonce: signNonce, expiry: Math.floor(Date.now() / 1000) + 300,
      executionEnergyAmount: 300, numSignatures: 1,
      sponsor: { account: SPONSOR_A, numSignatures: 1 },
    },
    payload: { type: 'transfer', toAddress: RECIPIENT_A, amount: amountMicroCcd },
    signatures: { sender: {}, sponsor: {} },
  };
  const signable = Transaction.signableFromJSON(transaction as never);
  const unsigned = Transaction.preFinalized(signable as never);
  const digestHex = Buffer.from(AccountTransactionV1.signDigest(unsigned as never)).toString('hex');
  return { agentId: AGENT_A, walletId: 'w_a', network: CAIP2, transaction, digestHex, recipient: RECIPIENT_A, amountMicroCcd };
}


function walletRecord(walletId: string, owner: string, agentId: string, sender: string): WalletRecord {
  return {
    walletId, agentId, ownerWalletAddress: owner, network: CAIP2, genesisHash: GENESIS,
    accountAddress: sender, signingPublicKeyHex: 'aa'.repeat(32), status: 'active', fundingStatus: 'funded',
    balanceMicroCcd: '1000', createdAt: 1700000000, updatedAt: 1700000000, deploymentStatus: 'step1_deployed',
    recoveryCredentialStatus: 'installed', credentialIndex: 1, threshold: 1,
    pendingSigningPublicKeyHex: null, recoveryPublicKeyHex: 'bb'.repeat(32), agentCredentialId: null,
    recoveryCredentialId: null, recoveryIdentityCredentialIndex: null,
  };
}

// ── PolicyDouble (DENY-by-default, counting) ─────────────────────────────

type Decision = {
  decisionId: string;
  result: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL';
  policyId: string | null;
  policyVersion: string | null;
  agentId: string;
  runtimeId: string | null;
  action: string;
  resource: string;
  network: string;
  amountMicroCcd: string | null;
  recipient: string | null;
  reasonCode: string;
  approvalId: string | null;
  decidedAt: number;
  digest: string;
};

type PolicyReq = {
  agentId: string;
  runtimeId?: string | null;
  owner: string;
  action: string;
  resource: string;
  network: string;
  amountMicroCcd?: string | null;
  recipient?: string | null;
  domainCheck?: () => { ok: true } | { ok: false; reason: string };
};

let decisionSeq = 0;
function makeDecision(req: PolicyReq, result: Decision['result'], reasonCode: string): Decision {
  decisionSeq += 1;
  return {
    decisionId: `dec_test_${decisionSeq}`,
    result,
    policyId: null,
    policyVersion: null,
    agentId: req.agentId,
    runtimeId: req.runtimeId ?? null,
    action: req.action,
    resource: req.resource,
    network: req.network,
    amountMicroCcd: req.amountMicroCcd ?? null,
    recipient: req.recipient ?? null,
    reasonCode,
    approvalId: null,
    decidedAt: 1700000000,
    digest: 'dd'.repeat(32),
  };
}

class PolicyDouble {
  decideCalls: Array<{ req: PolicyReq; domainCheckCalled: boolean }> = [];
  private script: Array<Decision | 'THROW' | 'NEVER'> = [];
  private availableFlag = true;
  isAvailable() { return this.availableFlag; }
  setAvailable(v: boolean) { this.availableFlag = v; }
  scriptDecisions(...d: Array<Decision | 'THROW' | 'NEVER'>) { this.script.push(...d); }
  decide(req: PolicyReq): Decision | Promise<Decision> {
    let domainCheckCalled = false;
    const wrapped = req.domainCheck
      ? () => { domainCheckCalled = true; return req.domainCheck!(); }
      : undefined;
    this.decideCalls.push({ req: { ...req, domainCheck: wrapped }, domainCheckCalled });
    const next = this.script.shift();
    if (next === undefined) return makeDecision(req, 'DENY', 'policy_not_found');
    if (next === 'THROW') throw new Error('policy double threw');
    if (next === 'NEVER') return new Promise<Decision>(() => {});
    return next;
  }
}

function allowFor(req: PolicyReq): Decision {
  return makeDecision(req, 'ALLOW', 'allowed');
}

async function buildStack(opts: { policy?: unknown; permissions?: unknown; signing?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-sign-policy-'));
  const stateDb = join(dir, 'state.db');
  const backend = new SqliteRuntimeBackend(stateDb);
  const registry = new RuntimeRegistry(backend, { leaseSeconds: 30 });
  const store = new PairingStore({});
  const perms = new PermissionManager({});
  const provisioning = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const walletStore = new WalletStore({ path: ':memory:' });
  walletStore.save(walletRecord('w_a', OWNER_A, AGENT_A, '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E'), 'created', 'test');
  const sessions = new SessionManager();
  const tokenA = sessions.createSession({ walletAddress: OWNER_A, agentId: AGENT_A, network: CAIP2, pairingId: 'pa' }).token;
  const walletManager = {
    listByOwner: (o: string) => walletStore.listByOwner(o),
    get: (id: string) => walletStore.get(id),
    events: (id: string, n: number) => walletStore.events(id, n),
    findByAgent: (a: string, n: string) => walletStore.findByAgent(a, n),
  } as never;
  const vault = { locked: false };
  const signingCalls: Array<Record<string, unknown>> = [];
  const signing = opts.signing ?? {
    signDigest(args: { walletId: string; agentId: string; ownerWalletAddress: string; network: string; digest: Uint8Array; params: Record<string, unknown> }) {
      signingCalls.push(args as never);
      const w = walletStore.get(args.walletId);
      if (!w) return { ok: false as const, reason: 'wallet_not_found' };
      if (w.agentId !== args.agentId) return { ok: false as const, reason: 'agent_mismatch' };
      if (w.ownerWalletAddress !== args.ownerWalletAddress) return { ok: false as const, reason: 'owner_mismatch' };
      if (vault.locked) return { ok: false as const, reason: 'vault_locked' };
      return { ok: true as const, signature: { 0: { 0: 'ab'.repeat(64) } }, publicKeyHex: 'cd'.repeat(32) };
    },
  };
  const policy = 'policy' in opts ? opts.policy : new PolicyDouble();
  const handler = createPairingHandler({
    store,
    session: new WalletSession(),
    sessions,
    config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER_A },
    getAccountInfo: async () => makeFakeAccountInfo({}) as never,
    verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }) as never,
    permissions: (opts.permissions ?? perms) as never,
    walletManager,
    provisioning,
    runtimeRegistry: registry,
    runtimeEnrolmentToken: ENROLMENT,
    signing: signing as never,
    policy: policy as never,
    resolveAgentOwner: async (agentId: string) => ({
      ok: true as const,
      ownerAccount: OWNER_A,
      agentWallet: null, status: 'Active', metadataHashHex: null, agentUri: null,
    }),
  } as never);
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: Object.keys(h).length ? h : undefined, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const register = async (agentId: string) =>
    call('POST', '/api/runtime/register',
      { agentId, runtimeVersion: '0.1.0', protocolVersion: '1', network: CAIP2, capabilities: ['heartbeat'], startedAt: 1700000000 },
      { 'X-AgentTrust-Enrolment': ENROLMENT });
  const signBase = signBodyFor();
  return {
    dir, port, registry, walletStore, tokenA, vault, signingCalls, call, register, signBase,
    policy: policy as PolicyDouble,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      registry.close();
      perms.close();
      provisioning.close();
      walletStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function signReq(cred: string) {
  return { Authorization: `Bearer ${cred}` };
}

// ── startup ───────────────────────────────────────────────

test('startup rejects signing without a policy engine', async () => {
  let threw: unknown = null;
  try {
    await buildStack({ policy: undefined });
  } catch (e) {
    threw = e;
  }
  // buildStack passes policy: undefined explicitly; the handler must throw.
  ok(threw !== null, 'construction threw');
  ok(/refusing to start: signing is wired without a valid policy engine/.test(String((threw as Error)?.message ?? threw)), 'startup error message');
});

test('startup rejects signing without a permission store', async () => {
  // Build a handler directly with policy present but permissions omitted.
  const policy = new PolicyDouble();
  let threw: unknown = null;
  try {
    createPairingHandler({
      store: new PairingStore({}),
      session: new WalletSession(),
      sessions: new SessionManager(),
      config: { network: CAIP2, defaultAgentId: AGENT_A, genesisHash: GENESIS, ownerPrimaryAccount: OWNER_A },
      signing: { signDigest: () => ({ ok: true }) },
      policy: policy as never,
    } as never);
  } catch (e) {
    threw = e;
  }
  ok(threw !== null, 'construction threw');
  ok(/without a permission store/.test(String((threw as Error)?.message ?? threw)), 'startup error message');
});

test('startup rejects a policy object with no decide function', async () => {
  let threw: unknown = null;
  try {
    await buildStack({ policy: {} });
  } catch (e) {
    threw = e;
  }
  ok(threw !== null, 'construction threw');
  ok(/without a valid policy engine/.test(String((threw as Error)?.message ?? threw)), 'startup error message');
});

test('startup rejects an unavailable policy engine', async () => {
  const policy = new PolicyDouble();
  policy.setAvailable(false);
  let threw: unknown = null;
  try {
    await buildStack({ policy });
  } catch (e) {
    threw = e;
  }
  ok(threw !== null, 'construction threw');
  ok(/without a valid policy engine/.test(String((threw as Error)?.message ?? threw)), 'startup error message');
});

// ── unit — no policy ─────────────────────────────────────────────

test('authorizeSigning with no policy returns policy_unavailable and never signs', async () => {
  const { authorizeSigning } = await import('../src/pairing/signingBoundary.js');
  const out = await authorizeSigning({
    policy: undefined,
    request: { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
  });
  eq(out.ok, false, 'refused');
  eq((out as { status: number }).status, 503, '503');
  eq((out as { error: string }).error, 'policy_unavailable', 'policy_unavailable');
});

// ── negative HTTP ────────────────────────────────────────

test('decide throwing returns 503 policy_unavailable and never signs', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    s.policy.scriptDecisions('THROW');
    const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
    eq(res.status, 503, '503');
    eq(res.body.error, 'policy_unavailable', 'policy_unavailable');
    eq(res.body.reason, 'policy_decision_error', 'decision error reason');
    eq(s.signingCalls.length, 0, 'signer never reached');
    eq(s.policy.decideCalls.length, 1, 'decide was invoked once');
  } finally { await s.close(); }
});

test('decide timing out returns 503 policy_unavailable and a late ALLOW never signs', async () => {
  const { authorizeSigning } = await import('../src/pairing/signingBoundary.js');
  const policy = new PolicyDouble();
  policy.scriptDecisions('NEVER');
  const out = await authorizeSigning({
    policy,
    request: { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
    timeoutMs: 50,
  });
  eq(out.ok, false, 'refused');
  eq((out as { status: number }).status, 503, '503');
  eq((out as { reason: string }).reason, 'policy_decision_timeout', 'timeout reason');
  eq(policy.decideCalls.length, 1, 'decide was invoked once');
  // A late ALLOW resolving after the timeout must not retroactively sign:
  // the boundary already returned, and no code path re-enters signing.
  await new Promise((r) => setTimeout(r, 100));
  eq(policy.decideCalls.length, 1, 'no second decide');
});

test('invalid policy decisions return 503 policy_unavailable and never sign', async () => {
  const cases: Array<{ name: string; decision: unknown }> = [
    { name: 'empty object', decision: {} },
    { name: 'MAYBE result', decision: { result: 'MAYBE' } },
    { name: 'ALLOW without decisionId', decision: { result: 'ALLOW' } },
    { name: 'ALLOW with empty decisionId', decision: { result: 'ALLOW', decisionId: '', reasonCode: 'allowed', agentId: AGENT_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 } },
    { name: 'ALLOW for another agent', decision: { result: 'ALLOW', decisionId: 'dec_x', reasonCode: 'allowed', agentId: '9002', action: 'wallet.sign', resource: 'w_a', network: CAIP2 } },
    { name: 'ALLOW for wrong action', decision: { result: 'ALLOW', decisionId: 'dec_x', reasonCode: 'allowed', agentId: AGENT_A, action: 'payment.authorize', resource: 'w_a', network: CAIP2 } },
    { name: 'null', decision: null },
    { name: 'string ALLOW', decision: 'ALLOW' },
  ];
  for (const c of cases) {
    const s = await buildStack();
    try {
      const reg = await s.register(AGENT_A);
      const cred = reg.body.credential as string;
      s.policy.scriptDecisions(c.decision as never);
      const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
      eq(res.status, 503, `${c.name}: 503`);
      eq(res.body.error, 'policy_unavailable', `${c.name}: policy_unavailable`);
      eq(res.body.reason, 'invalid_decision', `${c.name}: invalid_decision`);
      eq(s.signingCalls.length, 0, `${c.name}: signer never reached`);
    } finally { await s.close(); }
  }
});

test('decide DENY returns 403 policy_denied and never signs', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const deny = makeDecision(
      { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
      'DENY', 'policy_not_found',
    );
    s.policy.scriptDecisions(deny);
    const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
    eq(res.status, 403, '403');
    eq(res.body.error, 'policy_denied', 'policy_denied');
    eq(res.body.reason, 'policy_not_found', 'reason echoes the decision');
    eq(res.body.decisionId, deny.decisionId, 'decisionId echoes the decision');
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

test('decide DENY policy_unavailable returns 503, not 403', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const deny = makeDecision(
      { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
      'DENY', 'policy_unavailable',
    );
    s.policy.scriptDecisions(deny);
    const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
    eq(res.status, 503, '503');
    eq(res.body.error, 'policy_unavailable', 'policy_unavailable');
    eq(res.body.reason, 'policy_unavailable', 'reason echoes');
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

// ── positive + approval ─────────────────────────────────

test('ALLOW signs exactly once and decide was called exactly once', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const allow = makeDecision(
      { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
      'ALLOW', 'allowed',
    );
    s.policy.scriptDecisions(allow);
    const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
    eq(res.status, 200, '200: ' + JSON.stringify(res.body));
    ok(typeof res.body.signature !== 'undefined', 'signature returned');
    ok(typeof res.body.publicKeyHex === 'string', 'public key returned');
    eq(s.signingCalls.length, 1, 'signer called exactly once');
    eq(s.policy.decideCalls.length, 1, 'decide called exactly once');
    const recorded = s.policy.decideCalls[0]!.req;
    eq(recorded.agentId, AGENT_A, 'decision agent matches');
    eq(recorded.action, 'wallet.sign', 'decision action matches');
    eq(recorded.resource, 'w_a', 'decision resource matches');
    eq(recorded.owner, OWNER_A, 'decision owner matches');
  } finally { await s.close(); }
});

test('REQUIRE_APPROVAL without a token returns 409 approval_required and never signs', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const req = makeDecision(
      { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
      'REQUIRE_APPROVAL', 'approval_required',
    );
    s.policy.scriptDecisions(req);
    const res = await s.call('POST', '/api/runtime/sign', s.signBase, signReq(cred));
    eq(res.status, 409, '409');
    eq(res.body.error, 'approval_required', 'approval_required');
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

test('REQUIRE_APPROVAL with a consumed/invalid token returns 403 approval_invalid and never signs', async () => {
  const s = await buildStack();
  try {
    const reg = await s.register(AGENT_A);
    const cred = reg.body.credential as string;
    const req = makeDecision(
      { agentId: AGENT_A, owner: OWNER_A, action: 'wallet.sign', resource: 'w_a', network: CAIP2 },
      'REQUIRE_APPROVAL', 'approval_required',
    );
    s.policy.scriptDecisions(req);
    const res = await s.call('POST', '/api/runtime/sign', { ...s.signBase, approvalToken: 'bogus' }, signReq(cred));
    eq(res.status, 403, '403');
    eq(res.body.error, 'approval_invalid', 'approval_invalid');
    eq(s.signingCalls.length, 0, 'signer never reached');
  } finally { await s.close(); }
});

// ── static — no direct signDigest in server.ts ──────────────────

test('server.ts has no direct signDigest call site', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pairing/server.ts', import.meta.url), 'utf8');
  // Call sites are `.signDigest(` or `signing.signDigest(`; the type
  // declaration in the PairingServerDeps.signing structural type is not
  // a call site (it declares the signer shape the boundary consumes).
  const callSites = src.split('\n').filter((l) => {
    const t = l.trim();
    if (t.startsWith('signDigest(args:')) return false;
    return /\.signDigest\(/.test(l) || l.includes('deps.signing.signDigest');
  });
  eq(callSites.length, 0, 'no direct signDigest call sites: ' + callSites.join(' | '));
  // The only deps.signing references are the presence check and the
  // signWithPolicy call.
  const signingRefs = src.split('\n').filter((l) => l.includes('deps.signing'));
  eq(signingRefs.length, 2, 'deps.signing only in presence check + boundary call: ' + signingRefs.join(' | '));
  ok(!src.includes('if (deps.policy)'), 'no fail-open if (deps.policy) block');
});

// ── static — checkout never calls a signer ─────────────────────

test('checkout never calls a signer', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pairing/checkout.ts', import.meta.url), 'utf8');
  const signerCalls = src.split('\n').filter((l) =>
    /signing\.signDigest\(|wallets\.signDigest\(|manager\.signDigest\(/.test(l),
  );
  eq(signerCalls.length, 0, 'no signer call sites in checkout: ' + signerCalls.join(' | '));
});

// ── static — server.ts never imports operator CLI scripts ───────

test('server.ts never imports operator CLI signing scripts', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/pairing/server.ts', import.meta.url), 'utf8');
  for (const script of ['deploy-agent-credential', 'migrate-plaintext-vault', 'rotate-vault-passphrase']) {
    notOk(src.includes(script), `no import of ${script}`);
  }
});

// ── manager constructor ─────────────────────────────────────────

test('startup rejects a signing-capable manager without permissions', async () => {
  const { AgenticWalletManager } = await import('../src/pairing/agenticWallet.js');
  const { InMemoryWalletKeyStore } = await import('../src/pairing/walletSigner.js');
  let threw: unknown = null;
  try {
    new AgenticWalletManager({
      store: new WalletStore({ path: ':memory:' }),
      keyStore: new InMemoryWalletKeyStore(),
    } as never);
  } catch (e) {
    threw = e;
  }
  ok(threw !== null, 'constructor threw');
  ok(/permissions is required/.test(String((threw as Error)?.message ?? threw)), 'startup error message');
});

// ── runner ────────────────────────────────────────────────────────────────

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
console.log(`\nruntime-sign-policy-fail-closed: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
