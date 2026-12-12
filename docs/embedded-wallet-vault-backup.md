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
- Never store the passphrase next to the backup. A backup without its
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
3. Start the pairing server — it always starts locked (see below) — and
   unlock it through an operator route. A restored vault is useless until
   unlocked with the original passphrase.
4. Verify: `GET /api/vault/status` reports `locked: false` after unlock, and
   the wallet readiness probe reports the signing key `stored` for the
   restored wallet. Never print or log key material during verification.

## Unlock routes

The vault always starts locked, including after a restart and after a
restore. The launcher never unlocks it from the environment:
`AGENTTRUST_VAULT_PASSPHRASE` is not an unlock route — if it is present in
the launcher's environment it is deleted unseen at startup and unlocks
nothing. Do not set it for the launcher expecting an unlock. (Separate
one-shot operator scripts that read this variable for their own operation do
not unlock the running pairing server.)

Unlock happens only through an operator route:

| Route | Behaviour |
| --- | --- |
| Startup hidden terminal prompt | Only when stdin is a terminal. Echo is disabled and the passphrase is never stored. An empty answer, an abort, or non-terminal stdin (for example under a service manager) leaves the vault locked. |
| `POST /api/vault/unlock` | Operator-only: requires a live owner-paired session matching the configured operator. Loopback reachability alone is not access control. The passphrase in the request body is used once and is never logged, echoed, or stored. |
| `POST /api/vault/lock` | Same operator gate as unlock. Locks immediately. `GET /api/vault/status` answers the lock boolean only. |

A wrong passphrase does not unlock the vault. When sealed vault files exist,
the passphrase is validated against them before any state is replaced, so a
failed unlock leaves the vault exactly as it was — still locked, or still
unlocked under the previous passphrase. Through the HTTP route a wrong
passphrase is refused with `422 vault_unlock_failed`. An empty passphrase is
refused outright. Only when no sealed vault file exists yet is there nothing
to validate against; the first provisioning then seals under the passphrase
that was supplied.

## Idle lock

`AGENTTRUST_VAULT_IDLE_TTL_SECONDS` (default `900`, 15 minutes) bounds how
long the vault stays unlocked without use. The launcher checks every 60
seconds; when the idle time passes the TTL the vault locks itself. Signing
use, staging, provisioning, and rotation all refresh the activity clock.
A non-positive TTL disables the idle lock (not recommended). Locking never
deletes files; unlock again to resume.

## What is NOT backed up

- The passphrase. Loss means the vault files cannot be opened, and recovery
  is not guaranteed: containment through the owner recovery credential is
  race-based best effort — a compromised agent credential can drain the
  account or remove the recovery credential first, and an off-chain pause
  does not lock that key out on chain. Re-provisioning a new wallet does not
  restore funds already moved. Neither a backup without its passphrase nor
  the recovery path is a recovery guarantee.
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
