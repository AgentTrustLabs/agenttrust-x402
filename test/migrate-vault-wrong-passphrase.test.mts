/**
 * Wrong-passphrase rejection on the real vault mechanism
 * (`src/pairing/embeddedVault.ts`, this worktree) + the real migration
 * script CLI (`scripts/migrate-plaintext-vault.mts`).
 *
 * This suite runs these conditions against the worktree's own modules
 * (imported from `../src/...`, executed by the worktree's tsx) and against
 * the real migration CLI spawned as a child process.
 *
 * Conditions:
 *   (a) wrong passphrase REJECTED (open / single-use sign / store unlock);
 *   (b) empty passphrase REJECTED as opener (open / single-use sign / store unlock);
 *   (c) correct test passphrase still works after the rejections;
 *   (d) fixture data/state intact after rejections (file list + sha256 before/after).
 * Plus:
 *   (e) empty-at-seal behavior: the module layer REFUSES an empty
 *       passphrase at sealVaultEntry (and therefore at
 *       migratePlaintextKeyFile); a file sealed with a non-empty
 *       passphrase still opens — recorded, not assumed;
 *   (f) real migration CLI on /tmp fixtures: exit codes for correct /
 *       wrong / empty / unset passphrase acquisition (a full exit-0 run
 *       is impossible with fixtures by design — the script pins the
 *       staging public-key prefixes and refuses any other key; see
 *       test 03). Cross-passphrase rejection of CLI-sealed files is
 *       covered at module level (test 01), since the script seals and
 *       re-opens with the same in-process passphrase buffer.
 *
 * No network, no chain, no broadcast, no live service, no staging DB,
 * no real passphrase or key. All keys and passphrases are generated
 * in-process per run (randomBytes); the test passphrase is never printed
 * and never written to disk — the CLI child receives it via its env only.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/wrong-passphrase-redo.test.mts
 */

import { eq, ok } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify as edVerify,
} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  migratePlaintextKeyFile,
  openVaultEntry,
  sealVaultEntry,
  signOnceWithVault,
  vaultErrorCode,
  VaultKeyStore,
} from '../src/pairing/embeddedVault.js';
import { ed25519PublicKeyHexFromSeed, wipeBytes } from '../src/pairing/hdDerivation.js';

const ROOT = new URL('..', import.meta.url).pathname;
const TSX = join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const MIGRATE_SCRIPT = join(ROOT, 'scripts/migrate-plaintext-vault.mts');
const SPKI_ED25519_PREFIX = '302a300506032b6570032100';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Assert a function throws a vault error with the given code. */
function throwsCode(fn: () => unknown, code: string, label: string) {
  try {
    fn();
  } catch (e) {
    eq(vaultErrorCode(e), code, `${label} (code)`);
    return;
  }
  throw new Error(`${label}: expected a throw, none happened`);
}

interface TestKey {
  pubHex: string;
  derB64: string;
  content: string;
}

/** Fresh Ed25519 key in the plaintext key-file shape the script expects. */
function genKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const derB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const content = JSON.stringify({ publicKeyHex: pubHex, privateKeyDer: derB64 });
  return { pubHex, derB64, content };
}

function verifySig(pubHex: string, digest: Buffer, sigHex: string): boolean {
  const pubDer = Buffer.concat([Buffer.from(SPKI_ED25519_PREFIX, 'hex'), Buffer.from(pubHex, 'hex')]);
  return edVerify(null, digest, createPublicKey({ key: pubDer, format: 'der', type: 'spki' }), Buffer.from(sigHex, 'hex'));
}

/** File list + sha256 per file (names sorted). Directories only hold files here. */
function snapshot(dir: string): Array<[string, string]> {
  return readdirSync(dir)
    .sort()
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => [name, sha256Hex(readFileSync(join(dir, name)))] as [string, string]);
}

function snapshotEqual(before: Array<[string, string]>, after: Array<[string, string]>, label: string) {
  eq(JSON.stringify(after), JSON.stringify(before), label);
}

test('01. wrong + empty passphrase rejected, correct still works, fixtures intact (module)', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrongpass-module-'));
  const walletId = 'w_test_redo';
  const PASS = randomBytes(24);
  const WRONG = randomBytes(24);
  const EMPTY = Buffer.alloc(0);
  try {
    const key = genKey();
    eq(key.content.length, 166, 'plaintext fixture is 166 bytes (migration-script shape)');
    const sealed = migratePlaintextKeyFile({ keyFileContent: key.content, passphrase: PASS, confirm: true });
    const vaultPath = join(root, `${walletId}.vault.json`);
    writeFileSync(vaultPath, JSON.stringify(sealed), { mode: 0o600 });
    const before = snapshot(root);

    // (a) wrong passphrase REJECTED at every entry point.
    throwsCode(() => openVaultEntry(sealed, WRONG), 'vault_decrypt_failed', '(a) open rejects wrong passphrase');
    throwsCode(
      () => signOnceWithVault({ vaultFile: sealed, passphrase: WRONG, digest: randomBytes(32) }),
      'vault_decrypt_failed',
      '(a) signOnce rejects wrong passphrase',
    );
    const store = new VaultKeyStore(root);
    store.unlock(PASS);
    ok(store.load(walletId) !== null, '(a) setup: correct passphrase loads signer');
    throwsCode(() => store.unlock(WRONG), 'vault_decrypt_failed', '(a) store unlock rejects wrong passphrase while unlocked');
    eq(store.isUnlocked(), true, '(a) still unlocked after wrong unlock refusal');
    ok(store.load(walletId) !== null, '(a) signer still loads after wrong unlock refusal');
    store.lock();
    throwsCode(() => store.unlock(WRONG), 'vault_decrypt_failed', '(a) store unlock rejects wrong passphrase while locked');
    eq(store.isUnlocked(), false, '(a) stays locked after wrong unlock refusal');
    throwsCode(() => store.load(walletId), 'vault_locked', '(a) load reports locked after refused unlock');

    // (b) empty passphrase REJECTED as opener at every entry point.
    throwsCode(() => openVaultEntry(sealed, EMPTY), 'vault_decrypt_failed', '(b) open rejects empty passphrase');
    throwsCode(
      () => signOnceWithVault({ vaultFile: sealed, passphrase: EMPTY, digest: randomBytes(32) }),
      'vault_decrypt_failed',
      '(b) signOnce rejects empty passphrase',
    );
    throwsCode(() => store.unlock(EMPTY), 'vault_empty_passphrase', '(b) store unlock rejects empty passphrase while locked');
    eq(store.isUnlocked(), false, '(b) stays locked after empty unlock refusal');
    store.unlock(PASS);
    throwsCode(() => store.unlock(EMPTY), 'vault_empty_passphrase', '(b) store unlock rejects empty passphrase while unlocked');
    eq(store.isUnlocked(), true, '(b) still unlocked after empty unlock refusal');

    // (c) correct test passphrase still works after all rejections.
    const opened = openVaultEntry(sealed, PASS);
    try {
      eq(opened.publicKeyHex, key.pubHex, '(c) correct passphrase re-opens with the right public key');
      eq(ed25519PublicKeyHexFromSeed(opened.privateKeySeed), key.pubHex, '(c) re-opened seed derives the right public key');
    } finally {
      wipeBytes(opened.privateKeySeed);
    }
    const digest = randomBytes(32);
    const sig = signOnceWithVault({ vaultFile: sealed, passphrase: PASS, digest });
    const sigHex = (sig[0] as Record<string, unknown>)['0'] as string;
    ok(verifySig(key.pubHex, digest, sigHex), '(c) signOnce with correct passphrase verifies');
    store.lock();
    store.unlock(PASS);
    const signer = store.load(walletId);
    ok(signer !== null, '(c) store load with correct passphrase after rejections');
    const sigHex2 = (signer!.signDigest(digest)[0] as Record<string, unknown>)['0'] as string;
    ok(verifySig(key.pubHex, digest, sigHex2), '(c) store signer with correct passphrase verifies');

    // (d) fixture data/state intact after the rejections.
    const after = snapshot(root);
    snapshotEqual(before, after, '(d) fixture files unchanged by rejections');
  } finally {
    wipeBytes(PASS);
    wipeBytes(WRONG);
    rmSync(root, { recursive: true, force: true });
  }
});

test('02. empty-at-seal refused at the module layer, existing files still open', () => {
  const key = genKey();
  const EMPTY = Buffer.alloc(0);
  const PASS = randomBytes(24);
  try {
    // sealVaultEntry refuses an empty passphrase (same code as the other
    // seal validation failures); migratePlaintextKeyFile inherits the
    // refusal because it seals through sealVaultEntry.
    throwsCode(
      () => sealVaultEntry({ privateKeySeed: Buffer.from(key.derB64, 'base64').subarray(-32), publicKeyHex: key.pubHex, passphrase: EMPTY }),
      'vault_migration_refused',
      'sealVaultEntry with empty passphrase',
    );
    throwsCode(
      () => migratePlaintextKeyFile({ keyFileContent: key.content, passphrase: EMPTY, confirm: true }),
      'vault_migration_refused',
      'migratePlaintextKeyFile with empty passphrase',
    );
    // Compatibility: a file sealed with a non-empty passphrase still opens
    // with it and still refuses the empty passphrase as an opener.
    const sealed = migratePlaintextKeyFile({ keyFileContent: key.content, passphrase: PASS, confirm: true });
    const opened = openVaultEntry(sealed, PASS);
    try {
      eq(opened.publicKeyHex, key.pubHex, 'pre-existing sealed file still opens with its passphrase');
    } finally {
      wipeBytes(opened.privateKeySeed);
    }
    throwsCode(() => openVaultEntry(sealed, EMPTY), 'vault_decrypt_failed', 'sealed file refuses empty passphrase as opener');
    // Empty passphrase is refused by unlock() itself, even with no
    // sealed file yet: the refusal leaves the store locked with no
    // state changed, and first provisioning still works afterwards
    // under a non-empty passphrase.
    const root = mkdtempSync(join(tmpdir(), 'vault-empty-unlock-'));
    try {
      const store = new VaultKeyStore(root);
      throwsCode(() => store.unlock(EMPTY), 'vault_empty_passphrase', 'unlock refuses empty passphrase on an empty vault dir');
      eq(store.isUnlocked(), false, 'still locked after refused empty unlock');
      throwsCode(() => store.unlock(''), 'vault_empty_passphrase', 'unlock refuses empty string passphrase too');
      eq(store.isUnlocked(), false, 'still locked after refused empty string unlock');
      eq(readdirSync(root).length, 0, 'no vault file created by the refusal');
      store.unlock(PASS);
      eq(store.isUnlocked(), true, 'non-empty passphrase still unlocks the empty vault dir');
      store.stageNextKey(Buffer.from(key.derB64, 'base64').subarray(-32), key.pubHex);
      store.ensure('w_first');
      ok(store.load('w_first') !== null, 'first provisioning seals and loads under the non-empty passphrase');
      eq(readdirSync(root).filter((n) => n.endsWith('.vault.json')).length, 1, 'exactly one vault file sealed');
      store.lock();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    wipeBytes(PASS);
  }
});

// ─── real migration CLI end-to-end on /tmp fixtures ─────────────────────────

const CLI_ITEMS = [
  { walletId: 'w_10d170ca7938666a2fcf26e4', source: 'w_10d170ca7938666a2fcf26e4.key', target: 'w_10d170ca7938666a2fcf26e4.vault.json', loadable: true },
  { walletId: 'w_e6c40638601ffa819304e575', source: 'w_e6c40638601ffa819304e575.key', target: 'w_e6c40638601ffa819304e575.vault.json', loadable: true },
  { walletId: 'w_10d170ca7938666a2fcf26e4', source: 'w_10d170ca7938666a2fcf26e4.key.retired-1', target: 'w_10d170ca7938666a2fcf26e4.vault.retired-1.json', loadable: false },
] as const;

interface CliFixtures {
  base: string;
  vaultDir: string;
  keys: Record<string, TestKey>;
  sourceSha: Map<string, string>;
}

/** Build a fresh fixture set mirroring the script's hardcoded ITEMS + wallets.db. */
function buildCliFixtures(): CliFixtures {
  const base = mkdtempSync(join(tmpdir(), 'wrongpass-cli-'));
  const vaultDir = join(base, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const keys: Record<string, TestKey> = {};
  const sourceSha = new Map<string, string>();
  const keyBySource: Record<string, TestKey> = {};
  for (const item of CLI_ITEMS) {
    const k = genKey();
    eq(k.content.length, 166, `CLI fixture ${item.source} is 166 bytes`);
    keyBySource[item.source] = k;
    writeFileSync(join(vaultDir, item.source), k.content, { mode: 0o600 });
    sourceSha.set(item.source, sha256Hex(Buffer.from(k.content, 'utf8')));
  }
  keys['w_10d170ca7938666a2fcf26e4'] = keyBySource['w_10d170ca7938666a2fcf26e4.key'];
  keys['w_e6c40638601ffa819304e575'] = keyBySource['w_e6c40638601ffa819304e575.key'];
  const db = new DatabaseSync(join(base, 'wallets.db'));
  try {
    db.exec('CREATE TABLE agent_wallets (wallet_id TEXT PRIMARY KEY, signing_public_key TEXT NOT NULL)');
    const stmt = db.prepare('INSERT INTO agent_wallets (wallet_id, signing_public_key) VALUES (?, ?)');
    stmt.run('w_10d170ca7938666a2fcf26e4', keys['w_10d170ca7938666a2fcf26e4'].pubHex);
    stmt.run('w_e6c40638601ffa819304e575', keys['w_e6c40638601ffa819304e575'].pubHex);
  } finally {
    db.close();
  }
  return { base, vaultDir, keys, sourceSha };
}

function runCli(vaultDir: string, passphrase: string | null, confirm: boolean) {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  env['AGENTTRUST_VAULT_DIR'] = vaultDir;
  if (passphrase === null) delete env['AGENTTRUST_VAULT_PASSPHRASE'];
  else env['AGENTTRUST_VAULT_PASSPHRASE'] = passphrase;
  const args = [TSX, MIGRATE_SCRIPT];
  if (confirm) args.push('--confirm');
  return spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 120_000 });
}

test('03. real migration CLI: passphrase-acquisition exit codes (fixtures)', () => {
  // NOTE — why there is no exit-0 run here: a full end-to-end success is
  // impossible with fixtures BY DESIGN. loadExpectedPublicKeys refuses
  // any wallets.db key whose public key does not start with the hardcoded
  // staging prefixes (1f330fc2d385…, cd656feb32d7…, 6d431f20beb6…), and
  // the sealed file must then match that key. Fabricating such a key
  // needs a 48-bit pubkey-prefix preimage (infeasible) or the real
  // staging keys (forbidden here). So this test verifies the acquisition
  // gate — the part the CLI itself decides — and proves a non-empty
  // passphrase, right or wrong, passes acquisition identically and
  // reaches the same DB-prefix gate. The seal + re-open + signing proof
  // under one passphrase is covered at module level (test 01); the
  // script re-uses the same in-process passphrase buffer for all three.
  // A non-empty passphrase (correct or wrong) passes acquisition and
  // fails later at the wallets.db prefix gate: exit 1, nothing sealed.
  for (const label of ['correct', 'wrong'] as const) {
    const fx = buildCliFixtures();
    try {
      const pass = randomBytes(24).toString('base64');
      const r = runCli(fx.vaultDir, pass, true);
      eq(r.status, 1, `CLI ${label} passphrase passes acquisition, fails at DB prefix gate (got ${r.status}; stderr: ${r.stderr})`);
      ok(/public key prefix mismatch/.test(r.stderr), `CLI ${label}: failure names the DB prefix gate, not the passphrase`);
      for (const item of CLI_ITEMS) {
        ok(!existsSync(join(fx.vaultDir, item.target)), `CLI ${label}: no target written ${item.target}`);
        eq(
          sha256Hex(readFileSync(join(fx.vaultDir, item.source))),
          fx.sourceSha.get(item.source),
          `CLI ${label}: source untouched ${item.source}`,
        );
      }
    } finally {
      rmSync(fx.base, { recursive: true, force: true });
    }
  }
  // Empty passphrase: refused at acquisition, exit 2, nothing written.
  {
    const fx = buildCliFixtures();
    try {
      const r = runCli(fx.vaultDir, '', true);
      eq(r.status, 2, `CLI empty passphrase exits 2 (got ${r.status}; stdout: ${r.stdout}; stderr: ${r.stderr})`);
      ok(/AGENTTRUST_VAULT_PASSPHRASE is not set/.test(r.stderr), 'CLI empty: refusal names the passphrase variable');
      for (const item of CLI_ITEMS) {
        ok(!existsSync(join(fx.vaultDir, item.target)), `CLI empty: no target written ${item.target}`);
        eq(
          sha256Hex(readFileSync(join(fx.vaultDir, item.source))),
          fx.sourceSha.get(item.source),
          `CLI empty: source untouched ${item.source}`,
        );
      }
    } finally {
      rmSync(fx.base, { recursive: true, force: true });
    }
  }
  // Unset passphrase: same refusal as empty, exit 2.
  {
    const fx = buildCliFixtures();
    try {
      const r = runCli(fx.vaultDir, null, true);
      eq(r.status, 2, `CLI unset passphrase exits 2 (got ${r.status}; stderr: ${r.stderr})`);
      ok(/AGENTTRUST_VAULT_PASSPHRASE is not set/.test(r.stderr), 'CLI unset: refusal names the passphrase variable');
      for (const item of CLI_ITEMS) {
        ok(!existsSync(join(fx.vaultDir, item.target)), `CLI unset: no target written ${item.target}`);
      }
    } finally {
      rmSync(fx.base, { recursive: true, force: true });
    }
  }
  // Missing --confirm: exit 2, nothing written.
  {
    const fx = buildCliFixtures();
    try {
      const r = runCli(fx.vaultDir, randomBytes(24).toString('base64'), false);
      eq(r.status, 2, `CLI no --confirm exits 2 (got ${r.status}; stderr: ${r.stderr})`);
      ok(/re-run with --confirm/.test(r.stderr), 'CLI no-confirm: refusal names --confirm');
      for (const item of CLI_ITEMS) {
        ok(!existsSync(join(fx.vaultDir, item.target)), `CLI no-confirm: no target written ${item.target}`);
      }
    } finally {
      rmSync(fx.base, { recursive: true, force: true });
    }
  }
  // Missing vault dir: exit 2.
  {
    const fx = buildCliFixtures();
    try {
      const r = runCli(join(fx.base, 'no-such-dir'), randomBytes(24).toString('base64'), true);
      eq(r.status, 2, `CLI missing vault dir exits 2 (got ${r.status}; stderr: ${r.stderr})`);
      ok(/AGENTTRUST_VAULT_DIR is not set/.test(r.stderr), 'CLI missing dir: refusal names the vault dir variable');
    } finally {
      rmSync(fx.base, { recursive: true, force: true });
    }
  }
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
console.log(`\nvault-wrong-passphrase: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
