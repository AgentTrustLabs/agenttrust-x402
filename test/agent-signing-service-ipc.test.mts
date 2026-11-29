/**
 * Agent signing service IPC tests — real socket, real separate process.
 *
 * This suite has TWO modes, chosen by the runner's UID:
 *
 * - Non-root (CI, e.g. run as `ubuntu`): the full suite — a real
 *   `scripts/agent-signing-service.mts` child process is spawned, the
 *   manager provisions and signs through the socket, the service is killed
 *   and restarted, and keys are proven to persist across the restart.
 * - Root (this sandbox): the service refuses uid 0 peers BY DESIGN (a
 *   root client could read the key files directly, so the socket must not
 *   serve it), and no non-root user can read this repository, so the
 *   success path cannot execute here. The suite proves the refusal over a
 *   real socket and then exits 3 (SKIPPED) with the reason — it never
 *   fakes a pass for the unexecuted success path. Run it as a non-root
 *   user that can read the repo (CI) for full coverage.
 *
 * Offline. No node, no transaction, no broadcast.
 */

import { eq, ok } from './helpers.mjs';
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { AgentSigningServiceClient } from '../src/pairing/agentSigningService.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SECRET = randomBytes(32).toString('hex');
const UID = process.getuid?.() ?? 0;
const IS_ROOT = UID === 0;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeTestKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = {
    async sign(digest: ArrayBuffer) {
      return { 0: { 0: edSign(null, Buffer.from(digest), privateKey).toString('hex') } };
    },
    getSignatureCount() { return 1n; },
  };
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

function pairedStore() {
  return new PairingStore({ now: () => 1_000_000_000_000 });
}

async function seedPairing(store: PairingStore, walletAddress: string, agentId: string) {
  const c = store.issueChallenge(agentId, CAIP2);
  const { signer, accountInfo } = makeTestKey();
  const sig = await signMessage(AccountAddress.fromBase58(walletAddress), c.message, signer as never);
  const r = await store.verifyAndPair({
    agentId, walletAddress, challengeId: c.id, signature: sig, accountInfo: accountInfo as never,
    network: CAIP2, verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
  });
  return r.ok;
}

async function provision(manager: AgenticWalletManager, agent: string) {
  const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, action: 'provision' });
  const key = makeTestKey();
  const signature = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, key.signer as never);
  return manager.provision({
    ownerWalletAddress: SENDER, agentId: agent, network: CAIP2, genesisHash: GENESIS, pairingId: 'pairing-1',
    challenge, signature, accountInfo: key.accountInfo as never,
  });
}

function verifySignature(publicKeyHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const pubKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
  return edVerify(null, Buffer.from(digest), pubKey, Buffer.from(sigHex, 'hex'));
}

function startService(socketPath: string, keyRoot: string, allowedUid: number = UID, env: Record<string, string | undefined> = {}): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/agent-signing-service.mts', socketPath, CAIP2, String(allowedUid), keyRoot], {
      cwd: ROOT,
      env: { ...process.env, AGENT_SIGNING_SECRET: SECRET, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`service did not start in 30 s: stdout=${out} stderr=${err}`)), 30_000);
    child.stdout?.on('data', (c) => {
      out += c.toString();
      if (out.includes('listening')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr?.on('data', (c) => { err += c.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`service exited early with code ${code}: ${err}`));
    });
  });
}

async function stopService(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already dead */ } resolve(); }, 5000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

function managerOverSocket(dir: string, socketPath: string, pairing: PairingStore) {
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET });
  const mgr = new AgenticWalletManager({ store, keyStore: client, pairingStore: pairing, now: () => 1_000_000_000_000 });
  return { store, client, mgr };
}

// ── root mode: prove the refusal, then skip ─────────────────────────────────
//
// NOTE: the service MUST be a separate process here. The client is
// synchronous (execFileSync) and would block this process's event loop —
// an in-process service in the same process could never answer, and the
// client would time out instead of receiving the refusal. The production
// topology is exactly this: service in its own process, client in the
// pairing server process.

if (IS_ROOT) {
  test('01. uid 0 is refused over a REAL socket by a separate service process (peer check, by design)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-root-'));
    let child: ChildProcess | null = null;
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      // The service runs as root but only serves uid 1000; the root client
      // is refused (uid 0 is refused outright, before any key operation).
      child = await startService(socketPath, join(dir, 'keys'), 1000);
      const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET });
      let threw = false;
      try {
        client.ensure('w_' + '11'.repeat(12));
      } catch (e) {
        threw = true;
        ok(/agent_signing_protocol_error: unauthorized_peer/.test((e as Error).message), 'refusal reason is unauthorized_peer');
      }
      ok(threw, 'root client is refused');
    } finally {
      if (child) await stopService(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });
} else {
  // ── full mode: real separate service process ─────────────────────────────

  test('01. separate service process: provision + sign through the socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-'));
    let child: ChildProcess | null = null;
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      const keyRoot = join(dir, 'keys');
      child = await startService(socketPath, keyRoot);
      const pairing = pairedStore();
      await seedPairing(pairing, SENDER, 'agent-1');
      const { store, mgr } = managerOverSocket(dir, socketPath, pairing);
      const p = await provision(mgr, 'agent-1');
      eq(p.ok, true, 'provisioned through the service');
      const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
      const pubkey = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
      ok(existsSync(join(keyRoot, `${walletId}.key`)), 'key file created by the SERVICE process');
      eq((statSync(join(keyRoot, `${walletId}.key`)).mode & 0o777), 0o600, 'key file 0o600');
      // The digest must be 32 bytes (64 hex) — the protocol rejects anything
      // shorter as invalid_digest, and real transaction digests are 32 bytes.
      const digest = new Uint8Array(32).fill(4);
      const sig = mgr.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
      eq(sig.ok, true, 'signed through the service');
      ok(verifySignature(pubkey, digest, (sig as { signature: { 0: { 0: string } } }).signature[0][0]), 'signature verifies');
      store.close();
    } finally {
      if (child) await stopService(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('02. keys survive a service restart (same key root, same public key)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-'));
    let child: ChildProcess | null = null;
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      const keyRoot = join(dir, 'keys');
      const pairing = pairedStore();
      await seedPairing(pairing, SENDER, 'agent-1');
      child = await startService(socketPath, keyRoot);
      const { store: s1, mgr: m1 } = managerOverSocket(dir, socketPath, pairing);
      const p = await provision(m1, 'agent-1');
      const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
      const pubkey = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
      s1.close();
      await stopService(child);
      child = null;

      child = await startService(socketPath, keyRoot);
      const { store: s2, mgr: m2 } = managerOverSocket(dir, socketPath, pairing);
      eq(m2.get(walletId)!.signingPublicKeyHex, pubkey, 'same public key after restart');
      // 32-byte digest (64 hex) — the protocol rejects anything shorter.
      const digest = new Uint8Array(32).fill(8);
      const sig = m2.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
      eq(sig.ok, true, 'signs after restart');
      ok(verifySignature(pubkey, digest, (sig as { signature: { 0: { 0: string } } }).signature[0][0]), 'signature verifies against the persisted key');
      s2.close();
    } finally {
      if (child) await stopService(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('03. service down → signDigest fails closed (no signature)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-'));
    let child: ChildProcess | null = null;
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      const keyRoot = join(dir, 'keys');
      const pairing = pairedStore();
      await seedPairing(pairing, SENDER, 'agent-1');
      child = await startService(socketPath, keyRoot);
      const { store, mgr } = managerOverSocket(dir, socketPath, pairing);
      const p = await provision(mgr, 'agent-1');
      const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
      await stopService(child);
      child = null;
      let threw = false;
      try {
        mgr.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest: new Uint8Array([1]), params: {} });
      } catch (e) {
        threw = true;
        ok(/signing_service_unavailable/.test((e as Error).message), 'transport failure named');
      }
      ok(threw, 'throws when the service is down');
      store.close();
    } finally {
      if (child) await stopService(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('04. wrong peer UID is refused over the socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-'));
    let child: ChildProcess | null = null;
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      // The service serves a different UID than this runner's; the client
      // is refused before any key operation. (A separate process, for the
      // same reason as the root-mode test: the synchronous client would
      // block an in-process service's event loop.)
      child = await startService(socketPath, join(dir, 'keys'), UID === 1 ? 2 : 1);
      const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET });
      let threw = false;
      try {
        client.ensure('w_' + '11'.repeat(12));
      } catch (e) {
        threw = true;
        ok(/agent_signing_protocol_error: unauthorized_peer/.test((e as Error).message), 'refusal reason');
      }
      ok(threw, 'wrong-UID client is refused');
    } finally {
      if (child) await stopService(child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('05. the service script refuses to start without its secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenttrust-ipc-'));
    try {
      const socketPath = join(dir, 'agent-signing.sock');
      const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/agent-signing-service.mts', socketPath, CAIP2, String(UID), join(dir, 'keys')], {
        cwd: ROOT,
        env: { ...process.env, AGENT_SIGNING_SECRET: undefined },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let err = '';
      child.stderr?.on('data', (c) => { err += c.toString(); });
      const code = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* noop */ } resolve(null); }, 15_000);
        child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
      });
      eq(code, 2, 'exits 2 without a secret');
      ok(/AGENT_SIGNING_SECRET/.test(err), 'stderr names the missing secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ── runner ───────────────────────────────────────────────────────────────────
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
if (IS_ROOT) {
  console.log(`\nagent-signing-service-ipc: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
  console.log('SKIPPED (exit 3): full IPC success path requires a non-root runner — uid 0 is refused by the service BY DESIGN and no non-root user can read this repository in this sandbox. Run as a non-root user that can read the repo (CI: the runner maps ipc suites via sudo -u ubuntu).');
  process.exit(failed ? 1 : 3);
}
console.log(`\nagent-signing-service-ipc: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
