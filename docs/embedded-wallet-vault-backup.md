# Embedded Wallet — Vault Backup and Restore

The pairing server keeps agent signing keys in an encrypted vault on disk
(`src/pairing/embeddedVault.ts`, `VaultKeyStore`). This document is the only
supported backup/export path. There is no plaintext export.

## What is stored

| Path | Contents |
| --- | --- |
| `<vault-dir>/<walletId>.vault.json` | Sealed key file: scrypt (N=16384, r=8, p=1, 32-byte key, 16-byte salt) + AES-256-GCM, 0600, atomic write. Holds the seed, public key, credential index, and the derivation path (`m/44'/919'/<account>'/0/<keyIndex>'`, or `null` when none was staged). |
| `<vault-dir>/<walletId>.vault.pending.json` | Sealed next-index key while a rotation is pending. |
| `<vault-dir>/<walletId>.vault.retired-<n>.json` | Sealed previous key after a rotation is confirmed. |
| `<vault-dir>/events.jsonl` | Append-only audit log (custody events only, no key material). |

The vault directory defaults to `<repo>/agent-vault` and is overridden by
`AGENTTRUST_VAULT_DIR`. The vault files are encrypted at rest; the passphrase
is never stored on disk by the server.

## Backup

Copy the whole vault root, file-for-file, onto encrypted media:

```sh
cp -a "$AGENTTRUST_VAULT_DIR" /mnt/encrypted-media/agent-vault-backup-YYYY-MM-DD
```

Rules:

- Copy the **whole directory**. A single `<walletId>.vault.json` without its
  `events.jsonl` and any `pending`/`retired` siblings is an incomplete backup
  (rotation state and audit history are lost).
- Never export plaintext seeds, private keys, or the passphrase. There is no
  supported command that writes key material in the clear; if a procedure
  asks for one, stop — it is not this procedure.
- Never store the passphrase next to the backup. The operator holds the
  passphrase separately (paper / password manager). A backup without its
  passphrase is unrecoverable by design.
- Verify the copy after it lands: compare file counts and sizes, and confirm
  every `*.vault.json` still parses as a vault file (version 2). Do not open
  a vault file with the passphrase to "test" a backup — that decrypts key
  material outside the server; the restore check below is the test.

## Restore

1. Stop the pairing server. The server and any provisioning tool share the
   vault directory; never restore while either is running.
2. Copy the backup back over the vault directory (`cp -a` again, preserving
   modes — vault files must stay 0600).
3. Start the pairing server and unlock it (see below). A restored vault is
   useless until unlocked with the original passphrase.
4. Verify: `GET /api/vault/status` reports `locked: false` after unlock, and
   the wallet readiness probe reports the signing key `stored` for the
   restored wallet. Never print or log key material during verification.

## Unlock routes

| Route | Behaviour |
| --- | --- |
| Startup TTY prompt | Preferred. The launcher reads the passphrase with echo disabled and never stores it. |
| `AGENTTRUST_VAULT_PASSPHRASE` | Last resort. Read once at startup, then deleted from `process.env`. Never set it in a committed file or a shell history. |
| `POST /api/vault/unlock` | Loopback-only. Body `{ "passphrase": "..." }`, used once, never logged, echoed, or stored. |
| `POST /api/vault/lock` | Locks immediately. `GET /api/vault/status` answers the lock boolean only. |

A wrong passphrase is not detected at unlock time: decryption is attempted
per file at load time, so a wrong passphrase reads as "no signing identity"
until the operator unlocks with the right one. Re-unlock with the correct
passphrase; nothing is lost.

## Idle lock

`AGENTTRUST_VAULT_IDLE_TTL_SECONDS` (default `900`, 15 minutes) bounds how
long the vault stays unlocked without use. The launcher checks every 60
seconds; when the idle time passes the TTL the vault locks itself. Signing
use, staging, provisioning, and rotation all refresh the activity clock.
A non-positive TTL disables the idle lock (not recommended). Locking never
deletes files; unlock again to resume.

## What is NOT backed up

- The passphrase. The operator holds it; loss means the vault files cannot
  be opened, and the only recovery is re-provisioning a new wallet from the
  recovery phrase (a separate, operator-held secret).
- The recovery phrase itself. It is never written to disk by the server; the
  provisioning CLI (`scripts/provision-wallet.mts`) reads it once through a
  hidden prompt and wipes its buffers before exiting.
- Pairing/permission state. That lives in the state database
  (`AGENTTRUST_STATE_DB`, default `<repo>/pairing-permissions.db`); back it
  up separately if pairing continuity matters.

## Interim-custody note

The vault is interim custody: the launcher process holds the key store
in-process while unlocked. The out-of-process signing service is the intended
final boundary; until it exists, treat a running, unlocked pairing server as
holding key material, and keep its host loopback-only.
