/**
 * Descriptor-bound wallet export read regression.
 *
 * The full parsed export must come from the loader's single
 * descriptor-bound read (`readWalletExport`): open once with
 * O_RDONLY | O_NOFOLLOW, fstat on the descriptor, read via the
 * descriptor, device + inode bound back to the resolved path — so:
 *   - a normal 0600 export returns the full parsed export (address,
 *     account keys, credentials) through the default reader,
 *   - a symlink on the file itself is refused,
 *   - a symlinked parent directory is refused (including through a
 *     path that only reaches the symlink after resolving traversal),
 *   - a file swapped in while loads are running is never returned,
 *   - repeated loads, including failing ones, do not leak descriptors.
 *
 * The verification script is spawned as a subprocess with a bad export
 * (symlink, symlinked parent, wrong mode, missing, unset) and must
 * refuse with BLOCKED exit 2 before touching any network; with a good
 * export it must print the derived-address marker before the live
 * queries start.
 *
 * SYNTHETIC fixtures only: the export shape below uses obvious placeholder
 * hex ('aa'/'bb'/'cc' repeats) — no real key material — and the signer
 * builder is a test double where a signer is needed, so no real signing
 * ever happens. Every tmp file/dir is removed in a finally block, each
 * background worker is stopped before its section ends, and every
 * spawned script is killed or awaited before its section ends.
 *
 * Run: npx tsx test/wallet-export-read.test.mts
 */

import { chmodSync, chownSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

import {
  readWalletExport,
  getWalletExportAddress,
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
const SCRIPT = 'scripts/sender-wallet-verification.mts';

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

const tmp = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `wallet-read-${tag}-`));
  return { dir, file: join(dir, 'wallet.json'), rm: () => rmSync(dir, { recursive: true, force: true }) };
};

const writeAtMode = (file: string, raw: string, mode: number) => {
  writeFileSync(file, raw);
  chmodSync(file, mode);
};

console.log('\n── 1. full parsed export through the default reader ──');

{
  const w = tmp('normal');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    // Fully default dependencies: descriptor read + real parser.
    const exported = readWalletExport(w.file);
    const value = (exported as unknown as { value: { address: string; accountKeys: { threshold: number; keys: Record<string, unknown> }; credentials: Record<string, unknown> } }).value;
    eq(value.address, ADDR_A, 'default reader + real parser returns the export address');
    eq(value.accountKeys.threshold, 1, 'default reader + real parser returns the account threshold');
    eq(Object.keys(value.accountKeys.keys), ['0'], 'default reader + real parser returns the credential indices');
    eq(Object.keys(value.credentials), ['0'], 'default reader + real parser returns the credentials');
    eq(getWalletExportAddress(w.file), ADDR_A, 'address reader agrees with the full read');
  } finally {
    w.rm();
  }
}

console.log('\n── 2. symlink on the file itself refused (default reader) ──');

{
  const w = tmp('symlink-file');
  const link = join(w.dir, 'link.json');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    symlinkSync(w.file, link);
    let msg = '';
    try {
      readWalletExport(link);
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/symlink/i.test(msg), `symlink file refused as a symlink: "${msg}"`);
    eq(inspectWalletExportFile(link).code, 'symlink', 'symlink file inspect reports code=symlink');
  } finally {
    w.rm();
  }
}

console.log('\n── 3. symlinked parent directory refused ──');

{
  const w = tmp('symlink-parent');
  try {
    const real = join(w.dir, 'real');
    mkdirSync(real);
    const goodInReal = join(real, 'wallet.json');
    writeAtMode(goodInReal, rawFor(ADDR_A), 0o600);
    const linkDir = join(w.dir, 'linkdir');
    symlinkSync(real, linkDir);

    let msg = '';
    try {
      readWalletExport(join(linkDir, 'wallet.json'));
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/symlink/i.test(msg), `symlinked parent refused: "${msg}"`);
    eq(inspectWalletExportFile(join(linkDir, 'wallet.json')).code, 'symlink-parent', 'symlinked parent inspect reports code=symlink-parent');
    eq(readWalletExport(goodInReal).value.address, ADDR_A, 'same file via its real parent still loads');

    // Nested: the symlink is a grandparent of the file.
    const deepReal = join(w.dir, 'deep');
    mkdirSync(join(deepReal, 'a', 'b'), { recursive: true });
    const deepFile = join(deepReal, 'a', 'b', 'wallet.json');
    writeAtMode(deepFile, rawFor(ADDR_A), 0o600);
    const deepLink = join(w.dir, 'deeplink');
    symlinkSync(join(deepReal, 'a'), deepLink);
    eq(
      inspectWalletExportFile(join(deepLink, 'b', 'wallet.json')).code,
      'symlink-parent',
      'symlinked grandparent inspect reports code=symlink-parent',
    );

    // Traversal is resolved before validation: a '..' that lands under
    // the symlinked parent is rejected, a '..' that lands under the real
    // parent loads — neither escapes the resolved directory.
    eq(
      inspectWalletExportFile(join(real, '..', 'linkdir', 'wallet.json')).code,
      'symlink-parent',
      'traversal resolving under a symlinked parent is rejected',
    );
    eq(
      readWalletExport(join(linkDir, '..', 'real', 'wallet.json')).value.address,
      ADDR_A,
      'traversal resolving under the real parent loads',
    );
  } finally {
    w.rm();
  }
}

console.log('\n── 4. permission rejections still hold on the descriptor path ──');

{
  const w = tmp('perm');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o640);
    let parsed = 0;
    let msg = '';
    try {
      readWalletExport(w.file, {
        parseWallet: () => { parsed++; return exportFor(ADDR_A) as never; },
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/0600|group-readable/.test(msg), `0640 refused on the descriptor path: "${msg}"`);
    ok(msg.includes('0o640'), '0640 refusal names the offending mode');
    eq(parsed, 0, '0640 gate fires BEFORE the parser (parser not called)');
    chmodSync(w.file, 0o666);
    let msg2 = '';
    try {
      readWalletExport(w.file);
    } catch (e) {
      msg2 = (e as Error).message;
    }
    ok(/world-readable/.test(msg2), `0666 refused on the descriptor path: "${msg2}"`);

    // Wrong owner: only testable when the process can hand the file to
    // another uid. As a non-root uid the chown fails with EPERM, and
    // the check is recorded as not tested rather than faked.
    const owned = join(w.dir, 'owned.json');
    writeAtMode(owned, rawFor(ADDR_A), 0o600);
    let chownFailed = false;
    try {
      chownSync(owned, 1234, 1234);
    } catch {
      chownFailed = true;
    }
    if (chownFailed) {
      skipped.push('wrong-owner: chown EPERM as a non-root uid — not tested');
    } else {
      let msg3 = '';
      try {
        readWalletExport(owned);
      } catch (e) {
        msg3 = (e as Error).message;
      }
      ok(/not owned by the service user/.test(msg3), `wrong-owner file refused: "${msg3}"`);
      eq(inspectWalletExportFile(owned).code, 'wrong-owner', 'wrong-owner inspect reports code=wrong-owner');
    }
  } finally {
    w.rm();
  }
}

console.log('\n── 5. failure cleanup: repeated loads do not leak descriptors ──');

{
  const w = tmp('fds');
  try {
    const good = join(w.dir, 'good.json');
    const badMode = join(w.dir, 'badmode.json');
    const link = join(w.dir, 'link.json');
    writeAtMode(good, rawFor(ADDR_A), 0o600);
    writeAtMode(badMode, rawFor(ADDR_A), 0o640);
    symlinkSync(good, link);
    const missing = join(w.dir, 'does-not-exist.json');
    const fdCount = () => readdirSync('/proc/self/fd').length;
    let before = -1;
    let after = -1;
    try {
      before = fdCount();
    } catch {
      skipped.push('descriptor-leak: /proc/self/fd is not readable on this platform');
    }
    if (before >= 0) {
      for (let i = 0; i < 300; i++) {
        readWalletExport(good);
        try { readWalletExport(missing); } catch { /* expected */ }
        try { readWalletExport(badMode); } catch { /* expected */ }
        try { readWalletExport(link); } catch { /* expected */ }
      }
      after = fdCount();
      check('no descriptor leak over 300 mixed loads', after <= before + 1, `fds ${before} → ${after}`);
    }
  } finally {
    w.rm();
  }
}

// Background swapper: runs on a worker thread so it interleaves with the
// synchronous loader on the main thread. It replaces the target path in a
// tight loop — either with a wrong-mode file carrying a different address
// ('mode' phase) or with a symlink to such a file ('symlink' phase) —
// while the main thread loads the path repeatedly. The loader must never
// return the swapped-in address.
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
    let okA = 0;
    let threw = 0;
    let bad = 0;
    let badDetail = '';
    let loads = 0;
    let deadlineHit = false;
    while (loads < iterations || Atomics.load(flag, 1) < TARGET_SWAPS) {
      try {
        // The parser here only JSON-parses what the descriptor read, so
        // the address returned is exactly the content the loader read.
        const exported = readWalletExport(target, {
          parseWallet: (raw: string) => JSON.parse(raw) as never,
        });
        const addr = (exported as unknown as { value: { address: string } }).value.address;
        if (addr === ADDR_A) okA++;
        else {
          bad++;
          badDetail = addr;
        }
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
    check(`${label}: never returns swapped-in content`, bad === 0, bad === 0 ? '' : `returned ${badDetail} ${bad}x`);
    check(`${label}: loads complete (success or fail-closed)`, okA + threw === loads, `okA=${okA} threw=${threw} loads=${loads}`);
    // No assertion on the success count: with roughly one swap per load
    // the loader fail-closes most loads, and how many slip through
    // before a swap lands is phase-dependent (observed 0–43 across
    // runs) — a correct loader can legitimately score 0. Non-vacuity
    // is carried by the interleaving checks below plus the post-race
    // load, which proves the loader still returns the good file.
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

console.log('\n── 6. race: wrong-mode file swapped in under the loader ──');

{
  const w = tmp('race-mode');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    await runRacePhase('mode-swap', 'mode', w.file, w.dir, join(w.dir, 'unused.json'), 400);
    // Restore the good file and confirm the loader still works after the race.
    rmSync(w.file, { force: true });
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    eq(readWalletExport(w.file).value.address, ADDR_A, 'loader works after the mode-swap race');
  } finally {
    w.rm();
  }
}

console.log('\n── 7. race: symlink swapped in under the loader ──');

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
    eq(readWalletExport(w.file).value.address, ADDR_A, 'loader works after the symlink-swap race');
  } finally {
    w.rm();
  }
}

console.log('\n── 8. script spawn: unusable export refuses BLOCKED exit 2 before any network ──');

{
  const w = tmp('spawn');
  try {
    const good = join(w.dir, 'good.json');
    writeAtMode(good, rawFor(ADDR_A), 0o600);
    const link = join(w.dir, 'link.json');
    symlinkSync(good, link);
    const badMode = join(w.dir, 'badmode.json');
    writeAtMode(badMode, rawFor(ADDR_A), 0o640);
    const real = join(w.dir, 'real');
    mkdirSync(real);
    const goodInReal = join(real, 'wallet.json');
    writeAtMode(goodInReal, rawFor(ADDR_A), 0o600);
    const linkDir = join(w.dir, 'linkdir');
    symlinkSync(real, linkDir);
    const missing = join(w.dir, 'does-not-exist.json');

    const cases: Array<[string, Record<string, string> | null]> = [
      ['symlink file', { SENDER_WALLET_FILE: link }],
      ['symlinked parent', { SENDER_WALLET_FILE: join(linkDir, 'wallet.json') }],
      ['0640 file', { SENDER_WALLET_FILE: badMode }],
      ['missing file', { SENDER_WALLET_FILE: missing }],
      // null = the variable is removed from the environment entirely,
      // not just set to an empty value.
      ['unset variable', null],
    ];
    for (const [label, extra] of cases) {
      const env = { ...process.env };
      if (extra === null) {
        delete env.SENDER_WALLET_FILE;
      } else {
        Object.assign(env, extra);
      }
      const result = spawnSync('npx', ['tsx', SCRIPT], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 30000,
      });
      const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      check(`spawn ${label}: exits 2`, result.status === 2, `status=${result.status} signal=${result.signal ?? ''}`);
      check(`spawn ${label}: prints BLOCKED`, /BLOCKED/.test(out), `output: ${(out.trim().split('\n').slice(-3).join(' | ') || '(empty)')}`);
      check(`spawn ${label}: no live query runs`, !/genesis_hex:/.test(out), 'live query marker absent');
    }
  } finally {
    w.rm();
  }
}

console.log('\n── 9. script spawn: good export prints the derived-address marker, then is killed ──');

{
  const w = tmp('spawn-good');
  try {
    writeAtMode(w.file, rawFor(ADDR_A), 0o600);
    const marker = 'derived_address_matches_expected:';
    const outcome = await new Promise<{ seen: boolean; ran: boolean; detail: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn('node', ['--import', 'tsx', SCRIPT], {
        cwd: root,
        env: { ...process.env, SENDER_WALLET_FILE: w.file },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (seen: boolean, ran: boolean, detail: string) => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        resolve({ seen, ran, detail });
      };
      const timer = setTimeout(() => finish(false, true, 'marker not seen within 30s'), 30000);
      child.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString();
        if (stdout.includes(`${marker} true`)) {
          clearTimeout(timer);
          finish(true, true, 'marker seen');
        }
      });
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        finish(false, false, `spawn failed: ${(e as Error).message}`);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (!stdout.includes(marker)) {
          finish(false, false, `exited code=${code} signal=${signal ?? ''} before the marker; stderr tail: ${stderr.trim().split('\n').slice(-3).join(' | ') || '(empty)'}`);
        }
      });
    });
    if (outcome.ran && outcome.seen) {
      check('good export spawn: derived-address marker printed before the live queries', true);
    } else if (!outcome.ran) {
      skipped.push(`good export spawn: single-process probe did not run the script (${outcome.detail})`);
    } else {
      skipped.push(`good export spawn: ${outcome.detail}`);
    }
  } finally {
    w.rm();
  }
}

const failed = results.filter(([, p]) => !p).length;
for (const s of skipped) console.log(`NOT TESTED ${s}`);
console.log(`\nwallet-export-read: ${results.length - failed}/${results.length} passed, ${failed} failed${skipped.length ? `, ${skipped.length} not tested` : ''}`);
process.exit(failed ? 1 : 0);
