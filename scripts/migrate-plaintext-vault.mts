/**
 * One-off STAGING migration: plaintext agent-key files -> sealed vault v2.
 *
 * Operator-run only, as the vault owner (agenttrust-pairing), from the
 * repo worktree. It seals the staging plaintext keys that were never
 * migrated into `<walletId>.vault.json` (0600, AES-256-GCM, scrypt)
 * using `migratePlaintextKeyFile` with explicit confirmation, then
 * verifies each sealed file opens with the passphrase and that the
 * signing path loads the CORRECT key (VaultKeyStore.load + real
 * Ed25519 sign + verify against the recorded public key).
 *
 * The expected public keys are NOT baked into this script: they are
 * loaded at runtime, read-only, from the staging wallet database
 * (`wallets.db`, sibling of the vault directory) — the same durable
 * record the application itself reads. A sealed file whose public key
 * does not match the database record is refused, so a wrong file can
 * never be sealed silently. The retired key is verified by its
 * 12-hex public-key prefix only (from the vault directory's event
 * log), and is never loadable for signing.
 *
 * What it does NOT do:
 *   - never modifies or deletes a source `.key` file: the operator
 *     deletes the plaintext files by hand only after this script
 *     reports every file sealed + verified + signing-ok;
 *   - never prints, logs, or stores the passphrase, a seed, or any
 *     private key material (public-key 12-hex prefixes and SHA-256
 *     hashes of source files only);
 *   - never touches production: the vault directory comes only from
 *     AGENTTRUST_VAULT_DIR, and the passphrase only from
 *     AGENTTRUST_VAULT_PASSPHRASE (read once, wiped after use).
 *
 * Run (operator, own session, after adding AGENTTRUST_VAULT_PASSPHRASE
 * to the staging 0600 env file):
 *   cd /home/ubuntu/t61-d1d3-implementation
 *   sudo -n -u agenttrust-pairing bash -c 'set -a; source /home/agenttrust-pairing/.agenttrust/pairing.env; set +a; exec /opt/agenttrust/node_modules/.bin/tsx scripts/migrate-plaintext-vault.mts --confirm'
 *
 * The passphrase never crosses chat, a log, or shell history: it is
 * read from the env file on the host by the process itself.
 */
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  migratePlaintextKeyFile,
  openVaultEntry,
  parseVaultFile,
  VaultKeyStore,
} from '../src/pairing/embeddedVault.js';
import { wipeBytes } from '../src/pairing/hdDerivation.js';

const SPKI_ED25519_PREFIX = '302a300506032b6570032100';

interface Item {
  walletId: string;
  source: string;
  target: string;
  expectedPrefix: string;
  loadable: boolean;
}

const ITEMS: Item[] = [
  {
    walletId: 'w_10d170ca7938666a2fcf26e4',
    source: 'w_10d170ca7938666a2fcf26e4.key',
    target: 'w_10d170ca7938666a2fcf26e4.vault.json',
    expectedPrefix: '1f330fc2d385',
    loadable: true,
  },
  {
    walletId: 'w_e6c40638601ffa819304e575',
    source: 'w_e6c40638601ffa819304e575.key',
    target: 'w_e6c40638601ffa819304e575.vault.json',
    expectedPrefix: 'cd656feb32d7',
    loadable: true,
  },
  {
    walletId: 'w_10d170ca7938666a2fcf26e4',
    source: 'w_10d170ca7938666a2fcf26e4.key.retired-1',
    target: 'w_10d170ca7938666a2fcf26e4.vault.retired-1.json',
    expectedPrefix: '6d431f20beb6',
    loadable: false,
  },
];

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Load the expected signing public key per loadable wallet from the
 * staging wallet database, read-only. The database is the sibling
 * `wallets.db` of the vault directory. Refuses when the database is
 * missing, a wallet has no record, or a stored key is malformed.
 * No key material is baked into this script.
 */
export function loadExpectedPublicKeys(vaultDir: string): Map<string, string> {
  const walletsDb = join(dirname(vaultDir), 'wallets.db');
  if (!existsSync(walletsDb)) {
    throw new Error(`wallet database missing: ${walletsDb}`);
  }
  const out = new Map<string, string>();
  const db = new DatabaseSync(walletsDb, { readOnly: true });
  try {
    const stmt = db.prepare('SELECT signing_public_key FROM agent_wallets WHERE wallet_id = ?');
    for (const item of ITEMS.filter((i) => i.loadable)) {
      const row = stmt.get(item.walletId) as { signing_public_key?: unknown } | undefined;
      const key = row?.['signing_public_key'];
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/i.test(key)) {
        throw new Error(`no usable signing public key in wallets.db for ${item.walletId}`);
      }
      if (!key.toLowerCase().startsWith(item.expectedPrefix)) {
        throw new Error(`wallets.db public key prefix mismatch for ${item.walletId}`);
      }
      out.set(item.walletId, key.toLowerCase());
    }
  } finally {
    db.close();
  }
  return out;
}

function writeAtomic0600(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
}

function main(): void {
  if (!process.argv.includes('--confirm')) {
    console.error('refusing: re-run with --confirm (explicit operator approval)');
    process.exit(2);
  }
  const vaultDir = process.env.AGENTTRUST_VAULT_DIR;
  if (!vaultDir || !existsSync(vaultDir) || !statSync(vaultDir).isDirectory()) {
    console.error('refusing: AGENTTRUST_VAULT_DIR is not set to an existing directory');
    process.exit(2);
  }
  const passphraseEnv = process.env.AGENTTRUST_VAULT_PASSPHRASE;
  if (passphraseEnv === undefined || passphraseEnv.length === 0) {
    console.error('refusing: AGENTTRUST_VAULT_PASSPHRASE is not set');
    process.exit(2);
  }
  const passphrase = Buffer.from(passphraseEnv, 'utf8');
  delete process.env.AGENTTRUST_VAULT_PASSPHRASE;
  try {
    const expectedKeys = loadExpectedPublicKeys(vaultDir);
    for (const item of ITEMS) {
      const sourcePath = join(vaultDir, item.source);
      const targetPath = join(vaultDir, item.target);
      if (!existsSync(sourcePath)) throw new Error(`source missing: ${item.source}`);
      if (statSync(sourcePath).size !== 166) {
        throw new Error(`source size unexpected for ${item.source}: ${statSync(sourcePath).size} (expected 166)`);
      }
      if (existsSync(targetPath)) throw new Error(`target already exists, refusing to overwrite: ${item.target}`);
      const content = readFileSync(sourcePath, 'utf8');
      const sourceSha = sha256Hex(content);
      const sealed = migratePlaintextKeyFile({
        keyFileContent: content,
        passphrase,
        confirm: true,
      });
      const expected = expectedKeys.get(item.walletId);
      if (expected !== undefined) {
        if (sealed.publicKeyHex.toLowerCase() !== expected) {
          throw new Error(`sealed public key mismatch for ${item.source}`);
        }
      } else if (!sealed.publicKeyHex.toLowerCase().startsWith(item.expectedPrefix)) {
        throw new Error(`sealed public key prefix mismatch for ${item.source}`);
      }
      writeAtomic0600(targetPath, JSON.stringify(sealed));
      // Verify the written file opens with this passphrase and carries
      // the expected public key.
      const opened = openVaultEntry(parseVaultFile(readFileSync(targetPath, 'utf8')), passphrase);
      try {
        if (expected !== undefined) {
          if (opened.publicKeyHex.toLowerCase() !== expected) {
            throw new Error(`re-opened public key mismatch for ${item.target}`);
          }
        } else if (!opened.publicKeyHex.toLowerCase().startsWith(item.expectedPrefix)) {
          throw new Error(`re-opened public key prefix mismatch for ${item.target}`);
        }
      } finally {
        wipeBytes(opened.privateKeySeed);
      }
      console.log(`sealed ${item.walletId} -> ${item.target} pub=${item.expectedPrefix}… source-sha256=${sourceSha}`);
    }

    // Signing-path proof for the loadable wallets: VaultKeyStore.load
    // must return a signer for the CORRECT key, and a signature over a
    // fixed test digest must verify against the recorded public key.
    // No network, no broadcast, no transaction.
    const store = new VaultKeyStore(vaultDir);
    store.unlock(passphrase);
    try {
      const digest = createHash('sha256').update('agenttrust-vault-migration-verify').digest();
      for (const item of ITEMS.filter((i) => i.loadable)) {
        const expected = expectedKeys.get(item.walletId)!;
        const signer = store.load(item.walletId);
        if (!signer) throw new Error(`signing path: no signer loaded for ${item.walletId}`);
        if (signer.publicKeyHex.toLowerCase() !== expected) {
          throw new Error(`signing path: wrong key loaded for ${item.walletId}`);
        }
        const sig = signer.signDigest(digest);
        const sigHex = (sig[0] as Record<string, unknown>)['0'] as string;
        const pubDer = Buffer.concat([
          Buffer.from(SPKI_ED25519_PREFIX, 'hex'),
          Buffer.from(expected, 'hex'),
        ]);
        const ok = edVerify(
          null,
          digest,
          createPublicKey({ key: pubDer, format: 'der', type: 'spki' }),
          Buffer.from(sigHex, 'hex'),
        );
        if (!ok) throw new Error(`signing path: signature did not verify for ${item.walletId}`);
        console.log(`signing-ok ${item.walletId} pub=${item.expectedPrefix}…`);
      }
    } finally {
      store.lock();
    }
    console.log(
      'done: 3 vault files written + verified, signing path proven for 2 active wallets. ' +
        'Source .key files untouched — delete them by hand only after this verification, then restart the staging service.',
    );
  } finally {
    wipeBytes(passphrase);
  }
}

main();
