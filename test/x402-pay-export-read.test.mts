/**
 * Single-read signer load for the payment script regression.
 *
 * The signer must come from one descriptor-bound read in which the
 * export address is checked against the expected address from the SAME
 * parsed export the signer is built from (`loadWalletExportSignerForAddress`):
 *   - a matching export returns a signer, and the builder sees the
 *     expected address,
 *   - a mismatched export throws BEFORE the builder is called, so no
 *     signer for the wrong address is ever built,
 *   - an invalid expected address or an invalid export address throws,
 *   - a symlink, a symlinked parent, or a wrong-mode file is refused
 *     before the builder is called,
 *   - a file swapped in while loads are running is never built into a
 *     signer: a recording builder sees only the expected address.
 *
 * The payment script is spawned as a subprocess with a bad export
 * (symlink, wrong mode, wrong address, missing) and must refuse with
 * exit 1 before touching any network. A good export is spawned too,
 * with the node host pointed at 127.0.0.1 on a port this file first
 * verifies is closed: the script must pass the export loader and
 * fail at the node check with a connection-refused error, exit 1,
 * and no account lookup or payment. Nothing leaves the host — the
 * refused localhost connection is the only network attempt — and
 * the resource URL is a dummy that is never reached.
 *
 * SYNTHETIC fixtures only: the export shape below uses obvious placeholder
 * hex ('aa'/'bb'/'cc' repeats) — no real key material — and the signer
 * builder is a test double, so no real signing ever happens. Every tmp
 * file/dir is removed in a finally block, each background worker is
 * stopped before its section ends, and every spawned script is awaited
 * before its section ends.
 *
 * Run: npx tsx test/x402-pay-export-read.test.mts
 */

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { Worker } from 'node:worker_threads';

import {
  loadWalletExportSignerForAddress,
  inspectWalletExportFile,
} from '../services/facilitator/src/walletExportLoader.js';

const results: Array<[string, boolean, string]> = [];
const skipped: string[] = [];
const check = (name: string, pass: boolean, detail = '') => {
  results.push([name, pass, detail]);
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const ok = (v: unknown, m: string) => check(m, Boolean(v));
const eq = (a: unknown, b: unknown, m: string): void => {
  check(m, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};

const root = new URL('..', import.meta.url).pathname;
const SCRIPT = 'scripts/x402-pay.mts';

const ADDR_A = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
const ADDR_B = '4EfgogKPXiP1PZpEE4YVZkU4KYFMyvtRKCQ8JEJLdhtaPdQuT5';

// Synthetic export matching the SDK's WalletExportFormat shape. No real key material.
const exportFor = (address: string) => ({
  type: 'walletExport',
  v: 1,
  environment: 'testnet',
  value: {
    address,
    accountKeys: {
      threshold: 1,
      keys: {
        '0': { threshold: 1, keys: { '0': { signKey: 'aa'.repeat(32), verifyKey: 'bb'.repeat(32) } } },
      },
    },
    credentials: { '0': 'cc'.repeat(32) },
  },
});
const rawFor = (address: string) => JSON.stringify(exportFor(address));

function doubleSigner() {
  return {
    async sign(_digest: ArrayBuffer) {
      return { 0: { 0: 'dd'.repeat(64) } } as never;
    },
    getSignatureCount() {
      return 1n;
    },
  };
}

const tmp = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `x402-pay-read-${tag}-`));
  return { dir, file: join(dir, 'wallet.json'), rm: () => rmSync(dir, { recursive: true, force: true }) };
};

const writeAtMode = (file: string, raw: string, mode: number) => {
  writeFileSync(file, raw);
  chmodSync(file, mode);
};

console.log('\n── 1. matching export returns a signer from the same parsed export ──');

{
  const w = tmp('match');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    let builtFor: string | null = null;
    const signer = loadWalletExportSignerForAddress(w.file, ADDR_A, {
      buildAccountSigner: (exported) => {
        builtFor = (exported as unknown as { value: { address: string } }).value.address;
        return doubleSigner() as never;
      },
    });
    ok(typeof signer.sign === 'function', 'matching export builds a signer (stub builder)');
    eq(builtFor, ADDR_A, 'builder receives the parsed export for the expected address');
    // The default reader + real parser path also loads.
    const signer2 = loadWalletExportSignerForAddress(w.file, ADDR_A, {
      buildAccountSigner: () => doubleSigner() as never,
    });
    ok(typeof signer2.sign === 'function', 'matching export builds a signer through the default reader + real parser');
  } finally {
    w.rm();
  }
}

console.log('\n── 2. mismatch throws before the builder is called ──');

{
  const w = tmp('mismatch');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    let built = 0;
    let msg = '';
    try {
      loadWalletExportSignerForAddress(w.file, ADDR_B, {
        buildAccountSigner: () => { built++; return doubleSigner() as never; },
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    eq(msg, 'wallet export address does not match expected address', 'mismatch throws the expected-address message');
    eq(built, 0, 'mismatch throws BEFORE the builder is called (builder not called)');

    // The expected address is canonicalized first: an invalid expected
    // address throws even when the file itself is missing.
    let msg2 = '';
    try {
      loadWalletExportSignerForAddress(join(w.dir, 'does-not-exist.json'), 'not-a-valid-address');
    } catch (e) {
      msg2 = (e as Error).message;
    }
    eq(msg2, 'expected address is not a valid account address', 'invalid expected address throws before any file read');

    // An export carrying a malformed address throws its own message.
    let msg3 = '';
    try {
      loadWalletExportSignerForAddress(w.file, ADDR_A, {
        parseWallet: () => exportFor('not-a-valid-address') as never,
        buildAccountSigner: () => { built++; return doubleSigner() as never; },
      });
    } catch (e) {
      msg3 = (e as Error).message;
    }
    eq(msg3, 'wallet export address is not a valid account address', 'malformed export address throws');
    eq(built, 0, 'malformed export address throws BEFORE the builder is called');
  } finally {
    w.rm();
  }
}

console.log('\n── 3. symlink, symlinked parent, and wrong mode refused before the build ──');

{
  const w = tmp('refusals');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    const link = join(w.dir, 'link.json');
    symlinkSync(w.file, link);
    const real = join(w.dir, 'real');
    mkdirSync(real);
    const goodInReal = join(real, 'wallet.json');
    writeAtMode(goodInReal, rawFor(ADDR_A), 0o600);
    const linkDir = join(w.dir, 'linkdir');
    symlinkSync(real, linkDir);
    const badMode = join(w.dir, 'badmode.json');
    writeAtMode(badMode, rawFor(ADDR_A), 0o640);

    for (const [label, target, pattern] of [
      ['symlink file', link, /symlink/i],
      ['symlinked parent', join(linkDir, 'wallet.json'), /symlink/i],
      ['0640 file', badMode, /0600|group-readable/],
    ] as Array<[string, string, RegExp]>) {
      let built = 0;
      let msg = '';
      try {
        loadWalletExportSignerForAddress(target, ADDR_A, {
          buildAccountSigner: () => { built++; return doubleSigner() as never; },
        });
      } catch (e) {
        msg = (e as Error).message;
      }
      ok(pattern.test(msg), `${label} refused: "${msg}"`);
      eq(built, 0, `${label} refused BEFORE the builder is called`);
    }
    eq(inspectWalletExportFile(join(linkDir, 'wallet.json')).code, 'symlink-parent', 'symlinked parent inspect reports code=symlink-parent');
    check(
      'same file via its real parent still loads',
      loadWalletExportSignerForAddress(goodInReal, ADDR_A, {
        buildAccountSigner: () => doubleSigner() as never,
      }).getSignatureCount() === 1n,
    );
  } finally {
    w.rm();
  }
}

// Background swapper: runs on a worker thread so it interleaves with the
// synchronous loader on the main thread. It replaces the target path in a
// tight loop — either with a wrong-mode file carrying a different address
// ('mode' phase) or with a symlink to such a file ('symlink' phase) —
// while the main thread loads the path repeatedly. The recording builder
// must only ever see the expected address: a swapped-in address is never
// built into a signer.
const SWAPPER_CODE = [
  "const { workerData } = require('node:worker_threads');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const flag = new Int32Array(workerData.sab);',
  'const staging = path.join(workerData.dir, "staging.json");',
  'let n = 0;',
  'try {',
  "  while (Atomics.load(flag, 0) === 0) {",
  "    if (workerData.phase === 'symlink' && n % 2 === 1) {",
  '      try { fs.unlinkSync(workerData.target); } catch (e) {}',
  '      fs.symlinkSync(workerData.badFile, workerData.target);',
  '    } else {',
  "      const useBad = workerData.phase === 'mode' && n % 2 === 1;",
  '      fs.writeFileSync(staging, useBad ? workerData.badRaw : workerData.goodRaw);',
  '      fs.chmodSync(staging, useBad ? 0o640 : 0o600);',
  '      fs.renameSync(staging, workerData.target);',
  '    }',
  '    n++;',
  '    Atomics.store(flag, 1, n);',
  '  }',
  '} catch (e) {',
  "  try { fs.writeFileSync(path.join(workerData.dir, 'swapper-error.txt'), String((e && e.message) || e)); } catch (e2) {}",
  '}',
].join('\n');

async function runRacePhase(
  label: string,
  phase: 'mode' | 'symlink',
  target: string,
  dir: string,
  badFile: string,
  iterations: number,
): Promise<void> {
  const sab = new SharedArrayBuffer(8);
  const flag = new Int32Array(sab);
  const worker = new Worker(SWAPPER_CODE, {
    eval: true,
    workerData: { dir, target, badFile, goodRaw: rawFor(ADDR_A), badRaw: rawFor(ADDR_B), sab, phase },
  });
  let workerError = '';
  worker.on('error', (e) => {
    workerError = String((e as Error)?.message ?? e);
  });
  try {
    // Wait until the swapper has actually started interleaving (its
    // first swap) before the first load — worker-thread startup latency
    // varies with machine load, and a fixed sleep can expire before the
    // worker comes online, which would make the race vacuous. If the
    // worker never starts, the interleaved checks below fail honestly.
    const start = Date.now();
    while (Atomics.load(flag, 1) === 0 && Date.now() - start < 10000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // The swap count is driven to a fixed target instead of being read
    // off a wall-clock window: the load loop runs until BOTH the
    // minimum load count is done AND the swapper has performed the
    // target number of swaps, so the count at the end is set by
    // coordination, not by how fast this host schedules the worker.
    // The deadline is only a deadlock guard — if the worker is wedged
    // the phase fails honestly instead of spinning forever. The
    // swapper keeps running freely through the whole loop, so swaps
    // still land at arbitrary points relative to the loads, including
    // mid-load; only the phase end is coordinated.
    const TARGET_SWAPS = 200;
    const SWAP_DEADLINE_MS = 60_000;
    const swapsBefore = Atomics.load(flag, 1);
    const loadStart = Date.now();
    const seen: string[] = [];
    let threw = 0;
    let loads = 0;
    let deadlineHit = false;
    while (loads < iterations || Atomics.load(flag, 1) < TARGET_SWAPS) {
      try {
        // The parser here only JSON-parses what the descriptor read, so
        // the address the builder records is exactly the content read.
        loadWalletExportSignerForAddress(target, ADDR_A, {
          parseWallet: (raw: string) => JSON.parse(raw) as never,
          buildAccountSigner: (exported) => {
            seen.push((exported as unknown as { value: { address: string } }).value.address);
            return doubleSigner() as never;
          },
        });
      } catch {
        threw++;
      }
      loads++;
      if (workerError !== '') break;
      if (Date.now() - loadStart > SWAP_DEADLINE_MS) {
        deadlineHit = true;
        break;
      }
    }
    const swapsAfter = Atomics.load(flag, 1);
    const wrong = seen.filter((a) => a !== ADDR_A);
    check(`${label}: builder never sees a swapped-in address`, wrong.length === 0, wrong.length === 0 ? `builder saw ${seen.length} address(es), all expected` : `builder saw ${wrong.join(', ')}`);
    check(`${label}: loads complete (success or fail-closed)`, seen.length + threw === loads, `built=${seen.length} threw=${threw} loads=${loads}`);
    // No assertion on the build count: with roughly one swap per load
    // the loader fail-closes most loads, and how many slip through
    // before a swap lands is phase-dependent (observed 0–43 across
    // runs) — a correct loader can legitimately score 0. Non-vacuity
    // is carried by the interleaving checks below plus the post-race
    // load, which proves the loader still builds from the good file.
    check(`${label}: swapper interleaved during the loads`, swapsAfter > swapsBefore, `swaps ${swapsBefore} → ${swapsAfter}`);
    check(`${label}: swapper reached the target swap count during the loads`, !deadlineHit && swapsAfter >= TARGET_SWAPS, `total swaps=${swapsAfter} target=${TARGET_SWAPS} loads=${loads}${deadlineHit ? ' (deadline hit: worker starved)' : ''}`);
    check(`${label}: swapper reported no error`, workerError === '', workerError);
  } finally {
    Atomics.store(flag, 0, 1);
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        worker.once('exit', () => resolve(true));
      }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    if (!exited) await worker.terminate();
  }
}

console.log('\n── 4. race: wrong-mode file swapped in under the loader ──');

{
  const w = tmp('race-mode');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    await runRacePhase('mode-swap', 'mode', w.file, w.dir, join(w.dir, 'unused.json'), 400);
    // Restore the good file and confirm the loader still works after the race.
    rmSync(w.file, { force: true });
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    check(
      'loader works after the mode-swap race',
      loadWalletExportSignerForAddress(w.file, ADDR_A, {
        buildAccountSigner: () => doubleSigner() as never,
      }).getSignatureCount() === 1n,
    );
  } finally {
    w.rm();
  }
}

console.log('\n── 5. race: symlink swapped in under the loader ──');

{
  const w = tmp('race-symlink');
  try {
    const badFile = join(w.dir, 'bad-target.json');
    writeAtMode(badFile, rawFor(ADDR_B), 0o600);
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    await runRacePhase('symlink-swap', 'symlink', w.file, w.dir, badFile, 400);
    // The race may have stopped with the target as a symlink: remove the
    // path itself first, so the restore writes a real file instead of
    // writing through the link into the swap target.
    rmSync(w.file, { force: true });
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    check(
      'loader works after the symlink-swap race',
      loadWalletExportSignerForAddress(w.file, ADDR_A, {
        buildAccountSigner: () => doubleSigner() as never,
      }).getSignatureCount() === 1n,
    );
  } finally {
    w.rm();
  }
}

console.log('\n── 6. script spawn: unusable export refuses exit 1 before any network ──');

{
  const w = tmp('spawn');
  try {
    const good = join(w.dir, 'good.json');
    writeAtMode(good, rawFor(ADDR_A), 0o600);
    const link = join(w.dir, 'link.json');
    symlinkSync(good, link);
    const badMode = join(w.dir, 'badmode.json');
    writeAtMode(badMode, rawFor(ADDR_A), 0o640);
    const wrongAddr = join(w.dir, 'wrong.json');
    writeAtMode(wrongAddr, rawFor(ADDR_B), 0o600);
    const missing = join(w.dir, 'does-not-exist.json');

    const cases: Array<[string, string, RegExp]> = [
      ['symlink file', link, /x402-pay:.*symlink/i],
      ['0640 file', badMode, /x402-pay:.*0600|group-readable/i],
      ['wrong address', wrongAddr, /x402-pay:.*does not match expected address/],
      ['missing file', missing, /x402-pay:.*could not be read/],
    ];
    for (const [label, exportPath, pattern] of cases) {
      const result = spawnSync('npx', ['tsx', SCRIPT], {
        cwd: root,
        env: {
          ...process.env,
          AGENTTRUST_X402_RESOURCE_URL: 'http://127.0.0.1:4590/protected',
          AGENTTRUST_SENDER_ADDRESS: ADDR_A,
          AGENTTRUST_SENDER_EXPORT: exportPath,
        },
        encoding: 'utf8',
        timeout: 30000,
      });
      const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      check(`spawn ${label}: exits 1`, result.status === 1, `status=${result.status} signal=${result.signal ?? ''}`);
      check(`spawn ${label}: prints the refusal`, pattern.test(out), `output: ${(out.trim().split('\n').slice(-3).join(' | ') || '(empty)')}`);
      check(`spawn ${label}: no node check runs`, !/sender nonce=/.test(out), 'node-check marker absent');
    }
  } finally {
    w.rm();
  }
}

console.log('\n── 7. script spawn: good export ──');

// A good export carries the script past the loader into the node check.
// The node host is pointed at 127.0.0.1 on a port this section first
// verifies is closed (a TCP connect must fail with ECONNREFUSED), so
// the only network attempt is a refused localhost connection and no
// packet leaves the host. The observable safe point is the node-check
// failure itself: the script prints it only after the loader accepted
// the export and the script reached the node check, and no account
// lookup runs — the 'sender nonce=' line is printed only after the
// node check succeeds — so the failure proves the export passed
// validation. The spawn is repeated to show the refused path fails
// fast and deterministically.
async function closedLocalPort(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as { port: number }).port;
        server.close(() => resolve(port));
      });
    });
    const refused = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port: candidate });
      socket.once('connect', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', (e) => {
        socket.destroy();
        resolve((e as { code?: unknown }).code === 'ECONNREFUSED');
      });
    });
    if (refused) return candidate;
  }
  throw new Error('no closed localhost port found');
}

{
  const w = tmp('spawn-good');
  try {
    const good = join(w.dir, 'good.json');
    writeAtMode(good, rawFor(ADDR_A), 0o600);
    let port: number | null = null;
    try {
      port = await closedLocalPort();
    } catch (e) {
      check('good-export spawn: a closed localhost port is available', false, (e as Error).message);
    }
    if (port !== null) {
      check('good-export spawn: localhost port is closed before spawning', true, `127.0.0.1:${port} refused (ECONNREFUSED)`);
      const refusedPattern = new RegExp(`x402-pay failed: consensus query failed:.*ECONNREFUSED 127\\.0\\.0\\.1:${port}`);
      const refusalPattern = /symlink|0600|group-readable|does not match|could not be read/i;
      for (let run = 1; run <= 5; run++) {
        const start = Date.now();
        const result = spawnSync('npx', ['tsx', SCRIPT], {
          cwd: root,
          env: {
            ...process.env,
            AGENTTRUST_X402_RESOURCE_URL: 'http://127.0.0.1:4590/protected',
            AGENTTRUST_SENDER_ADDRESS: ADDR_A,
            AGENTTRUST_SENDER_EXPORT: good,
            AGENTTRUST_NODE_HOST: '127.0.0.1',
            AGENTTRUST_NODE_PORT: String(port),
          },
          encoding: 'utf8',
          timeout: 30000,
        });
        const elapsed = Date.now() - start;
        const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
        check(`good-export spawn run ${run}: exits 1`, result.status === 1, `status=${result.status} signal=${result.signal ?? ''} elapsed=${elapsed}ms`);
        check(`good-export spawn run ${run}: fails fast`, elapsed < 15000, `elapsed=${elapsed}ms`);
        check(`good-export spawn run ${run}: fails at the node check`, refusedPattern.test(out), `output: ${(out.trim().split('\n').slice(-1).join('') || '(empty)')}`);
        check(`good-export spawn run ${run}: no export refusal`, !refusalPattern.test(out), 'no loader refusal marker');
        check(`good-export spawn run ${run}: no account lookup runs`, !/sender nonce=/.test(out), 'node-check marker absent');
        check(`good-export spawn run ${run}: no payment runs`, !/settlement:|sender signed digest=|x402-pay: status=/.test(out), 'no payment marker');
      }
    }
  } finally {
    w.rm();
  }
}

const failed = results.filter(([, p]) => !p).length;
for (const s of skipped) console.log(`NOT TESTED ${s}`);
console.log(`\nx402-pay-export-read: ${results.length - failed}/${results.length} passed, ${failed} failed${skipped.length ? `, ${skipped.length} not tested` : ''}`);
process.exit(failed ? 1 : 0);
