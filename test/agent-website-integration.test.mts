/**
 * Agent website integration (Workstream E): the website shows real agent
 * wallet + recovery + readiness state from the REAL pairing server, and
 * Agent A / Agent B stay isolated all the way to the browser.
 *
 * Real backend, no backend mocks: the tests run the REAL pairing
 * handler (`createPairingHandler`) over HTTP with a REAL
 * `AgenticWalletManager`, a REAL `FileWalletKeyStore` (temp dir, 0600
 * files), a REAL `ProvisioningStore` (temp SQLite) and a REAL
 * `WalletStore` (temp SQLite). Owner signatures are real Concordium
 * SDK `signMessage` signatures over fixture keys generated
 * in-process; nothing is broadcast, nothing is funded on chain.
 *
 * The website functions are extracted VERBATIM from
 * `web/prototype-v5-6.html` and executed in a sandbox with only
 * `escapeHtml` provided (same pattern as live-registry-card), so the
 * tests assert what the page actually renders, not a copy of it.
 *
 * Covers:
 *   - the wallet API exposes `provisioning` (`getProvisioningState`):
 *     state + confirmed-only account address + detail;
 *   - a fresh wallet reports `not_started` with a null address; a
 *     wallet whose deployment was confirmed reports `confirmed` with
 *     the address — Agent A confirmed, Agent B still `not_started`
 *     (isolation at the API level);
 *   - no private key material in any wallet API response (only public
 *     key hex fields exist);
 *   - the wallet-control route enforces real owner authorization
 *     (unknown challenge 404, owner mismatch 403, and a fully signed
 *     pause/resume round-trip over HTTP);
 *   - `confirmedAccountAddress` never shows a `prepared` build's
 *     expected address as an account;
 *   - `provisioningHtml` tells prepared / submitted / failed /
 *     unknown apart honestly;
 *   - `walletReadinessHtml` explains WHY an agent is not
 *     payment-ready in plain language (not a bare code) and lists all
 *     10 readiness conditions with their live states;
 *   - the per-agent detail view exists and is guarded (owner match +
 *     walletId match), and the owner identity wallet is kept separate
 *     from agent wallets on the Wallet page.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/agent-website-integration.test.mts
 */

import { createServer, type AddressInfo } from 'node:http';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { eq, ok, notOk } from './helpers.mjs';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { PermissionManager } from '../src/pairing/permissions.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { ProvisioningStore } from '../src/pairing/agentProvisioning.js';
import { RecoveryIncidentStore } from '../src/pairing/recoveryModel.js';
import { createPersistentStores } from '../src/pairing/persistentStores.js';
import { WalletSession } from '../src/pairing/walletSession.js';
import { createPairingHandler } from '../src/pairing/server.js';

const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const ADDR_A = '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8';
const ADDR_B = '3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB';
const NOW_MS = 1_000_000_000_000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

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
      if (depth === 0) return new Function(`return ${html.slice(brace, j + 1)}`)();
    }
  }
  throw new Error(`unbalanced const ${name}`);
}

const escapeHtml = new Function(`return ${extractFunctionSource('escapeHtml')}`)() as unknown as (s: unknown) => string;
const READINESS_MISSING_PLAIN = extractConstObject('READINESS_MISSING_PLAIN') as Record<string, string>;
const confirmedAccountAddress = new Function(
  `return ${extractFunctionSource('confirmedAccountAddress')}`,
)() as unknown as (w: unknown) => string | null;
const provisioningHtml = new Function(
  'escapeHtml',
  `return ${extractFunctionSource('provisioningHtml')}`,
)(escapeHtml) as unknown as (w: unknown) => string;
const readinessStateLabel = new Function(
  `return ${extractFunctionSource('readinessStateLabel')}`,
)() as unknown as (v: unknown) => string;
const readinessDetailHtml = new Function(
  'escapeHtml', 'readinessStateLabel',
  `return ${extractFunctionSource('readinessDetailHtml')}`,
)(escapeHtml, readinessStateLabel) as unknown as (w: unknown) => string;
const walletReadinessHtml = new Function(
  'escapeHtml', 'provisioningHtml', 'readinessDetailHtml', 'READINESS_MISSING_PLAIN',
  `return ${extractFunctionSource('walletReadinessHtml')}`,
)(escapeHtml, provisioningHtml, readinessDetailHtml, READINESS_MISSING_PLAIN) as unknown as (w: unknown) => string;

// ── fixtures: real SDK signatures over in-process keys ────────────────────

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

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey();
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  ok(r.ok, `pairing seeded for agent ${agentId}`);
}

async function provision(manager: AgenticWalletManager, agent: string) {
  const key = makeTestKey();
  const challenge = createWalletChallenge({ ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, action: 'provision' });
  const signature = await signMessage(AccountAddress.fromBase58(OWNER), challenge.message, key.signer as never);
  const r = await manager.provision({
    ownerWalletAddress: OWNER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
  if (!r.ok) throw new Error(`provision agent ${agent} failed: ${(r as { reason?: string }).reason}`);
  return r as { ok: true; wallet: { walletId: string; agentId: string }; created: boolean };
}

// ── rig: real pairing server over HTTP ─────────────────────────────────────

interface Rig {
  dir: string;
  port: number;
  walletAId: string;
  walletBId: string;
  keyRoot: string;
  mgr: AgenticWalletManager;
  ownerKey: ReturnType<typeof makeTestKey>;
  token: string;
  close: () => Promise<void>;
}

async function openRig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-website-e2e-'));
  const s = createPersistentStores(dir);
  const walletStore = new WalletStore({ path: join(dir, 'wallets.db') });
  const keyRoot = join(dir, 'agent-keys');
  const keyStore = new FileWalletKeyStore(keyRoot);
  const provisioningStore = new ProvisioningStore({ path: join(dir, 'provisioning.db') });
  const pairing = new PairingStore({ now: () => NOW_MS });
  await seedPairing(pairing, OWNER, '1004');
  await seedPairing(pairing, OWNER, '1005');
  const ownerKey = makeTestKey();
  const mgr = new AgenticWalletManager({
    store: walletStore, keyStore, permissions: s.permissions, pairingStore: pairing,
    provisioningStore, now: () => NOW_MS,
    // Workaround for a sibling-workstream (A) regression in progress:
    // the manager's default incident store reads `store.path`, which
    // WalletStore does not expose, so constructing without an explicit
    // incidentStore throws in `dirname(undefined)`. An in-memory store
    // is correct here: these tests never open a recovery incident.
    incidentStore: new RecoveryIncidentStore({ memory: true }),
  });
  const a = await provision(mgr, '1004');
  const b = await provision(mgr, '1005');
  const http = createServer(
    createPairingHandler({
      store: s.store,
      session: new WalletSession(),
      config: { network: CAIP2, defaultAgentId: '1004', genesisHash: GENESIS },
      getAccountInfo: async () => ownerKey.accountInfo as never,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' as const }),
      permissions: s.permissions,
      sessions: s.sessions,
      walletManager: mgr,
    }),
  );
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const port = (http.address() as AddressInfo).port;
  // The wallet reads now require a valid active owner session (Workstream
  // B): the rig issues one for the fixture owner and sends it with every
  // wallet API call below.
  const token = s.sessions.createSession({ walletAddress: OWNER, agentId: '1004', network: CAIP2, pairingId: 'pairing-1' }).token;
  const close = async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    provisioningStore.close();
    walletStore.close();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, port, walletAId: a.wallet.walletId, walletBId: b.wallet.walletId, keyRoot, mgr, ownerKey, token, close };
}

type ApiResult = { status: number; json: any };
async function api(port: number, path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<ApiResult> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? 'GET',
    headers: opts.body === undefined ? (opts.headers ?? {}) : { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

// The rig is opened once and shared by the API tests (sequential runner).
let rig: Rig | null = null;
async function getRig(): Promise<Rig> {
  if (!rig) rig = await openRig();
  return rig;
}

async function listWallets(port: number, token: string): Promise<any[]> {
  const r = await api(port, `/api/wallets?owner=${encodeURIComponent(OWNER)}`, { headers: { authorization: `Bearer ${token}` } });
  eq(r.status, 200, 'GET /api/wallets 200');
  eq(r.json.ok, true, 'GET /api/wallets ok');
  ok(Array.isArray(r.json.wallets), 'wallets is an array');
  return r.json.wallets as any[];
}

// ── 1. provisioning exposure (D integration point 4) ──────────────────────

test('01. GET /api/wallets exposes provisioning for every wallet', async () => {
  const r = await getRig();
  const wallets = await listWallets(r.port, r.token);
  eq(wallets.length, 2, 'two agent wallets listed');
  for (const w of wallets) {
    ok(w.provisioning && typeof w.provisioning === 'object', `wallet ${w.agentId} has provisioning`);
    eq(typeof w.provisioning.state, 'string', 'provisioning.state is a string');
    eq(typeof w.provisioning.detail, 'string', 'provisioning.detail is a string');
    ok('accountAddress' in w.provisioning, 'provisioning.accountAddress present');
  }
});

test('02. fresh wallets report not_started with a null address', async () => {
  const r = await getRig();
  const wallets = await listWallets(r.port, r.token);
  for (const w of wallets) {
    eq(w.provisioning.state, 'not_started', `agent ${w.agentId} not_started`);
    eq(w.provisioning.accountAddress, null, `agent ${w.agentId} address null before confirmation`);
    eq(w.accountAddress, null, `agent ${w.agentId} record address null before confirmation`);
    eq(w.paymentReady, false, `agent ${w.agentId} not payment-ready`);
    ok((w.paymentReadinessMissing as string[]).includes('account'), `agent ${w.agentId} missing account`);
  }
});

test('03. Agent A confirmed, Agent B still not_started (API-level isolation)', async () => {
  const r = await getRig();
  // Simulate exactly what the deploy script records after on-chain
  // finalization of Agent A's step-1 deployment (no broadcast here):
  // the address plus step1_deployed, same calls the deploy script
  // makes on finalization.
  const funded = r.mgr.recordFunding(r.walletAId, 0n, ADDR_A);
  eq(funded.ok, true, 'recordFunding ok');
  const deployed = r.mgr.recordDeploymentStatus(r.walletAId, 'step1_deployed', { credentialIndex: 0, threshold: 1 });
  eq(deployed.ok, true, 'recordDeploymentStatus ok');
  const wallets = await listWallets(r.port, r.token);
  const a = wallets.find((w) => w.walletId === r.walletAId);
  const b = wallets.find((w) => w.walletId === r.walletBId);
  ok(a && b, 'both wallets listed');
  eq(a.provisioning.state, 'confirmed', 'agent A confirmed');
  eq(a.provisioning.accountAddress, ADDR_A, 'agent A address is the confirmed address');
  eq(b.provisioning.state, 'not_started', 'agent B still not_started');
  eq(b.provisioning.accountAddress, null, 'agent B address still null');
  eq(a.paymentReady, false, 'agent A still not payment-ready (recovery/funding/sponsor/policy missing)');
  ok((a.paymentReadinessMissing as string[]).includes('recovery_credential'), 'agent A missing recovery_credential');
  ok((a.paymentReadinessMissing as string[]).includes('funded'), 'agent A missing funded');
  ok((a.paymentReadinessMissing as string[]).includes('sponsor'), 'agent A missing sponsor');
  ok((a.paymentReadinessMissing as string[]).includes('policy'), 'agent A missing policy');
  notOk((a.paymentReadinessMissing as string[]).includes('account'), 'agent A no longer missing account');
  notOk((a.paymentReadinessMissing as string[]).includes('agent_credential'), 'agent A no longer missing agent_credential');
  notOk((a.paymentReadinessMissing as string[]).includes('signing_key'), 'agent A no longer missing signing_key');
  notOk((a.paymentReadinessMissing as string[]).includes('signing_binding'), 'agent A no longer missing signing_binding');
});

// ── 2. no private key material on the wire ────────────────────────────────

test('04. wallet API responses carry no private key material', async () => {
  const r = await getRig();
  const wallets = await listWallets(r.port, r.token);
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletAId)}`, { headers: { authorization: `Bearer ${r.token}` } });
  eq(detail.status, 200, 'GET /api/wallet 200');
  const bodies = [JSON.stringify(wallets), JSON.stringify(detail.json)];
  for (const body of bodies) {
    notOk(/privatekey|private_key|secret|seed|mnemonic|password/i.test(body), 'no secret field names in wallet responses');
  }
  const keyFields = new Set<string>();
  const keyFieldValues: Record<string, unknown> = {};
  const collect = (v: unknown) => {
    if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (/key|binding/i.test(k)) { keyFields.add(k); keyFieldValues[k] = val; }
        collect(val);
      }
    }
  };
  collect(wallets);
  collect(detail.json);
  // Only public key hex fields carry key material; `signingKey` /
  // `signingBinding` are readiness STATE enums, not keys.
  eq([...keyFields].sort().join(','), 'recoveryPublicKeyHex,signingBinding,signingKey,signingPublicKeyHex', 'only public key fields + readiness state fields are exposed');
  ok(['stored', 'absent', 'unavailable', 'unknown'].includes(keyFieldValues['signingKey'] as string), 'signingKey is a state enum, not key material');
  ok(['verified', 'mismatch', 'rotation_pending', 'unavailable', 'unknown'].includes(keyFieldValues['signingBinding'] as string), 'signingBinding is a state enum, not key material');
  for (const f of ['signingPublicKeyHex', 'recoveryPublicKeyHex']) {
    const v = wallets[0][f];
    if (typeof v === 'string' && v) ok(/^[0-9a-f]{64}$/i.test(v), `${f} is a 64-hex public key`);
  }
});

test('05. GET /api/wallet returns only the requested wallet', async () => {
  const r = await getRig();
  const detail = await api(r.port, `/api/wallet?walletId=${encodeURIComponent(r.walletAId)}`, { headers: { authorization: `Bearer ${r.token}` } });
  eq(detail.json.wallet.walletId, r.walletAId, 'detail is wallet A');
  eq(detail.json.wallet.agentId, '1004', 'detail agent is 1004');
  notOk(JSON.stringify(detail.json).includes(r.walletBId), 'no wallet B id leaks into wallet A detail');
  ok(Array.isArray(detail.json.events), 'events array present');
  const missing = await api(r.port, '/api/wallet?walletId=w_does_not_exist', { headers: { authorization: `Bearer ${r.token}` } });
  eq(missing.status, 404, 'unknown wallet 404');
  eq(missing.json.error, 'wallet_not_found', 'unknown wallet reason');
});

// ── 3. key-store isolation (real files) ────────────────────────────────────

test('06. Agent A and Agent B keys are separate protected files', async () => {
  const r = await getRig();
  const files = readdirSync(r.keyRoot).sort();
  // One .key file per wallet, plus the key store's own audit log.
  const keyFiles = files.filter((f) => f.endsWith('.key'));
  eq(keyFiles.length, 2, 'two key files, one per wallet');
  ok(files.includes('events.jsonl'), 'key-store audit log present');
  notOk(keyFiles[0] === keyFiles[1], 'distinct key file names');
  for (const f of files) {
    const mode = statSync(join(r.keyRoot, f)).mode & 0o777;
    eq(mode, 0o600, `${f} is 0600`);
  }
  eq(statSync(r.keyRoot).mode & 0o777, 0o700, 'key root is 0700');
  const contents = keyFiles.map((f) => readFileSync(join(r.keyRoot, f), 'utf8'));
  notOk(contents[0] === contents[1], 'key file contents differ');
});

// ── 4. control route enforces real owner authorization ────────────────────

test('07. wallet control refuses unknown challenges and owner mismatch', async () => {
  const r = await getRig();
  // A well-formed (64-hex) but never-issued challenge id: the
  // unknown-challenge gate fires, not the id-format gate (400).
  const unknown = await api(r.port, '/api/wallet/control', {
    method: 'POST',
    body: { walletId: r.walletAId, ownerWalletAddress: OWNER, action: 'pause', challengeId: 'ab'.repeat(32), signature: '00' },
  });
  eq(unknown.status, 404, 'unknown challenge 404');
  eq(unknown.json.error, 'unknown challenge', 'unknown challenge reason');
  // A real challenge for the owner, but a different owner address in
  // the control call: the owner-match check fires before any signature
  // verification.
  const ch = await api(r.port, '/api/wallet/challenge', {
    method: 'POST',
    body: { ownerWalletAddress: OWNER, agentId: '1004' },
  });
  eq(ch.status, 200, 'challenge issued');
  const mismatch = await api(r.port, '/api/wallet/control', {
    method: 'POST',
    body: { walletId: r.walletAId, ownerWalletAddress: ADDR_B, action: 'pause', challengeId: ch.json.challengeId, signature: '00' },
  });
  eq(mismatch.status, 403, 'owner mismatch 403');
  eq(mismatch.json.error, 'owner_mismatch', 'owner mismatch reason');
});

test('07b. signed pause/resume round-trip works over HTTP', async () => {
  const r = await getRig();
  const control = async (action: string) => {
    const ch = await api(r.port, '/api/wallet/challenge', {
      method: 'POST',
      body: { ownerWalletAddress: OWNER, agentId: '1004' },
    });
    eq(ch.status, 200, `challenge issued for ${action}`);
    // Real owner signature over the server-issued challenge message.
    const signature = await signMessage(AccountAddress.fromBase58(OWNER), ch.json.message, r.ownerKey.signer as never);
    return api(r.port, '/api/wallet/control', {
      method: 'POST',
      body: { walletId: r.walletAId, ownerWalletAddress: OWNER, action, challengeId: ch.json.challengeId, signature },
    });
  };
  const paused = await control('pause');
  eq(paused.status, 200, 'pause 200');
  eq(paused.json.wallet.status, 'paused', 'wallet paused');
  const resumed = await control('resume');
  eq(resumed.status, 200, 'resume 200');
  // Funding was observed as 0 in test 03, so resume returns the wallet
  // to awaiting_funding (not active) — honest, not a failure.
  eq(resumed.json.wallet.status, 'awaiting_funding', 'wallet resumed to awaiting_funding');
});

// ── 5. confirmed-only address (website function, verbatim) ───────────────

test('08. confirmedAccountAddress never shows a prepared expected address', () => {
  const prepared = {
    accountAddress: ADDR_A,
    deploymentStatus: 'not_deployed',
    provisioning: { state: 'prepared', accountAddress: null, detail: 'build prepared (credential index 0, expected account ' + ADDR_A + '), nothing submitted' },
  };
  eq(confirmedAccountAddress(prepared), null, 'prepared wallet shows no address');
  const submitted = {
    accountAddress: ADDR_A,
    deploymentStatus: 'not_deployed',
    provisioning: { state: 'submitted', accountAddress: null, detail: 'deployment submitted (tx ab12), finalization not confirmed' },
  };
  eq(confirmedAccountAddress(submitted), null, 'submitted wallet shows no address');
  const confirmed = {
    accountAddress: ADDR_A,
    deploymentStatus: 'step1_deployed',
    provisioning: { state: 'confirmed', accountAddress: ADDR_A, detail: 'account confirmed on chain (wallet record)' },
  };
  eq(confirmedAccountAddress(confirmed), ADDR_A, 'confirmed wallet shows the address');
  const ready = {
    accountAddress: ADDR_A,
    deploymentStatus: 'step2_deployed',
    provisioning: { state: 'payment_ready', accountAddress: ADDR_A, detail: 'account confirmed on chain and readiness reports ready' },
  };
  eq(confirmedAccountAddress(ready), ADDR_A, 'payment-ready wallet shows the address');
});

test('09. confirmedAccountAddress falls back safely without provisioning', () => {
  eq(confirmedAccountAddress({ accountAddress: ADDR_A, deploymentStatus: 'step1_deployed' }), ADDR_A, 'old API + deployed shows address');
  eq(confirmedAccountAddress({ accountAddress: ADDR_A, deploymentStatus: 'not_deployed' }), null, 'old API + not deployed hides address');
  eq(confirmedAccountAddress({ accountAddress: ADDR_A, deploymentStatus: 'failed' }), null, 'old API + failed hides address');
  eq(confirmedAccountAddress(null), null, 'null wallet safe');
});

// ── 6. provisioning states render honestly ────────────────────────────────

test('10. provisioningHtml distinguishes prepared / submitted / failed / unknown', () => {
  const prepared = provisioningHtml({ provisioning: { state: 'prepared', accountAddress: null, detail: 'build prepared (credential index 0, expected account ' + ADDR_A + '), nothing submitted' } });
  ok(prepared.includes('nothing submitted'), 'prepared says nothing submitted');
  notOk(/confirmed on chain/i.test(prepared), 'prepared never says confirmed');
  const submitted = provisioningHtml({ provisioning: { state: 'submitted', accountAddress: null, detail: 'deployment submitted (tx ab12), finalization not confirmed — outcome unknown' } });
  ok(submitted.includes('outcome unknown'), 'submitted says outcome unknown');
  const failed = provisioningHtml({ provisioning: { state: 'failed', accountAddress: null, detail: 'provisioning failed (broadcast_rejected) — a retry is possible with a fresh attempt' } });
  ok(failed.includes('failed'), 'failed says failed');
  ok(failed.includes('broadcast_rejected'), 'failed names the reason');
  const unknown = provisioningHtml({ provisioning: { state: 'unknown', accountAddress: null, detail: 'submission outcome could not be determined — resolve before any further action' } });
  ok(unknown.includes('resolve before any further action'), 'unknown demands resolution');
  const missing = provisioningHtml({});
  ok(missing.includes('not available'), 'absent provisioning says not available');
  notOk(/payment ready/i.test(missing), 'absent provisioning never claims ready');
});

// ── 7. plain-language readiness reasons ───────────────────────────────────

const READY_WALLET = {
  walletId: 'w_a', agentId: '1004', ownerWalletAddress: OWNER, network: CAIP2,
  accountAddress: ADDR_A, signingPublicKeyHex: 'aa'.repeat(32), recoveryPublicKeyHex: 'bb'.repeat(32),
  status: 'active', fundingStatus: 'funded', balanceMicroCcd: '5000000',
  deploymentStatus: 'step2_deployed', recoveryCredentialStatus: 'verified',
  credentialIndex: 0, threshold: 1, paymentReady: true, paymentReadinessMissing: [],
  paymentReadiness: {
    ready: true, missing: [], accountAddress: ADDR_A, agentCredential: 'deployed',
    recoveryCredential: 'verified', signingBoundary: 'ok', funded: true,
    signingKey: 'stored', signingBinding: 'verified', sponsor: 'ready',
    policy: 'allowed', suspension: 'clear', network: 'testnet',
  },
  provisioning: { state: 'payment_ready', accountAddress: ADDR_A, detail: 'account confirmed on chain and readiness reports ready' },
};

const NOT_READY_WALLET = {
  ...READY_WALLET,
  walletId: 'w_b', agentId: '1005', accountAddress: null,
  deploymentStatus: 'not_deployed', recoveryCredentialStatus: 'not_installed',
  credentialIndex: null, threshold: null, fundingStatus: 'unfunded', balanceMicroCcd: '0',
  paymentReady: false,
  paymentReadinessMissing: ['account', 'agent_credential', 'recovery_credential', 'signing_key', 'signing_binding', 'funded', 'sponsor', 'policy'],
  paymentReadiness: {
    ready: false, missing: ['account', 'agent_credential', 'recovery_credential', 'signing_key', 'signing_binding', 'funded', 'sponsor', 'policy'],
    accountAddress: null, agentCredential: 'not_deployed', recoveryCredential: 'not_installed',
    signingBoundary: 'unknown', funded: false, signingKey: 'absent', signingBinding: 'unknown',
    sponsor: 'unknown', policy: 'unknown', suspension: 'clear', network: 'testnet',
  },
  provisioning: { state: 'not_started', accountAddress: null, detail: 'no provisioning attempt recorded and no account on the wallet record' },
};

test('11. walletReadinessHtml explains every missing condition in plain language', () => {
  const out = walletReadinessHtml(NOT_READY_WALLET);
  ok(out.includes('Why not ready:'), 'why-not-ready section present');
  for (const code of NOT_READY_WALLET.paymentReadinessMissing as string[]) {
    const plain = READINESS_MISSING_PLAIN[code];
    ok(plain && plain.length > 20, `plain text exists for ${code}`);
    ok(out.includes(plain), `plain explanation for ${code} is rendered`);
  }
  notOk(out.includes('Not ready: account, agent_credential'), 'no bare-code-only list anymore');
  ok(out.includes('NOT PAYMENT READY'), 'not-ready badge present');
  ok(out.includes('not started'), 'provisioning not_started shown');
});

test('12. walletReadinessHtml lists all 10 conditions with live states', () => {
  const out = walletReadinessHtml(NOT_READY_WALLET);
  for (const label of ['Account', 'Agent credential', 'Recovery credential', 'Signing key', 'Signing binding', 'Funded', 'Sponsor', 'Policy', 'Suspension', 'Network']) {
    ok(out.includes(label + ':'), `condition ${label} listed`);
  }
  ok(out.includes('Account: no account'), 'account condition shows no account');
  ok(out.includes('Recovery credential: not installed'), 'recovery condition shows not installed');
  ok(out.includes('Network: Testnet'), 'network condition shows Testnet');
  const readyOut = walletReadinessHtml(READY_WALLET);
  ok(readyOut.includes('PAYMENT READY'), 'ready wallet shows PAYMENT READY');
  notOk(readyOut.includes('Why not ready:'), 'ready wallet has no why-not-ready section');
  ok(readyOut.includes('Account: confirmed'), 'ready wallet account confirmed');
  ok(readyOut.includes('Recovery credential: verified'), 'ready wallet recovery verified');
  ok(readyOut.includes('payment ready'), 'ready wallet provisioning payment_ready shown');
});

test('13. readinessStateLabel covers every readiness value', () => {
  for (const v of ['deployed', 'not_deployed', 'verified', 'installed_unverified', 'not_installed', 'stored', 'absent', 'unavailable', 'mismatch', 'rotation_pending', 'ready', 'allowed', 'denied', 'clear', 'suspended', 'revoked', 'recovery_required', 'testnet', 'wrong_network', 'unknown']) {
    const label = readinessStateLabel(v);
    ok(typeof label === 'string' && label.length > 0 && label !== 'undefined', `label for ${v}`);
    notOk(label.includes('_'), `label for ${v} has no underscores`);
  }
  eq(readinessStateLabel('installed_unverified'), 'installed — not verified', 'installed_unverified reads honestly');
});

// ── 8. detail view + owner/agent separation (static, verbatim HTML) ──────

test('14. per-agent detail view exists and is guarded', () => {
  ok(html.includes('id="agent-wallet-detail-panel"'), 'detail panel exists');
  ok(html.includes('function showAgentWalletDetail(walletId)'), 'detail loader exists');
  ok(html.includes('function fetchAgentWallet(walletId)'), 'detail fetch exists');
  ok(html.includes("href=\"#/agents/${escapeHtml(w.walletId)}\""), 'each agent card links to its own detail view');
  ok(html.includes('w.ownerWalletAddress !== owner.account'), 'detail refuses another owner\'s wallet');
  ok(html.includes('w.walletId !== walletId'), 'detail refuses a mismatched wallet');
  ok(html.includes("loadAgentsPage(subParam)"), 'router passes the sub-route to the agents page');
  ok(html.includes('GET /api/wallet?walletId='), 'detail fetches the real wallet endpoint');
});

test('15. detail rendering never touches private key material', () => {
  const detailStart = html.indexOf('function showAgentWalletDetail(walletId)');
  ok(detailStart >= 0, 'detail function found');
  const detailEnd = html.indexOf('/* =========================================================================', detailStart);
  const detailBody = html.slice(detailStart, detailEnd > detailStart ? detailEnd : detailStart + 8000);
  notOk(/privateKey|private_key|\.secret|mnemonic|seedPhrase/i.test(detailBody), 'detail renderer references no secret field');
  ok(detailBody.includes('shortKeyHex(w.signingPublicKeyHex)'), 'detail shows short public signing key');
  ok(detailBody.includes('shortKeyHex(w.recoveryPublicKeyHex)'), 'detail shows short public recovery key');
});

test('16. Wallet page keeps the owner identity wallet separate from agent wallets', () => {
  ok(html.includes('owner identity wallet'), 'owner identity wallet is named as such');
  ok(html.includes('id="agent-wallets-mount"'), 'agent wallets have their own mount');
  ok(html.includes('never mixed'), 'separation is stated on the page');
  ok(html.includes('Balances come from the backend wallet records'), 'agent balances sourced from backend records');
  const walletPageStart = html.indexOf('PAGE 5: #/wallet');
  const walletPageEnd = html.indexOf('PAGE 6', walletPageStart);
  const walletPage = html.slice(walletPageStart, walletPageEnd > walletPageStart ? walletPageEnd : walletPageStart + 4000);
  ok(walletPage.includes('Concordium Account Session'), 'owner session card present');
  ok(walletPage.includes('Agent Wallets'), 'agent wallets section present');
});

test('17. no nonfunctional recovery button is presented as working', () => {
  // There is no rotate / recover button anywhere: recovery is honestly
  // described as unavailable until the backend provides a path.
  notOk(/>Recover</.test(html), 'no Recover button');
  notOk(/>Rotate key</.test(html), 'no Rotate button');
  ok(html.includes('Recovery requires a backend re-provision path — not yet available'), 'recovery gap stated honestly');
  ok(html.includes('data-action="pause"'), 'pause is a real control action');
  ok(html.includes('data-action="revoke"'), 'revoke is a real control action');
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
if (rig) await rig.close();
console.log(`\nagent-website-integration: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
