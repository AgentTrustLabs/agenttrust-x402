/**
 * Strict-0600 wallet export gate regression.
 *
 * The shared loader gate (`inspectWalletExportFile` /
 * `assertWalletExportFile0600` in services/facilitator/src/walletExportLoader.ts)
 * must refuse, BEFORE any read or parse:
 *   - any mode that is not 0600 exactly (0640, 0610, 0644, 0666, 0604,
 *     and setuid/setgid/sticky variants such as 0o4600),
 *   - a symlink (even one pointing at a 0600 file),
 *   - a symlinked parent directory (even when the file itself is a
 *     regular 0600 file reached through the symlink),
 *   - a file owned by a UID other than the process UID,
 * and must accept a 0600 file owned by the process user.
 *
 * SYNTHETIC fixtures only: the export shape below uses obvious placeholder
 * hex ('aa'/'bb'/'cc' repeats) — no real key material — and the SDK parser
 * and signer builder are test doubles, so no real signing ever happens.
 * Every tmp file/dir is removed in a finally block.
 *
 * Run: npx tsx test/sponsor-export-0600.test.mts
 * Exit 0: all checks pass (wrong-owner is NOT TESTED, not failed, when the
 * environment cannot chown a file to another UID — see case 12).
 */

import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadWalletExportSigner,
  loadSponsorExportSigner,
  getWalletExportAddress,
  inspectWalletExportFile,
  WalletExportError,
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

// Synthetic export matching the SDK's WalletExportFormat shape. No real key material.
const syntheticExport = {
  type: 'walletExport',
  v: 1,
  environment: 'testnet',
  value: {
    address: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
    accountKeys: {
      threshold: 1,
      keys: {
        '0': { threshold: 1, keys: { '0': { signKey: 'aa'.repeat(32), verifyKey: 'bb'.repeat(32) } } },
      },
    },
    credentials: { '0': 'cc'.repeat(32) },
  },
};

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

const stubs = {
  parseWallet: () => syntheticExport as never,
  buildAccountSigner: () => doubleSigner() as never,
};

const tmp = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `b4-0600-${tag}-`));
  return { dir, file: join(dir, 'wallet.json'), rm: () => rmSync(dir, { recursive: true, force: true }) };
};

const writeAtMode = (w: ReturnType<typeof tmp>, mode: number) => {
  writeFileSync(w.file, JSON.stringify(syntheticExport));
  chmodSync(w.file, mode);
};

/** Expect the loader to refuse `path`; return the thrown message. */
const expectRefused = (label: string, fn: () => unknown): string => {
  let msg = '';
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
    msg = e instanceof Error ? e.message : String(e);
  }
  ok(threw, `${label} refused (throws)`);
  ok(msg.length > 0, `${label} refusal carries a message: "${msg}"`);
  return msg;
};

console.log('\n── 1. non-0600 modes rejected by loadWalletExportSigner ──');

for (const [mode, label] of [
  [0o640, '0640 group-readable'],
  [0o610, '0610 group-execute-only'],
  [0o644, '0644 world-readable'],
  [0o666, '0666 world-readable/writable'],
  [0o604, '0604 world-writable'],
] as const) {
  const w = tmp(`mode-${mode.toString(8)}`);
  try {
    writeAtMode(w, mode);
    let parsed = 0;
    let built = 0;
    let msg = '';
    try {
      loadWalletExportSigner(w.file, {
        parseWallet: () => { parsed++; return syntheticExport as never; },
        buildAccountSigner: () => { built++; return doubleSigner() as never; },
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/0600|readable|writable/.test(msg), `${label} rejected with a mode reason: "${msg}"`);
    ok(msg.includes(w.file), `${label} refusal names the path`);
    ok(msg.includes(`0o${mode.toString(8)}`), `${label} refusal names the offending mode`);
    eq(parsed, 0, `${label} gate fires BEFORE the parser (parser not called)`);
    eq(built, 0, `${label} gate fires BEFORE the signer builder (builder not called)`);
    ok(!msg.includes('aa'.repeat(32)), `${label} refusal leaks no key material`);
  } finally {
    w.rm();
  }
}

console.log('\n── 2. setuid/setgid/sticky bits do not pass as 0600 ──');

{
  const w = tmp('setuid');
  try {
    writeAtMode(w, 0o4600);
    const msg = expectRefused('0o4600 (setuid + 0600)', () => loadWalletExportSigner(w.file, stubs));
    ok(/must be mode 0600/.test(msg), `0o4600 rejected by the exact-mode catch-all: "${msg}"`);
  } finally {
    w.rm();
  }
}

console.log('\n── 3. 0600 + correct owner accepted (both signer entry points) ──');

{
  const w = tmp('good');
  try {
    writeAtMode(w, 0o600);
    const signer = loadWalletExportSigner(w.file, stubs);
    ok(typeof signer.sign === 'function', '0600 loadWalletExportSigner builds a signer');
    const sponsor = loadSponsorExportSigner(w.file, syntheticExport.value.address, stubs);
    ok(typeof sponsor.sign === 'function', '0600 loadSponsorExportSigner builds a signer');
    const addr = getWalletExportAddress(w.file, { parseWallet: () => syntheticExport as never });
    eq(addr, syntheticExport.value.address, '0600 getWalletExportAddress reads the address');
    const insp = inspectWalletExportFile(w.file);
    eq(insp.ok, true, '0600 inspectWalletExportFile ok');
    eq(insp.mode, '0o600', '0600 inspect reports mode 0o600');
  } finally {
    w.rm();
  }
}

console.log('\n── 4. loadSponsorExportSigner also enforces the gate ──');

{
  const w = tmp('sponsor-0640');
  try {
    writeAtMode(w, 0o640);
    let built = 0;
    let msg = '';
    try {
      loadSponsorExportSigner(w.file, syntheticExport.value.address, {
        ...stubs,
        buildAccountSigner: () => { built++; return doubleSigner() as never; },
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/0600|group-readable/.test(msg), `0640 sponsor load refused: "${msg}"`);
    eq(built, 0, '0640 sponsor load never builds a signer');
  } finally {
    w.rm();
  }
}

console.log('\n── 5. symlink to a 0600 file rejected ──');

{
  const w = tmp('symlink');
  const link = join(w.dir, 'link.json');
  try {
    writeAtMode(w, 0o600);
    symlinkSync(w.file, link);
    const msg = expectRefused('symlink to a 0600 file', () => loadWalletExportSigner(link, stubs));
    ok(/symlink/i.test(msg), `symlink refused as a symlink: "${msg}"`);
    const insp = inspectWalletExportFile(link);
    eq(insp.ok, false, 'symlink inspectWalletExportFile not ok');
    eq(insp.code, 'symlink', 'symlink inspect reports code=symlink');
  } finally {
    w.rm();
  }
}

console.log('\n── 6. missing file fails closed, cleanly ──');

{
  const w = tmp('missing');
  try {
    let threw = false;
    let msg = '';
    let isWalletError = false;
    try {
      loadWalletExportSigner(join(w.dir, 'does-not-exist.json'), stubs);
    } catch (e) {
      threw = true;
      msg = (e as Error).message;
      isWalletError = e instanceof WalletExportError;
    }
    ok(threw, 'missing file throws');
    ok(isWalletError, 'missing file throws WalletExportError');
    ok(/could not be read/i.test(msg), `missing file error is generic fail-closed: "${msg}"`);
  } finally {
    w.rm();
  }
}

console.log('\n── 7. wrong-owner file rejected ──');

{
  // A wrong-owner file needs a UID other than the process UID. As root this
  // is done with chown to nobody (65534); as a non-root user chown to
  // another UID is EPERM and the case is NOT TESTED, not failed.
  const NOBODY_UID = 65534;
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const w = tmp('owner');
  try {
    writeAtMode(w, 0o600);
    if (myUid === null) {
      skipped.push('wrong-owner: process.getuid() unavailable — cannot determine the process UID');
    } else if (myUid === NOBODY_UID) {
      skipped.push('wrong-owner: process already runs as uid 65534 — no second UID available to chown to');
    } else {
      try {
        chownSync(w.file, NOBODY_UID, NOBODY_UID);
      } catch (e) {
        skipped.push(`wrong-owner: chown to uid ${NOBODY_UID} failed (${(e as Error).message}) — not run as root / no CAP_CHOWN`);
      }
      if (skipped.length === 0) {
        const msg = expectRefused('wrong-owner (uid 65534) file', () => loadWalletExportSigner(w.file, stubs));
        ok(/not owned by the service user/i.test(msg), `wrong-owner refused with an owner reason: "${msg}"`);
        ok(msg.includes('65534'), 'wrong-owner refusal names the owner UID');
        const insp = inspectWalletExportFile(w.file);
        eq(insp.code, 'wrong-owner', 'wrong-owner inspect reports code=wrong-owner');
      }
    }
  } finally {
    w.rm();
  }
}

console.log('\n── 8. canonical inspector codes for the mode cases ──');

{
  const w = tmp('codes');
  try {
    writeAtMode(w, 0o640);
    eq(inspectWalletExportFile(w.file).code, 'group-readable', '0640 code=group-readable');
    chmodSync(w.file, 0o610);
    eq(inspectWalletExportFile(w.file).code, 'bad-mode', '0610 code=bad-mode (exact-mode catch-all)');
    chmodSync(w.file, 0o644);
    eq(inspectWalletExportFile(w.file).code, 'world-readable', '0644 code=world-readable');
    chmodSync(w.file, 0o600);
    eq(inspectWalletExportFile(w.file).ok, true, '0600 code path ok');
  } finally {
    w.rm();
  }
}

console.log('\n── 9. symlinked parent directory rejected ──');

{
  const w = tmp('parent');
  try {
    const real = join(w.dir, 'real');
    mkdirSync(real);
    const goodInReal = join(real, 'wallet.json');
    writeFileSync(goodInReal, JSON.stringify(syntheticExport));
    chmodSync(goodInReal, 0o600);
    const linkDir = join(w.dir, 'linkdir');
    symlinkSync(real, linkDir);
    const viaLink = join(linkDir, 'wallet.json');
    eq(inspectWalletExportFile(viaLink).code, 'symlink-parent', 'symlinked parent inspect reports code=symlink-parent');
    eq(inspectWalletExportFile(goodInReal).ok, true, 'same file via its real parent inspect ok');
    let parsed = 0;
    let built = 0;
    let msg = '';
    try {
      loadWalletExportSigner(viaLink, {
        parseWallet: () => { parsed++; return syntheticExport as never; },
        buildAccountSigner: () => { built++; return doubleSigner() as never; },
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    ok(/symlink/i.test(msg), `symlinked parent load refused: "${msg}"`);
    eq(parsed, 0, 'symlinked parent gate fires BEFORE the parser (parser not called)');
    eq(built, 0, 'symlinked parent gate fires BEFORE the signer builder (builder not called)');
    // A non-directory parent is rejected with its own code.
    const notDir = join(w.dir, 'not-a-dir');
    writeFileSync(notDir, 'x');
    eq(inspectWalletExportFile(join(notDir, 'wallet.json')).code, 'parent-not-directory', 'file-as-parent code=parent-not-directory');
  } finally {
    w.rm();
  }
}

const failed = results.filter(([, p]) => !p).length;
for (const s of skipped) console.log(`NOT TESTED ${s}`);
console.log(`\nsponsor-export-0600: ${results.length - failed}/${results.length} passed, ${failed} failed${skipped.length ? `, ${skipped.length} not tested` : ''}`);
process.exit(failed ? 1 : 0);
