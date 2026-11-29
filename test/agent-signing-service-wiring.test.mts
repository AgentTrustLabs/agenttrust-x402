/**
 * Agent signing service wiring tests — the launcher path.
 *
 * Covers what the socket-level suite does not: the pairing server
 * launcher's `ensureAgentSigningService` wiring (spawn / probe / reuse /
 * stale-socket / fail-closed), the launcher's own startup failures
 * (missing secret, uid 0, refusing peer), service lifecycle and socket
 * permissions over a REAL separate process, timeout and service-
 * unavailable behaviour of the client, and the manager-level proof that
 * the payment path cannot sign when the service is down.
 *
 * Two modes, like `agent-signing-service-ipc.test.mts`:
 * - Root (this sandbox): the service refuses uid 0 peers BY DESIGN, so
 *   the success path (a probe that answers, a sign through the socket)
 *   cannot execute here. Root-runnable tests prove the refusal, the
 *   lifecycle, the permissions, the fail-closed paths, and the launcher
 *   failures; non-root-only tests are reported SKIPPED, never faked.
 * - Non-root (CI, e.g. run as `ubuntu`): the full wiring — spawn, probe,
 *   reuse, provision + sign through the helper-wired manager, restart
 *   persistence.
 *
 * Offline. No node, no transaction, no broadcast. Temp dirs only; the
 * launcher tests point AGENTTRUST_STATE_DB / AGENTTRUST_WALLET_DB at a
 * temp dir and never touch the repo's real state.
 */

import { eq, ok } from './helpers.mjs';
import { randomBytes, createPublicKey, verify as edVerify } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AccountAddress, signMessage } from '@concordium/web-sdk';
import { makeFakeAccountInfo } from '../services/facilitator/src/senderVerifier.js';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { PairingStore } from '../src/pairing/pairing.js';
import { WalletStore } from '../src/pairing/walletStore.js';
import { AgenticWalletManager, createWalletChallenge } from '../src/pairing/agenticWallet.js';
import { FileWalletKeyStore } from '../src/pairing/walletSigner.js';
import {
  AgentSigningServiceClient,
  createAgentSigningService,
  ensureAgentSigningService,
  mintAgentSigningAuthorization,
} from '../src/pairing/agentSigningService.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const SENDER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const SECRET = randomBytes(32).toString('hex');
const UID = process.getuid?.() ?? 0;
const IS_ROOT = UID === 0;
/** UID the spawned service accepts: the runner's own UID, or 1000 when root (so root is refused). */
const SERVICE_UID = IS_ROOT ? 1000 : UID;
const WALLET_A = 'w_' + '11'.repeat(12);
const NOW_MS = 1_782_720_000_000;

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);
const skipped: string[] = [];

class TestSkipped extends Error {}
function skipIfRoot(name: string): void {
  if (IS_ROOT) {
    skipped.push(name);
    throw new TestSkipped('requires a non-root runner (uid 0 is refused by the service by design)');
  }
}

function throwsAsync(fn: () => Promise<unknown> | unknown, match: RegExp, label: string): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => {
        throw new Error(`${label} (expected a throw matching ${match})`);
      },
      (e) => {
        ok(match.test((e as Error).message), `${label} — got: ${(e as Error).message}`);
      },
    );
}

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Spawn the real harness directly (mirrors the helper's spawn argv). */
function startService(socketPath: string, keyRoot: string, allowedUid: number): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['node_modules/tsx/dist/cli.mjs', 'scripts/agent-signing-service.mts', socketPath, CAIP2, String(allowedUid), keyRoot],
      { cwd: ROOT, env: { ...process.env, AGENT_SIGNING_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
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
    child.stderr?.on('data', (c) => {
      err += c.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`service exited early with code ${code}: ${err}`));
    });
  });
}

async function stopService(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already dead */
      }
      resolve(null);
    }, 5000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve(child.exitCode);
    }
  });
  return code;
}

function pidGone(pid: number | undefined): boolean {
  if (pid === undefined) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Run the pairing server launcher once, with a temp state dir, and capture its exit. */
function runLauncher(env: Record<string, string | undefined>, timeoutMs = 30_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries({
      ...process.env,
      // Facilitator config (staging-facilitator-isolation): the launcher
      // requires an explicit AGENTTRUST_FACILITATOR_URL and refuses to
      // start without one. These wiring tests exercise the SIGNING
      // service, not the facilitator config, so they declare a local env
      // with a dead-port URL — the config check passes and the launcher
      // proceeds to the signing-secret / uid / peer checks under test.
      // The facilitator config itself is covered by
      // test/staging-facilitator-isolation.test.mts. Port 9 (discard) is
      // never a facilitator; the URL is never probed here because the
      // launcher fails at the signing-service stage first.
      AGENTTRUST_ENV: 'local',
      AGENTTRUST_FACILITATOR_URL: 'http://127.0.0.1:9',
      AGENTTRUST_OWNER_PRIMARY_ACCOUNT: '3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf',
      ...env,
    })) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/pairing-server.mts'], {
      cwd: ROOT,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr?.on('data', (c) => {
      stderr += c.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* noop */
      }
      resolve({ code: null, stdout, stderr: stderr + '\n[TIMEOUT: launcher did not exit]' });
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ── 1. helper argument validation (no spawn) ─────────────────────────────────

test('01. helper refuses to start without a secret', async () => {
  await throwsAsync(
    () =>
      ensureAgentSigningService({
        socketPath: '/tmp/never.sock',
        network: CAIP2,
        allowedUid: 1000,
        keyRoot: '/tmp/never-keys',
        authorizationSecret: '',
      }),
    /AGENT_SIGNING_SECRET is required/,
    'missing secret names the env var',
  );
});

test('02. helper refuses a short secret', async () => {
  await throwsAsync(
    () =>
      ensureAgentSigningService({
        socketPath: '/tmp/never.sock',
        network: CAIP2,
        allowedUid: 1000,
        keyRoot: '/tmp/never-keys',
        authorizationSecret: 'aa'.repeat(16),
      }),
    /AGENT_SIGNING_SECRET is required/,
    '32-hex secret is not enough',
  );
});

test('03. helper refuses uid 0', async () => {
  await throwsAsync(
    () =>
      ensureAgentSigningService({
        socketPath: '/tmp/never.sock',
        network: CAIP2,
        allowedUid: 0,
        keyRoot: '/tmp/never-keys',
        authorizationSecret: SECRET,
      }),
    /uid 0/,
    'uid 0 refused with a clear reason',
  );
});

test('04. helper refuses a non-integer allowedUid', async () => {
  await throwsAsync(
    () =>
      ensureAgentSigningService({
        socketPath: '/tmp/never.sock',
        network: CAIP2,
        allowedUid: Number.NaN,
        keyRoot: '/tmp/never-keys',
        authorizationSecret: SECRET,
      }),
    /allowedUid must be a positive integer/,
    'NaN uid refused',
  );
});

// ── 2. launcher startup failures ─────────────────────────────────────────────

test('05. launcher fails startup without AGENT_SIGNING_SECRET', async () => {
  const dir = tmpDir('agenttrust-wiring-launcher-');
  try {
    const r = await runLauncher({
      AGENT_SIGNING_SECRET: undefined,
      AGENTTRUST_STATE_DB: join(dir, 'state.sqlite'),
      AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
      AGENTTRUST_SIGNING_SOCKET: join(dir, 'agent-signing.sock'),
      AGENTTRUST_PAIRING_PORT: '4599',
    });
    eq(r.code, 1, 'launcher exits 1');
    ok(/AGENT_SIGNING_SECRET is required/.test(r.stderr), `stderr names the missing env var — got: ${r.stderr.slice(0, 400)}`);
    ok(!/pairing server on http/.test(r.stdout), 'no server started');
    ok(!existsSync(join(dir, 'agent-signing.sock')), 'no signing socket created');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('06. launcher fails startup as root (uid 0 refused)', async () => {
  if (!IS_ROOT) {
    skipped.push('06. launcher fails startup as root (uid 0 refused)');
    throw new TestSkipped('only meaningful when run as root');
  }
  const dir = tmpDir('agenttrust-wiring-launcher-');
  try {
    const r = await runLauncher({
      AGENT_SIGNING_SECRET: SECRET,
      AGENTTRUST_STATE_DB: join(dir, 'state.sqlite'),
      AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
      AGENTTRUST_SIGNING_SOCKET: join(dir, 'agent-signing.sock'),
      AGENTTRUST_PAIRING_PORT: '4599',
    });
    eq(r.code, 1, 'launcher exits 1');
    ok(/uid 0/.test(r.stderr), `stderr names the uid-0 refusal — got: ${r.stderr.slice(0, 400)}`);
    ok(!/pairing server on http/.test(r.stdout), 'no server started');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('07. launcher with a refusing peer fails startup and leaves no service behind', async () => {
  if (!IS_ROOT) {
    skipped.push('07. launcher with a refusing peer fails startup and leaves no service behind');
    throw new TestSkipped('only meaningful when run as root');
  }
  const dir = tmpDir('agenttrust-wiring-launcher-');
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const r = await runLauncher({
      AGENT_SIGNING_SECRET: SECRET,
      AGENTTRUST_SIGNING_ALLOWED_UID: '1000',
      AGENTTRUST_STATE_DB: join(dir, 'state.sqlite'),
      AGENTTRUST_WALLET_DB: join(dir, 'wallets.db'),
      AGENTTRUST_SIGNING_SOCKET: socketPath,
      AGENTTRUST_PAIRING_PORT: '4599',
    });
    eq(r.code, 1, 'launcher exits 1');
    ok(/unauthorized_peer/.test(r.stderr), `stderr names the refusal — got: ${r.stderr.slice(0, 500)}`);
    ok(!/pairing server on http/.test(r.stdout), 'no server started');
    ok(!existsSync(socketPath), 'spawned service was killed and its socket unlinked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 3. service lifecycle + socket permissions over a real socket ────────────

test('08. service lifecycle: socket 0o660, key dir 0o700, clean stop, child reaped, socket gone', async () => {
  const dir = tmpDir('agenttrust-wiring-lifecycle-');
  let child: ChildProcess | null = null;
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const keyRoot = join(dir, 'keys');
    child = await startService(socketPath, keyRoot, SERVICE_UID);
    ok(existsSync(socketPath), 'socket file created');
    eq(statSync(socketPath).mode & 0o777, 0o660, 'socket 0o660');
    eq(statSync(keyRoot).mode & 0o777, 0o700, 'key dir 0o700');
    const pid = child.pid;
    const code = await stopService(child);
    eq(code, 0, 'clean exit 0 on SIGTERM');
    ok(pidGone(pid), 'child reaped (no zombie)');
    ok(!existsSync(socketPath), 'socket unlinked on clean close');
    child = null;
  } finally {
    if (child) await stopService(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('09. unauthorized peer is refused over a real socket', async () => {
  if (!IS_ROOT) {
    skipped.push('09. unauthorized peer is refused over a real socket');
    throw new TestSkipped('only meaningful when run as root (non-root mode uses the success path instead)');
  }
  const dir = tmpDir('agenttrust-wiring-peer-');
  let child: ChildProcess | null = null;
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    child = await startService(socketPath, join(dir, 'keys'), 1000);
    const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET });
    let threw = false;
    try {
      client.has(WALLET_A);
    } catch (e) {
      threw = true;
      ok(/agent_signing_protocol_error: unauthorized_peer/.test((e as Error).message), `refusal reason is unauthorized_peer — got: ${(e as Error).message}`);
    }
    ok(threw, 'root client is refused');
  } finally {
    if (child) await stopService(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. ensure() refuses a listening service that rejects this peer and leaves it running', async () => {
  if (!IS_ROOT) {
    skipped.push('10. ensure() refuses a listening service that rejects this peer and leaves it running');
    throw new TestSkipped('only meaningful when run as root');
  }
  const dir = tmpDir('agenttrust-wiring-reuse-');
  let child: ChildProcess | null = null;
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const keyRoot = join(dir, 'keys');
    child = await startService(socketPath, keyRoot, 1000);
    await throwsAsync(
      () =>
        ensureAgentSigningService({
          socketPath,
          network: CAIP2,
          allowedUid: 1000,
          keyRoot,
          authorizationSecret: SECRET,
        }),
      /refuses this peer/,
      'helper refuses to spawn a second service',
    );
    // The original service is untouched: still listening, still refusing root.
    ok(existsSync(socketPath), 'original socket still there (not stolen)');
    const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET });
    let threw = false;
    try {
      client.has(WALLET_A);
    } catch (e) {
      threw = true;
      ok(/unauthorized_peer/.test((e as Error).message), 'original service still refuses root');
    }
    ok(threw, 'original service still alive');
  } finally {
    if (child) await stopService(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11. stale socket is unlinked and a fresh service is spawned', async () => {
  const dir = tmpDir('agenttrust-wiring-stale-');
  let handle: Awaited<ReturnType<typeof ensureAgentSigningService>> | null = null;
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const keyRoot = join(dir, 'keys');
    // A SIGKILLed listener leaves a stale socket file behind (a clean
    // server.close() unlinks it, so a dummy server that exits normally
    // cannot produce one — exactly what a crashed service leaves).
    const dummy = spawn(process.execPath, ['-e', 'require("net").createServer(()=>{}).listen(process.argv[1])', socketPath], {
      stdio: 'ignore',
    });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(socketPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      ok(existsSync(socketPath), 'stale socket file present');
      dummy.kill('SIGKILL');
      await new Promise<void>((resolve) => dummy.on('exit', () => resolve()));
      ok(existsSync(socketPath), 'stale socket survives the SIGKILL');
    } finally {
      try {
        dummy.kill('SIGKILL');
      } catch {
        /* already dead */
      }
    }
    if (IS_ROOT) {
      // As root the fresh service still refuses us — but the stale socket
      // must have been unlinked and a child spawned (then killed on refusal).
      await throwsAsync(
        () =>
          ensureAgentSigningService({
            socketPath,
            network: CAIP2,
            allowedUid: 1000,
            keyRoot,
            authorizationSecret: SECRET,
          }),
        /unauthorized_peer/,
        'fresh service refuses root',
      );
      ok(!existsSync(socketPath), 'spawned service was killed and its socket unlinked');
    } else {
      handle = await ensureAgentSigningService({
        socketPath,
        network: CAIP2,
        allowedUid: UID,
        keyRoot,
        authorizationSecret: SECRET,
      });
      ok(handle.spawned, 'fresh service spawned after the stale socket');
      ok(handle.child !== null, 'child handle kept');
      eq(handle.client.has(WALLET_A), false, 'probe answers on the fresh service');
    }
  } finally {
    if (handle) await handle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. timeout + service unavailable (client fail-closed) ───────────────────

test('12. timeout: a silent socket fails closed within the configured timeout', async () => {
  const dir = tmpDir('agenttrust-wiring-timeout-');
  const socketPath = join(dir, 'silent.sock');
  const server: NetServer = createNetServer(() => {
    /* accept and never answer */
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  try {
    const client = new AgentSigningServiceClient({ socketPath, authorizationSecret: SECRET, timeoutMs: 200 });
    const started = Date.now();
    let threw = false;
    try {
      client.has(WALLET_A);
    } catch (e) {
      threw = true;
      ok(/signing_service_unavailable/.test((e as Error).message), `timeout surfaces as signing_service_unavailable — got: ${(e as Error).message}`);
    }
    ok(threw, 'silent service fails closed');
    ok(Date.now() - started < 5000, `bounded: ${Date.now() - started} ms`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. service unavailable: every operation fails closed on a dead socket', async () => {
  const dir = tmpDir('agenttrust-wiring-down-');
  try {
    const client = new AgentSigningServiceClient({
      socketPath: join(dir, 'no-such.sock'),
      authorizationSecret: SECRET,
      timeoutMs: 1000,
    });
    for (const [name, fn] of [
      ['has', () => client.has(WALLET_A)],
      ['ensure', () => client.ensure(WALLET_A)],
      ['load', () => client.load(WALLET_A)],
    ] as const) {
      let threw = false;
      try {
        fn();
      } catch (e) {
        threw = true;
        ok(/signing_service_unavailable/.test((e as Error).message), `${name} fails closed — got: ${(e as Error).message}`);
      }
      ok(threw, `${name} throws when the service is down`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('14. payment path cannot sign when the service is down', async () => {
  const dir = tmpDir('agenttrust-wiring-nosign-');
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  try {
    const deadClient = new AgentSigningServiceClient({
      socketPath: join(dir, 'no-such.sock'),
      authorizationSecret: SECRET,
      timeoutMs: 1000,
    });
    const mgr = new AgenticWalletManager({ store, keyStore: deadClient });
    // Seed a funded, active wallet record directly (provisioning itself
    // needs the service, so the record is inserted, not provisioned).
    store.save(
      {
        walletId: WALLET_A,
        agentId: 'agent-1',
        ownerWalletAddress: SENDER,
        network: CAIP2,
        genesisHash: GENESIS,
        accountAddress: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
        signingPublicKeyHex: 'aa'.repeat(32),
        status: 'active',
        fundingStatus: 'funded',
        balanceMicroCcd: '1000000',
        createdAt: 1_000_000_000_000,
        updatedAt: 1_000_000_000_000,
        deploymentStatus: 'step2_deployed',
        recoveryCredentialStatus: 'verified',
        credentialIndex: 0,
        threshold: 1,
        recoveryPublicKeyHex: 'bb'.repeat(32),
        agentCredentialId: null,
        recoveryCredentialId: null,
        pendingSigningPublicKeyHex: null,
      },
      'wallet_provisioned',
      'seeded by test',
    );
    let threw = false;
    try {
      mgr.signDigest({
        walletId: WALLET_A,
        agentId: 'agent-1',
        ownerWalletAddress: SENDER,
        network: CAIP2,
        digest: new Uint8Array(32).fill(7),
        params: { recipient: '3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8', amountMicroCcd: '1' },
      });
    } catch (e) {
      threw = true;
      ok(/signing_service_unavailable/.test((e as Error).message), `sign throws signing_service_unavailable — got: ${(e as Error).message}`);
    }
    ok(threw, 'signDigest throws when the service is down (no signature produced)');
    eq(
      store.events(WALLET_A).filter((ev) => ev.event === 'wallet_signed').length,
      0,
      'no wallet_signed event recorded',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. authorization + key-file behaviour through the service build ─────────

test('15. replay: an authorization is single-use', async () => {
  const keyRoot = tmpDir('agenttrust-wiring-replay-');
  try {
    const svc = createAgentSigningService({
      keyStore: new FileWalletKeyStore(keyRoot),
      network: CAIP2,
      allowedUid: 1000,
      authorizationSecret: SECRET,
      now: () => NOW_MS,
    });
    const created = await svc.operate({ protocolVersion: 1, requestId: 'c1', operation: 'create_key', walletId: WALLET_A });
    eq(created.outcome, 'ok', 'key created');
    const digest = 'cd'.repeat(32);
    const token = mintAgentSigningAuthorization(SECRET, WALLET_A, digest, NOW_MS + 60_000, NOW_MS);
    const first = await svc.operate({ protocolVersion: 1, requestId: 's1', operation: 'sign', walletId: WALLET_A, digest, authorization: token });
    eq(first.outcome, 'ok', 'first use signs');
    const second = await svc.operate({ protocolVersion: 1, requestId: 's2', operation: 'sign', walletId: WALLET_A, digest, authorization: token });
    eq(second.outcome, 'rejected', 'second use rejected');
    eq(second.reason, 'authorization_replayed', 'reason is authorization_replayed');
  } finally {
    rmSync(keyRoot, { recursive: true, force: true });
  }
});

test('16. wrong secret: sign is rejected (HMAC auth)', async () => {
  const keyRoot = tmpDir('agenttrust-wiring-auth-');
  try {
    const svc = createAgentSigningService({
      keyStore: new FileWalletKeyStore(keyRoot),
      network: CAIP2,
      allowedUid: 1000,
      authorizationSecret: SECRET,
      now: () => NOW_MS,
    });
    await svc.operate({ protocolVersion: 1, requestId: 'c1', operation: 'create_key', walletId: WALLET_A });
    const digest = 'cd'.repeat(32);
    const forged = mintAgentSigningAuthorization(randomBytes(32).toString('hex'), WALLET_A, digest, NOW_MS + 60_000, NOW_MS);
    const r = await svc.operate({ protocolVersion: 1, requestId: 's1', operation: 'sign', walletId: WALLET_A, digest, authorization: forged });
    eq(r.outcome, 'rejected', 'forged authorization rejected');
    eq(r.reason, 'authorization_invalid', 'reason is authorization_invalid');
  } finally {
    rmSync(keyRoot, { recursive: true, force: true });
  }
});

test('17. key files created through the service are 0o600 in a 0o700 dir', async () => {
  const keyRoot = tmpDir('agenttrust-wiring-keyperm-');
  try {
    const svc = createAgentSigningService({
      keyStore: new FileWalletKeyStore(keyRoot),
      network: CAIP2,
      allowedUid: 1000,
      authorizationSecret: SECRET,
      now: () => NOW_MS,
    });
    const r = await svc.operate({ protocolVersion: 1, requestId: 'c1', operation: 'create_key', walletId: WALLET_A });
    eq(r.outcome, 'ok', 'key created');
    eq(statSync(keyRoot).mode & 0o777, 0o700, 'key dir 0o700');
    const keyFile = join(keyRoot, `${WALLET_A}.key`);
    ok(existsSync(keyFile), 'key file created by the service');
    eq(statSync(keyFile).mode & 0o777, 0o600, 'key file 0o600');
  } finally {
    rmSync(keyRoot, { recursive: true, force: true });
  }
});

// ── 6. non-root only: the success path through the wiring ──────────────────

test('18. ensure() spawns, probes, and reuses a running service', async () => {
  skipIfRoot('18. ensure() spawns, probes, and reuses a running service');
  const dir = tmpDir('agenttrust-wiring-reuse-ok-');
  let first: Awaited<ReturnType<typeof ensureAgentSigningService>> | null = null;
  let second: Awaited<ReturnType<typeof ensureAgentSigningService>> | null = null;
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const keyRoot = join(dir, 'keys');
    first = await ensureAgentSigningService({
      socketPath,
      network: CAIP2,
      allowedUid: UID,
      keyRoot,
      authorizationSecret: SECRET,
    });
    ok(first.spawned, 'first call spawns');
    ok(first.child !== null, 'child handle kept');
    eq(first.client.has(WALLET_A), false, 'probe answers on the spawned service');
    second = await ensureAgentSigningService({
      socketPath,
      network: CAIP2,
      allowedUid: UID,
      keyRoot,
      authorizationSecret: SECRET,
    });
    ok(!second.spawned, 'second call reuses (no second service)');
    eq(second.child, null, 'no child for a reused service');
    eq(second.client.has(WALLET_A), false, 'reused service answers');
    await second.stop();
    eq(first.client.has(WALLET_A), false, 'stopping a reused handle leaves the service running');
    await first.stop();
    ok(pidGone(first.child?.pid), 'spawned child reaped after stop');
    ok(!existsSync(socketPath), 'socket unlinked after stop');
    first = null;
  } finally {
    if (second) await second.stop().catch(() => {});
    if (first) await first.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTestKey() {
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
  return { signer, accountInfo: makeFakeAccountInfo({ address: SENDER, verifyKey: rawPub }) };
}

function verifySignature(publicKeyHex: string, digest: Uint8Array, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const pubKey = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
  return edVerify(null, Buffer.from(digest), pubKey, Buffer.from(sigHex, 'hex'));
}

test('19. provision + sign through the helper-wired manager, keys persist across restart', async () => {
  skipIfRoot('19. provision + sign through the helper-wired manager, keys persist across restart');
  const dir = tmpDir('agenttrust-wiring-e2e-');
  let handle: Awaited<ReturnType<typeof ensureAgentSigningService>> | null = null;
  let handle2: Awaited<ReturnType<typeof ensureAgentSigningService>> | null = null;
  const store = new WalletStore({ path: join(dir, 'wallets.db') });
  try {
    const socketPath = join(dir, 'agent-signing.sock');
    const keyRoot = join(dir, 'keys');
    handle = await ensureAgentSigningService({
      socketPath,
      network: CAIP2,
      allowedUid: UID,
      keyRoot,
      authorizationSecret: SECRET,
    });
    const pairing = new PairingStore({ now: () => 1_000_000_000_000 });
    const c = pairing.issueChallenge('agent-1', CAIP2);
    const key = makeTestKey();
    const sig = await signMessage(AccountAddress.fromBase58(SENDER), c.message, key.signer as never);
    const paired = await pairing.verifyAndPair({
      agentId: 'agent-1',
      walletAddress: SENDER,
      challengeId: c.id,
      signature: sig,
      accountInfo: key.accountInfo as never,
      network: CAIP2,
      verifyAgentIdentity: async () => ({ trusted: true, verdict: 'TRUSTED' }),
    });
    ok(paired.ok, 'paired');
    const mgr = new AgenticWalletManager({ store, keyStore: handle.client, pairingStore: pairing, now: () => 1_000_000_000_000 });
    const challenge = createWalletChallenge({ ownerWalletAddress: SENDER, agentId: 'agent-1', network: CAIP2, action: 'provision' });
    const sig2 = await signMessage(AccountAddress.fromBase58(SENDER), challenge.message, key.signer as never);
    const p = await mgr.provision({
      ownerWalletAddress: SENDER,
      agentId: 'agent-1',
      network: CAIP2,
      genesisHash: GENESIS,
      pairingId: 'pairing-1',
      challenge,
      signature: sig2,
      accountInfo: key.accountInfo as never,
    });
    eq(p.ok, true, 'provisioned through the wired service');
    const walletId = (p as { wallet: { walletId: string } }).wallet.walletId;
    const pubkey = (p as { wallet: { signingPublicKeyHex: string } }).wallet.signingPublicKeyHex;
    ok(existsSync(join(keyRoot, `${walletId}.key`)), 'key file created by the SERVICE process');
    eq(statSync(join(keyRoot, `${walletId}.key`)).mode & 0o777, 0o600, 'key file 0o600');
    // 32-byte digest (64 hex) — the protocol rejects anything shorter as invalid_digest.
    const digest = new Uint8Array(32).fill(4);
    const signed = mgr.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
    eq(signed.ok, true, 'signed through the wired service');
    ok(
      verifySignature(pubkey, digest, (signed as { signature: { 0: { 0: string } } }).signature[0][0]),
      'signature verifies against the service-held key',
    );
    // Kill the service: signing must fail closed, then work again after restart with the same key.
    await handle.stop();
    handle = null;
    let threw = false;
    try {
      mgr.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
    } catch (e) {
      threw = true;
      ok(/signing_service_unavailable/.test((e as Error).message), 'sign fails closed while the service is down');
    }
    ok(threw, 'no signature while the service is down');
    handle2 = await ensureAgentSigningService({
      socketPath,
      network: CAIP2,
      allowedUid: UID,
      keyRoot,
      authorizationSecret: SECRET,
    });
    ok(handle2.spawned, 'service respawned after stop');
    const mgr2 = new AgenticWalletManager({ store, keyStore: handle2.client, pairingStore: pairing, now: () => 1_000_000_000_000 });
    const signed2 = mgr2.signDigest({ walletId, agentId: 'agent-1', ownerWalletAddress: SENDER, network: CAIP2, digest, params: {} });
    eq(signed2.ok, true, 'signs again after restart');
    eq((signed2 as { publicKeyHex: string }).publicKeyHex, pubkey, 'same public key after restart (keys persist)');
  } finally {
    if (handle) await handle.stop().catch(() => {});
    if (handle2) await handle2.stop().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── runner ───────────────────────────────────────────────────────────────────
let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    if (e instanceof TestSkipped) {
      console.log(`SKIP ${name} — ${(e as Error).message}`);
    } else {
      failed++;
      console.log(`FAIL ${name} — ${(e as Error).message}`);
    }
  }
}
console.log(
  `\nagent-signing-service-wiring: ${tests.length - failed - skipped.length}/${tests.length} passed, ${failed} failed, ${skipped.length} skipped (non-root only)`,
);
process.exit(failed ? 1 : 0);
