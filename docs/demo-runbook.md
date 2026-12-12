# AgentTrust x402 — Demo Runbook

Reproducible guide for the real-payment demo. There are two demos here; do not confuse them:

- **Evidence demo (for judges, reproducible anywhere).** Re-verifies the recorded
  payment against the live Testnet chain. Read-only, no wallet, no key, no broadcast.
  This is the demo to run.
- **Live payment (operator only, one-time).** Settles a new payment through the three
  services. It needs the sender and sponsor wallets and spends Testnet CCD. It is
  documented for reproducibility, not for judges to repeat — the one payment it
  produced is already recorded in [`docs/demo-real-payment.md`](demo-real-payment.md).

## Prerequisites

- Node.js ≥ 22 and npm. Verified on Node 24.22.1 / npm 10.9.4.
- A checkout of this repository with dependencies installed:
  ```bash
  npm ci
  npm run build   # tsc — emits dist/
  ```
- Outbound HTTPS to `grpc.testnet.concordium.com:20000` and `testnet.ccdscan.io`
  (for the evidence demo). The test suite is mostly offline, but not entirely: at
  least one suite verifies an owner against the live registry MCP service, so a full
  `npm test` run can fail on external rate limiting (HTTP 429) even when the code is
  unchanged.
- For the evidence demo: nothing else. No wallet, no private key, no seed phrase,
  no API key, no `.env` file.
- For the live payment: the deployment described below, plus the sender and sponsor
  wallet exports held by the operator. Those files are never in this repository.

## Non-secret configuration

There is no `.env.example` template in this repository. The current deployment
definitions are the source of truth: `deploy/recover-deployment.sh` generates the
per-service env files (mode 0600, owned by each service user), and the systemd units
in `deploy/systemd/` start the services from them. See
[`docs/authorization-owner.md`](authorization-owner.md) and
[`docs/configuration.md`](configuration.md) for the variable reference. The recorded
2026-11-11 payment ran under an earlier arrangement (one OS user, a database shared
between Facilitator and Owner, `setsid`/`nohup` startup); that arrangement is
historical, current code rejects the shared database as a misconfiguration, and it
must not be rebuilt from older descriptions. Production deployment of the current
build has not been authorized; the definitions below describe the self-hosted
Testnet deployment shape, not a production service.

The table below covers only the three services in this demo (Authorization
Owner, Signing Service, Facilitator). A fourth unit, the resource server, has
its own `resource.env` (in the facilitator user's home) and is outside this
demo's scope, so it is not listed here.

| File | Service user |
|---|---|
| `/home/agenttrust-owner/.agenttrust/owner.env` | `agenttrust-owner` (UID 1102) |
| `/home/agenttrust-signing/.agenttrust/signing.env` | `agenttrust-signing` (UID 1103) |
| `/home/agenttrust/.agenttrust/facilitator.env` | `agenttrust` (UID 1101) |

Public, verifiable values in the generated env files (digests and wallet paths are
operator-held and are not reproduced here):

| Setting | Value |
|---|---|
| `FACILITATOR_MODE` | `real` |
| `FACILITATOR_NETWORK` / `AUTHZ_NETWORK` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (Testnet) |
| `FACILITATOR_HOST` / `FACILITATOR_PORT` | `127.0.0.1` / `8787` |
| `FACILITATOR_SENDER_VERIFICATION` | `sdk` |
| `FACILITATOR_NODE_HOST` / `FACILITATOR_NODE_PORT` / `FACILITATOR_NODE_USE_TLS` | `grpc.testnet.concordium.com` / `20000` / `1` |
| `FACILITATOR_DB_PATH` | facilitator settlement database (path set in `facilitator.env`) |
| `AUTHZ_SETTLEMENT_DB_FILE` | the same settlement database file, opened read-only by the Owner |
| `AUTHZ_DB_FILE` | Owner-private authorization database — a different file in a different directory from the settlement database |
| `AUTHZ_AUTHORIZATION_KEY_FILE` | required; Owner certificate-signing key file, mode 0600, owned by the Owner UID |
| `FACILITATOR_AUTHZ_SOCKET` / `SIGNING_OWNER_SOCKET` | `/var/lib/agenttrust/sockets/authz.sock` |
| `FACILITATOR_SIGNING_SERVICE_SOCKET` | `/var/lib/agenttrust/sockets/sign.sock` |
| `FACILITATOR_SIGNING_SERVICE_UID` | `1103` in `facilitator.env` (the signing service); `1101` in `signing.env` (the facilitator peer it accepts) |
| `SIGNING_OWNER_UID` / `AUTHZ_SIGNING_SERVICE_UID` | `1102` / `1103` |
| `FACILITATOR_MAX_ENERGY` = `AUTHZ_MAX_ENERGY` | `1000` |
| `FACILITATOR_MAX_FEE_MICROCCD` | `10000000` (10 CCD) |
| `FACILITATOR_SETTLE_TOKEN_SHA256` | required in real mode; only the SHA-256 digest is stored, never the token |
| `FACILITATOR_RECONCILE_ENABLED` | `1` in the generated `facilitator.env`, together with `FACILITATOR_OPERATOR_TOKEN_SHA256` (digest only) |
| `FACILITATOR_EVIDENCE_MODE` | `grpc` |
| `AUTHZ_SEED_FIXTURES` | must be unset — setting it to any value, including `0`, refuses Owner startup |
| `AUTHZ_POLICY_VERSION` | `v348` |

Never put a real token, wallet export, or an env file with secrets into the
repository. The code deployment directory is `/opt/agenttrust`; each service home is
mode 0750 with `.agenttrust` at 0700.

## Startup order

Operator only, on the authorized self-hosted Testnet deployment host. The systemd
units enforce the order with `Requires=` + `After=`: Owner, then Signing Service,
then Facilitator. Do not start the Facilitator before the other two — real mode
refuses to start if the Signing Service is unreachable, and `/healthz` reports
unhealthy until the Owner is reachable. Starting the services does not authorize a
payment; the live payment below remains one-time and approval-gated.

```bash
sudo systemctl start agenttrust-owner
sudo systemctl start agenttrust-signing
sudo systemctl start agenttrust-facilitator
```

Expect in `journalctl -u agenttrust-owner`: `owner listening on
/var/lib/agenttrust/sockets/authz.sock`. Expect in
`journalctl -u agenttrust-signing`: `service listening pid=… uid=1103
socket=/var/lib/agenttrust/sockets/sign.sock signer=loaded source=env`; the sponsor
export must already be in place, mode 0600 and owned by `agenttrust-signing`, or the
service refuses to start. Expect in `journalctl -u agenttrust-facilitator`:
`authorization owner reachable; separate owner database …`,
`facilitator listening on http://127.0.0.1:8787 (mode=real)`, and
`real mode: this process holds no private keys …`.

## Demo commands

### Evidence demo (judges — run this)

```bash
npx tsx scripts/demo-real-payment.mts
```

Expected: exit 0 and `DEMO PASSED`, with every applicable check passing. The full
15 passed / 0 failed / 0 skipped result was recorded on the 2026-11-11 deployment,
where all three DB tables lived in one file. On a machine without the live services,
the facilitator checks report `SKIP` instead of failing, and on a current
split-storage deployment the script's single-database DB checks also report `SKIP`
(see DB checks below); the on-chain checks are authoritative and must all pass. The
script performs no signing, no POST, and no broadcast.

### Liveness checks (manual)

```bash
curl -s http://127.0.0.1:8787/healthz
# {"ok":true,"mode":"real","network":"ccd:4221332d34e1694168c2a0c0b3fd0f27","canSign":true,"ownerReachable":true}

curl -s http://127.0.0.1:8787/supported
# {"kinds":[{"x402Version":2,"scheme":"exact","network":"ccd:4221332d…","extra":{"feePayer":"3xRV448Q…"}}],…}
```

### DB checks (read-only)

Authorization records and settlement records now live in different databases: the
Owner-private database (`AUTHZ_DB_FILE` in `owner.env`) holds `authorizations`
(one row per decision, with `decision` either `'approved'` or `'rejected'`), and
the facilitator settlement database (`FACILITATOR_DB_PATH` in `facilitator.env`)
holds `payments` and `settlements`. Read both paths from the env files on the
deployment host; do not assume a fixed path. The counts below are the recorded
values for the 2026-11-11 payment, not a guarantee about a database's current
contents. Replace both `<path from ...>` placeholders below with the actual
paths you read from those env files — the placeholders are not literal paths:

```bash
FACILITATOR_DB_PATH=<path from facilitator.env> \
AUTHZ_DB_FILE=<path from owner.env> \
python3 -c "
import os, sqlite3
settlement = sqlite3.connect(f\"file:{os.environ['FACILITATOR_DB_PATH']}?mode=ro\", uri=True)
owner = sqlite3.connect(f\"file:{os.environ['AUTHZ_DB_FILE']}?mode=ro\", uri=True)
print('payments', settlement.execute('SELECT COUNT(*) FROM payments').fetchone()[0])
print('settlements', settlement.execute('SELECT COUNT(*) FROM settlements').fetchone()[0])
print('approved', owner.execute(\"SELECT COUNT(*) FROM authorizations WHERE decision='approved'\").fetchone()[0])
"
# recorded 2026-11-11: payments 1, settlements 1, approved 1
```

The evidence demo script's own DB checks look for all three tables in one database
at `FACILITATOR_DB_PATH` (default `/home/agenttrust/.agenttrust/facilitator.db`), so
on a split-storage deployment they report `SKIP` rather than passing. That is
expected; the on-chain checks are authoritative.

### Live payment (operator only — do not repeat without approval)

The one recorded payment was produced once, on 2026-11-11, with operator approval, as
follows. This is a historical record, not a procedure to repeat as written: the
sender was the owner account itself, from before the current identity split (today
the Agent Wallet account is the operational sender and the owner's Browser Wallet
provides owner authorization only, never the sender), and the current deployment
additionally requires settle-token authentication and Owner authorization
certificates. Do not run a second payment without a new approval: the spending limit
is one payment transaction, and the evidence-backed finalized settlement total
remains one payment of 1 microCCD.

1. Preflight (read-only): sender/sponsor/recipient account info from the live node
   (`scripts/sponsor-account-verify.mts`, `scripts/sender-wallet-verification.mts`),
   node connectivity (`scripts/testnet-readonly.mts`, 8/8).
2. Build the payment envelope (operator machine only): sender loads its export with
   `parseWallet` + `buildAccountSigner`, fetches its live nonce (13), builds a V1
   sponsored transfer — recipient `3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB`,
   amount `1` microCCD, expiry now + 300 s, `executionEnergyAmount` 300, sponsor
   `3xRV448Q…` — signs it with `Transaction.sign`, and wraps it in the x402 v2
   envelope (`buildPaymentRequirements`, `preflightPaymentPayload`). The envelope is a
   temporary file, mode 0600, deleted after the test.
3. `POST /verify` with the envelope → `isValid: true`.
4. `POST /settle` with the same envelope, exactly once → `success: true`,
   `finality: "finalized"`, transaction hash.
5. Verify on chain (`getBlockItemStatus`) and in the DB (counts above), then replay
   `POST /settle` with the same envelope once to prove idempotency
   (`idempotentReplay: true`, same hash). Never re-broadcast on an ambiguous result;
   reconcile by hash instead.

## Verification of results

Values recorded for the 2026-11-11 payment. Nonces and database counts are dated
observations, not current expectations: later activity changes them, and a mismatch
today does not by itself contradict the recorded payment.

| Check | Recorded 2026-11-11 |
|---|---|
| `demo-real-payment.mts` | exit 0, 15 passed / 0 failed / 0 skipped on that deployment; `SKIP` for facilitator/DB checks elsewhere is expected |
| `/healthz` | HTTP 200, `ok:true`, `mode:real`, `canSign:true`, `ownerReachable:true` |
| `/supported` | `scheme:exact`, Testnet network, `feePayer` + signer = sponsor |
| DB counts | payments 1, settlements 1, approved 1 |
| Explorer | status `finalized`, amount `0.000001 CCD`, energy `635` |
| Sender nonce | 14 (was 13 before the payment; unchanged by the replay) |
| Sponsor nonce | 1 (unchanged — a sponsored transaction consumes the sender's nonce) |

## Cleanup

Operator only. Stop in reverse order (Facilitator, Signing Service, Owner);
systemd also enforces this through the units' dependencies:

```bash
sudo systemctl stop agenttrust-facilitator
sudo systemctl stop agenttrust-signing
sudo systemctl stop agenttrust-owner
```

Then confirm with `systemctl is-active agenttrust-facilitator agenttrust-signing
agenttrust-owner` that all three are inactive and port 8787 is closed. **Do not
delete** the databases, the env files, or the wallet exports as part of cleanup —
they are the deployment state. Delete only files you created for the test (temporary
build/verify scripts, the payment envelope).

The evidence demo creates no transaction by construction (no signing, no POST, no
broadcast). If you recorded the sender nonce and DB counts before running it, they
must be unchanged afterwards; the 2026-11-11 values (sender nonce 14, counts 1/1/1)
are historical and are not the expected current values.

## Troubleshooting

- **Facilitator exits 2 with `configuration error`.** Read the message: it names the
  missing or mismatched setting (signing service unreachable, wallet file not
  deployment-ready, node genesis mismatch, Owner database misconfiguration — the
  Owner-private and settlement databases must be different files in different
  directories). Fix the configuration; do not switch to mock mode to hide it.
- **`/healthz` returns 503 with `ownerReachable: false`.** The Owner is down or its
  socket/database configuration does not match the Facilitator's. Check
  `journalctl -u agenttrust-owner` first, then the socket path and the
  `AUTHZ_DB_FILE` / `AUTHZ_SETTLEMENT_DB_FILE` split in `owner.env` against
  `FACILITATOR_DB_PATH` in `facilitator.env`.
- **Demo script reports a transient gRPC 502.** The Testnet node or proxy hiccuped on
  a read. Re-run the script; a read-only check may be retried freely.
- **Demo script reports `SKIP` for facilitator/DB checks.** Expected on a machine
  without the deployment. The on-chain checks are the authoritative ones.
- **Port 8787 already in use.** A Facilitator is already running; check
  `systemctl status agenttrust-facilitator` before starting another one.
