# Authorization Owner — deployment and operations

The Authorization Owner is the separate sponsor-authorization service that
decides whether the sponsor may sign a payment. The facilitator never decides
on its own in real mode: it asks the Owner over the `agenttrust-authz v1` IPC
protocol. Storage is split. The Owner writes authorization state only to its
own private database and reads facilitator settlement state through a
read-only interface; it never writes the settlement database. An approval
binds the exact transaction — payment digest, transaction digest and type,
sender, sponsor, recipient, asset, amount, network, energy, fee cap, and
expiry — and the Owner returns a signed certificate for that binding. The
signing service verifies the certificate against the transaction it is about
to sign and consumes the authorization at the Owner before signing, so one
approval can produce at most one sponsor signature.

Scope is Concordium Testnet. No production deployment is authorized; the
examples below are the Testnet service layout (three distinct UIDs), not a
production configuration.

## Architecture

```
client payment ──► facilitator (uid 1101)
                      │ 1. validate → claim (fresh: `created`, no hash;
                      │    resumable: `prepared` with durable hash)
                      │ 2. sender verification (SDK, before authorization)
                      │ 3. wire conversion (exact transaction digest/type/energy)
                      │ 4. authorize ──► Authorization Owner (uid 1102)
                      │      │  SO_PEERCRED peer check (facilitator UID, never root)
                      │      │  strict v1 validation (no caller-supplied decision fields)
                      │      │  read-only settlement check (created, no tx hash)
                      │      │  durable gate + full policy (Owner-private DB)
                      │      │  approval record + signed certificate
                      │      ◄── certificate binding the exact transaction
                      │ 5. recover (fresh path only, after
                      │    `authorization_already_recorded`; the resumable
                      │    path below cannot complete this way in real mode)
                      │ 6. signing service (uid 1103): verify certificate against
                      │    the parsed transaction → consume at the Owner
                      │    (signing-service UID only) → sign; then the
                      │    facilitator persists the hash, submits, finalizes
```

Settle order is enforced in `FacilitatorCore.settle()`: validate → claim →
sender verify → wire conversion → authorize (or recover) → signer. Conversion
runs before authorization because the transaction digest and type the
authorization binds exist only after conversion; a conversion failure records
no authorization and never reaches the signer. Any authorization outcome
other than `approved` with a certificate never reaches the signer.

The response and the settlement row do not always agree on terminality, and
the row is the durable truth. On the fresh path the row is `created` with
`tx_hash` NULL, and every final non-approved authorize/recover outcome
first calls `markFailed`, which moves `created` → `rejected` — a terminal state. Only
then is the response chosen: `rejected` and `protocol_error` answer
`authorization_rejected` / `authorization_protocol_error`, while `unknown`
and `owner_unavailable` answer `settlement_pending` with
`extra.nonTerminal: true`. That flag describes the response, not the row:
the row is already terminally `rejected`, it is not reconcilable, and
re-presenting the same payload is refused as terminal (`settle_refused`) —
a new payload is required. Genuinely non-terminal `settlement_pending`
responses exist only after a broadcast may have happened (row
`submitting` / `outcome_unknown` / `observed` / `recovery_unavailable`),
where `markFailed` is a no-op and only verified evidence may terminalize
the row.

### Resumable path (crash recovery)

When `claim()` returns `resumable` — the payment is already in state
`prepared` with a durable transaction hash from a previous, crashed attempt
— `settle()` skips sender verification, still runs wire conversion (so the
exact transaction digest and energy can be recomputed), and recovers the
durable approval instead of authorizing anew. Recovery re-validates the
approval against the full exact-transaction context and re-issues its
certificate only if the approval is still unconsumed and unrevoked.

In real mode this path cannot complete, for two independent reasons:

- On the fresh path the signing service consumes the approval **before**
  signing, and the hash is persisted (`created` → `prepared`) only after
  the sponsor signature returns. A real-mode `prepared` row therefore
  already has a consumed approval, so `recover` reports
  `unknown` / `authorization_consumed` and issues no certificate.
- Even if an approval were somehow still unconsumed (for example a row
  prepared behind a mock signer, which never consumes), `consume` requires
  the settlement row to still be `created` with `tx_hash` NULL. A resumable
  row is `prepared` with a hash, so `consume` is refused with
  `transaction_hash_already_prepared` and the signing service will not sign.

A failed recovery does not leave the row in `prepared`: the facilitator
calls `markFailed` before answering, and `prepared` → `rejected` is a legal
transition (the broadcast claim was never taken, so nothing can be in
flight), so the row becomes terminally `rejected` even when the response is
`settlement_pending` with `extra.nonTerminal: true` (the consumed case). A
revoked approval fails recovery as `rejected` / `authorization_revoked`,
answers `authorization_rejected`, and likewise ends with a terminal
`rejected` row. The broadcast claim (`prepared` → `submitting`) is never
taken on this path, so the facilitator has not broadcast the persisted
hash; settling again requires a new payload, not a retry of this one.

Recovery can still complete a settlement inside one fresh `settle()` call:
when `authorize` answers `authorization_already_recorded` while the row is
still `created` with `tx_hash` NULL, `recover` re-issues the certificate
and the signing service can verify and consume it as usual. That
created-row case is the only recover → consume sequence that works.

## Trust boundary

What the Owner **verifies**:

- from the settlement database, opened read-only: the payment exists, is in
  state `created`, and has `tx_hash` NULL;
- from its own private database: no live (unconsumed) approval already exists
  for the payment — the durable gate, enforced atomically with a partial
  unique index;
- the asserted network, version, asset, sponsor identity, expiry window,
  energy cap, and the exact-transaction fields (`transactionDigest`,
  `transactionType`, `maxFeeMicroCcd`, all mandatory) against its own policy.

On approval the Owner records the full bound context in its private database
and signs a certificate over it (Ed25519, key held only by the Owner UID).
The signing service verifies that certificate against the transaction it
parsed — digest, type, network, sender, sponsor, recipient, amount, energy,
and expiry — and then calls `consume`, where the Owner re-checks every bound
field against its durable record, the expiry against the clock, and the
settlement state still being `created` with `tx_hash` NULL, before marking
the approval consumed exactly once.

What the Owner itself **takes on trust**: it does not parse the transaction,
so it cannot independently check that the asserted sender, recipient, amount,
expiry, and energy match the signed transaction behind `transactionDigest`.
That check happens around it: the facilitator verifies the sender's
signature before authorization and derives the digest, type, and energy from
the converted transaction; the signing service recomputes the digest from
the transaction it signs and refuses any certificate that does not match it.

The separation this buys: a compromised facilitator cannot rewrite Owner
authorization state, read the Owner key, forge a certificate, or consume an
approval (consume is gated to the signing-service UID) — and skipping the
authorize call no longer helps it, because the signing service will not sign
without a verifiable certificate that the Owner then consumes. The sponsor's
exposure remains the fee only (energy × rate), bounded by the Owner's energy
cap, the bound `maxFeeMicroCcd`, and the signing service's own checks.

### Amount binding

`checkAgreement` (facilitator) binds the amount recorded in the authorization
to the signed transaction for transfer-family payloads (`transfer`,
`transferWithMemo`, kind `3`): the signed transfer amount must equal the
accepted amount numerically (BigInt comparison, so leading zeros do not
matter). A mismatch is refused before any claim, authorization, or signer
call. The accepted/requirements values alone are client-supplied and prove
nothing; the signed transaction is the source of truth.

Limit: non-transfer transaction kinds carry no transfer amount, so the
check is skipped for them and the recorded amount is the asserted amount.
The sponsor's fee exposure is unaffected (it depends on energy, not on the
transfer amount).

## The protocol (agenttrust-authz v1)

Unix domain socket, UTF-8 JSONL framing, 64 KiB max message, one JSON object
per line. Five operations: `authorize`, `recover`, `db_identity` (read-only
readiness probe), `consume`, and `revoke`. Peer identity is checked first
with `SO_PEERCRED`: `consume` is accepted only from the signing-service UID,
every other operation only from the facilitator UID, and UID 0 (root) is
always rejected. If no signing-service UID is configured, `consume` is
refused with `protocol_error` / `signing_service_uid_not_configured`.

`authorize` and `recover` carry the payment digest plus the full context.
`transactionDigest`, `transactionType`, and `maxFeeMicroCcd` are mandatory —
a request without them is rejected as `invalid_field`; there is no
context-only authorization.

```json
{
  "protocolVersion": 1,
  "requestId": "uuid (client-generated, 1–128 chars)",
  "operation": "authorize",
  "paymentDigest": "64 lowercase hex chars",
  "context": {
    "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    "version": 1,
    "sender": "<base58check>",
    "sponsor": "<base58check>",
    "recipient": "<base58check>",
    "asset": "CCD",
    "amount": "250000",
    "expiry": 1792000000,
    "energy": "635",
    "transactionDigest": "64 lowercase hex chars",
    "transactionType": "transfer",
    "maxFeeMicroCcd": "10000000"
  }
}
```

An `approved` response carries the `certificate`: the Owner's Ed25519
signature binding the authorization id, payment digest, transaction digest
and type, network, sender, sponsor, recipient, asset, amount, expiry,
energy, energy cap, fee cap, and policy version. An approval whose
certificate cannot be issued is reported as `rejected` /
`certificate_unavailable`, never as a bare approval.

`consume` (signing service only) carries `authorizationId`,
`transactionDigest`, and a `context` echoing the certificate's bound fields
(`paymentDigest`, `network`, `sender`, `sponsor`, `recipient`, `asset`,
`amount`, `expiry`, `energy`, `transactionType`, `maxEnergy`,
`maxFeeMicroCcd`). The echo is never trusted: the Owner re-reads its durable
record by id and requires an exact match before consuming. Outcomes:
`consumed`, `unknown` (`unknown_authorization`), or `rejected` (for example
`authorization_already_consumed`, `authorization_revoked`,
`authorization_expired`, `authorization_mismatch`).

`revoke` (facilitator only) carries only `authorizationId`. It marks an
unconsumed approval unusable and is idempotent for an already-revoked
approval; a consumed approval cannot be revoked. Outcomes: `revoked`,
`unknown` (`unknown_authorization`), or `rejected`
(`authorization_already_consumed`).

The Owner rejects, in order: unauthorized peer (`protocol_error` /
`unauthorized_peer`), malformed/oversized frames, forbidden fields
(`decision`, `approved`, `outcome`, `reason`, `result`, `authorization`,
`certificate` — the caller may never assert a decision or supply its own
certificate), unsupported protocol, unknown operation, invalid fields, then
the policy and durable-gate reasons (`wrong_network`, `wrong_sponsor`,
`sponsor_is_sender`, `sponsor_is_recipient`, `expired`, `expiry_excessive`,
`energy_exceeds_cap`, `unsupported_asset`, `unknown_payment`,
`payment_not_authorizable`, `authorization_already_recorded`, …).

Response outcomes: `approved`, `rejected`, `unknown`, `owner_unavailable`,
`protocol_error`, plus `ok` (`db_identity`), `consumed`, and `revoked`. Each
carries `reason` and `detail` where applicable.

Idempotency (`authorize` only): the Owner stores
`requestId → canonical request + outcome` in its own `idem.db` (WAL,
synchronous FULL); the canonical request includes the exact-transaction
fields. Replaying the same `requestId` with the same canonical request
returns the stored outcome without a second decision — for an approval, the
certificate is re-derived from the durable record, and only while that
approval is still unconsumed, unrevoked, and context-matching, so a replay
can never resurrect a spent approval. Replaying it with a different
canonical request is rejected with `request_id_conflict`.

Recovery: `recover` is read-only — it never creates, modifies, or deletes a
record. It reports `approved` (with the re-issued certificate) only when
exactly one durable approval exists, it is neither consumed nor revoked, and
its full context (network, sender, sponsor, recipient, energy, asset,
amount, expiry, transaction digest, transaction type, fee cap, policy
version) matches the request. A consumed approval reports `unknown` /
`authorization_consumed`; a revoked one `rejected` /
`authorization_revoked`; otherwise `rejected` (a durable rejection exists) or
`unknown` (`no_durable_decision`, `context_mismatch`,
`conflicting_evidence`, `legacy_context_missing` for rows recorded before
full context binding).

`db_identity` is the read-only readiness probe the facilitator uses at
startup and in `/healthz`. It carries no payment digest and no context —
only `protocolVersion`, `requestId`, and `operation` — and creates no state
(no idempotency record, no authorization record). The Owner answers with the
identity of its **Owner-private** database file and its own UID:

```json
{
  "protocolVersion": 1,
  "requestId": "uuid",
  "outcome": "ok",
  "dbPath": "/home/agenttrust-owner/.agenttrust/authz-dir/authz.db",
  "dbDev": 85,
  "dbIno": 1609,
  "ownerUid": 1102
}
```

The facilitator compares that identity with its own settlement database
file. Separation is what passes: a **different** file, in a **different**
directory, with an `ownerUid` distinct from both the facilitator UID and the
signing-service UID. The same file, the same directory, a missing
`ownerUid`, or a matching UID means the deployment is misconfigured and
real-mode startup fails closed with a `ConfigurationError`. An unreachable
Owner does not fail startup — it makes `/healthz` report unhealthy until the
Owner appears.

## Durable state and split storage

The Owner and the facilitator use **separate SQLite database files in
separate directories, owned by separate UIDs**. Pointing both at one file —
or at two files in one directory — is a misconfiguration, and both sides
refuse it (see below).

- The facilitator claims payments into its settlement database (`payments`
  table, state `created`, `tx_hash` NULL). The Owner opens that file
  **read-only** (`AUTHZ_SETTLEMENT_DB_FILE`) to check payment state before
  authorizing or consuming; it holds no write handle to it and never writes
  authorization state there.
- The Owner writes authorization records only to its private database
  (`AUTHZ_DB_FILE`, default `<db-dir>/authz.db`): approvals and rejections
  with their full bound context, authorization id, and consumed/revoked
  markers. Its
  idempotency store (`idem.db`) is a separate file in the same Owner
  directory.
- The durable gate (`authorizeSignEvent`, atomic): the settlement payment
  must exist, be in state `created`, have `tx_hash` NULL, and have no live
  (unconsumed) prior approval. A partial unique index guarantees at most one
  live approval per payment at the storage layer, even under races. A
  consumed approval no longer blocks a fresh authorization; `consume` is the
  single-use gate for signing.
- A settlement database that still holds legacy authorization rows
  (`sign_events` / `sign_attempts`) refuses Owner startup. Running
  `scripts/migrate-owner-authz-db.mts` is necessary but **not sufficient**:
  it copies authorization state into a new Owner-private database and
  deliberately never modifies the settlement file, so the legacy rows are
  still there afterwards and the Owner's startup gate — which refuses while
  either legacy table holds any row — still refuses. No shipped script
  clears the settlement side; without the manual step below this is a
  dead end. The safe sequence is: stop the facilitator and the Owner; take
  an offline backup copy of the settlement file (including any `-wal` /
  `-shm` sidecars, or checkpoint first) and keep it untouched as the
  evidence copy; run the migration into a fresh Owner-private database
  (target directory prepared beforehand, Owner-owned, mode `0700`) and
  confirm its copied row counts; then, in the live settlement file
  only, delete the rows from `sign_events` and `sign_attempts` (the current
  facilitator code neither creates nor reads them) inside one transaction,
  as the facilitator UID that owns the file; verify both tables are empty
  (or absent), the file is still facilitator-owned mode `0644`, and only
  then start the Owner. Never delete the legacy rows before the migration
  copy and the backup both exist, and never edit the backup copy.
- **Separation is enforced, not assumed.** The Owner launcher refuses to
  start when `AUTHZ_DB_FILE` and `AUTHZ_SETTLEMENT_DB_FILE` resolve to the
  same file, when the settlement file lives in the Owner database directory,
  when the Owner database lives outside the Owner directory, or when the
  settlement file is writable by the Owner UID. At startup (and on every
  `/healthz` call) the facilitator probes `db_identity` and refuses a
  reachable Owner whose private database is the facilitator's file, sits in
  the facilitator's directory, or runs as the facilitator's or the
  signing-service's UID. Only file identity is compared and logged (device,
  inode, resolved path, Owner UID) — no payment data ever leaves either
  process for this check.
- **File permissions.** The Owner directory is mode `0700` and must be owned
  by the Owner UID (a pre-existing directory with the wrong owner or mode
  refuses startup; it is never silently repaired). The Owner-private
  database files (`authz.db`, `-wal`, `-shm`) and `idem.db` are tightened to
  `0600` on every open. The settlement file is the mirror image: facilitator
  `FACILITATOR_DB_FILE_MODE=0644` (world-readable, owner-writable) so the
  Owner UID can read it but not write it. Never grant group or world write
  on it — the facilitator config refuses such a mode, and the Owner launcher
  refuses a settlement file writable by its UID. `0660` with a group the
  Owner belongs to trips that guard and does not work.
- The Owner databases run in WAL mode (`journal_mode=WAL`,
  `synchronous=FULL`).

Payment lifecycle as the Owner sees it: settlement `created` → `approved`
(authorization record + certificate in the Owner database; the settlement
row stays `created`) or a non-approved outcome (recorded in the Owner
database where applicable; the facilitator's `markFailed` moves the row
`created` → `rejected`, terminally — including for `unknown` /
`owner_unavailable`, whose `settlement_pending` response does not make the
row non-terminal). An approved approval is `consumed` by the signing
service before signing, or `revoked` while unconsumed. Only after signing
does the facilitator persist the hash (`created` → `prepared`), take the
broadcast claim (`prepared` → `submitting`), and record the broadcast
(`submitting` → `outcome_unknown`, then possibly `observed` or
`recovery_unavailable`).

The only terminal settlement states are `finalized` and `rejected`;
`recovery_unavailable` is non-terminal (reconciliation can be retried
later, but the payment must not be resubmitted). `finalized` is reached
only through verified reconciliation evidence. `rejected` is reached two
ways: pre-broadcast, by `markFailed` from `created` or `prepared` — which
authorization outcomes alone can and do cause, as above — and
post-broadcast, only through verified reconciliation evidence, because
`markFailed` is a no-op once a broadcast may be in flight
(`submitting` / `outcome_unknown` / `observed` / `recovery_unavailable`
with a recorded hash).

## Policy boundary

The owner enforces the full policy (`decideAuthorization`, pure — no I/O —
plus the durable gate):

- network must equal the configured `AUTHZ_NETWORK` value exactly. The
  Owner checks equality only: it does not validate that the configured
  value is Testnet (or any particular network), so a misconfigured
  `AUTHZ_NETWORK` simply changes what requests must assert. The default
  when unset is the Testnet CAIP-2 id, and the facilitator separately
  refuses any non-Testnet `FACILITATOR_NETWORK` — the Testnet-only
  guarantee comes from the facilitator and the deployment, not from the
  Owner;
- version must be 1 (sponsored V1);
- asset must be in the allowed list (`CCD`);
- sender, sponsor, recipient must be valid base58check accounts;
- sponsor must equal the configured sponsor, and must be neither the sender
  nor the recipient (canonical comparison, not string comparison);
- expiry must be in the future and within `maxExpiryOffsetSeconds`;
- energy must be a positive integer (`> 0`; `0` is rejected as
  `energy_negative`) within int64 range and at most `maxEnergy`.

Every limit is mandatory — a missing or non-positive limit fails closed at
owner startup. The owner validates its sponsor address at startup and
refuses to listen when the policy is unusable.

## Configuration

### Owner (`scripts/authz-owner.mts`)

```
npx tsx scripts/authz-owner.mts <db-dir> <socket-path> <facilitator-uid> [signing-service-uid]
```

| Variable | Meaning | Testnet example |
| --- | --- | --- |
| `AUTHZ_SPONSOR_ADDRESS` | sponsor account the Owner authorizes for | `3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK` |
| `AUTHZ_NETWORK` | CAIP-2 network requests must assert; the Owner checks exact equality only and does not itself validate that this is Testnet (default when unset: Testnet) | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (Testnet) |
| `AUTHZ_MAX_ENERGY` | max execution energy (NRG) | `1000` (matches `FACILITATOR_MAX_ENERGY`) |
| `AUTHZ_MAX_EXPIRY_OFFSET_SECONDS` | max expiry offset from now | `600` |
| `AUTHZ_ALLOWED_ASSETS` | comma-separated assets | `CCD` |
| `AUTHZ_POLICY_VERSION` | version recorded in authorization records | `v348` |
| `AUTHZ_DB_FILE` | **Owner-private** authorization database file; absolute path inside `<db-dir>`, never the facilitator's file. Default `<db-dir>/authz.db` | `/home/agenttrust-owner/.agenttrust/authz-dir/authz.db` |
| `AUTHZ_SETTLEMENT_DB_FILE` | **Required.** Absolute path of the facilitator settlement database, opened read-only; must be a different file in a different directory, readable but not writable by the Owner UID | `/home/agenttrust/.agenttrust/facilitator.db` |
| `AUTHZ_AUTHORIZATION_KEY_FILE` | **Required.** PKCS8 PEM file holding the Owner's Ed25519 certificate-signing key, mode `0600`, owned by the Owner UID; unset, unreadable, or wrongly permissioned refuses startup | `/home/agenttrust-owner/.agenttrust/authz-dir/owner-authorization-key.pem` |
| `AUTHZ_SIGNING_SERVICE_UID` | signing-service UID — the only peer allowed to `consume`. The `[signing-service-uid]` argument overrides it; with neither set, `consume` is refused | `1103` |
| `AUTHZ_SEED_FIXTURES` | removed — setting it to **any** value (including `0`) refuses startup. The Owner never writes the settlement database; test harnesses seed that database directly before starting the Owner | unset |
| `AUTHZ_OWNER_LOG` | Owner log path (default `<db-dir>/owner.log`) | `/home/agenttrust-owner/.agenttrust/authz-dir/owner.log` |
| `AUTHZ_OWNER_PEERCRED_BIN` | `SO_PEERCRED` helper path (default `scripts/authz-peercred` under the working directory) | `/opt/agenttrust/scripts/authz-peercred` |
| `CRASH_AT` | `1`..`5` — crash-injection point (verification only) | unset |

Defaults preserve the original protocol-test harness where they exist
(placeholder sponsor, `maxEnergy` 10000, policy version `v348`, database
`<db-dir>/authz.db`), but there is no zero-configuration start:
`AUTHZ_SETTLEMENT_DB_FILE` and `AUTHZ_AUTHORIZATION_KEY_FILE` are required,
and the facilitator-UID argument must differ from the Owner's own UID. The
socket is created mode `0660`; the Owner directory must already be mode
`0700` and owned by the Owner UID (a directory the launcher itself creates
is made `0700`). The Owner refuses a symlink socket path and a non-socket
file at the socket path. An unusable `AUTHZ_MAX_ENERGY` (e.g. `abc`, ``,
`10.5`) refuses to start with a clean exit-3 message instead of an uncaught
error.

### Facilitator (real mode)

Real mode has no zero-configuration start. `loadConfig` and the server
startup together require all of: `FACILITATOR_MODE=real`, a sponsor address
(`FACILITATOR_SPONSOR_ADDRESS`), a durable `FACILITATOR_DB_PATH` (never
`:memory:`), the Owner socket (`FACILITATOR_AUTHZ_SOCKET`), the signing
service socket and UID (`FACILITATOR_SIGNING_SERVICE_SOCKET`,
`FACILITATOR_SIGNING_SERVICE_UID` — the UID is also used to verify the
Owner runs as neither the facilitator nor the signing-service UID),
`FACILITATOR_SENDER_VERIFICATION=sdk` with its node endpoint
(`FACILITATOR_NODE_HOST`, `FACILITATOR_NODE_PORT`), and the settle-token
digest (`FACILITATOR_SETTLE_TOKEN_SHA256`, the 64-hex SHA-256 of the shared
settle token — never the token itself). Any of them missing throws
`ConfigurationError` (or the equivalent startup error for the settle
token), so the facilitator cannot start and cannot silently fall back to
the local client or a pass-through sender verifier. In mock mode the Owner
socket is optional; the local client is only ever reachable in mock/test
mode. The facilitator also refuses any `FACILITATOR_NETWORK` other than
the Testnet CAIP-2 id.

At startup (real mode only, after the core opens the database) the
facilitator probes the Owner (`db_identity`, read-only): a reachable Owner
that is **not separated** — same database file, same directory, or an
`ownerUid` equal to the facilitator or signing-service UID — fails startup
with a `ConfigurationError`; an unreachable Owner does not fail startup but
makes readiness unhealthy. `/healthz` live-probes the Owner on every call
and reports `ownerReachable` (plus `ownerReason` when false); in real mode
it returns 503 with `ok: false` while the Owner is unreachable or not
separated. In mock mode `ownerReachable` is `true` (the in-process local
client is always reachable).

Minimum real-mode environment (every required variable; replace the
digest placeholder with the real digest before use):

```sh
FACILITATOR_MODE=real
FACILITATOR_NETWORK=ccd:4221332d34e1694168c2a0c0b3fd0f27
FACILITATOR_SPONSOR_ADDRESS=3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK
FACILITATOR_DB_PATH=/home/agenttrust/.agenttrust/facilitator.db  # same file AUTHZ_SETTLEMENT_DB_FILE points at
FACILITATOR_DB_FILE_MODE=0644  # Owner UID reads it; never group/world write
FACILITATOR_AUTHZ_SOCKET=/var/lib/agenttrust/sockets/authz.sock
FACILITATOR_SIGNING_SERVICE_SOCKET=/var/lib/agenttrust/sockets/sign.sock
FACILITATOR_SIGNING_SERVICE_UID=1103
FACILITATOR_SENDER_VERIFICATION=sdk
FACILITATOR_NODE_HOST=grpc.testnet.concordium.com
FACILITATOR_NODE_PORT=20000
FACILITATOR_NODE_USE_TLS=1
FACILITATOR_SETTLE_TOKEN_SHA256=<64-hex-sha256-digest-of-the-settle-token>
FACILITATOR_MAX_ENERGY=1000  # default is also 1000; keep aligned with AUTHZ_MAX_ENERGY
```

Optional operational variables are not in the minimum set and default
safely but limit function: `FACILITATOR_EVIDENCE_MODE` defaults to `none`
(reconciliation can then never finalize a payment; `grpc` reuses the node
endpoint above), and reconciliation stays off unless
`FACILITATOR_RECONCILE_ENABLED=1` is set together with
`FACILITATOR_OPERATOR_TOKEN_SHA256`. Host and port default to
`127.0.0.1:8787`.

## UID boundaries

- The Owner verifies every peer with `SO_PEERCRED` (via the
  `scripts/authz-peercred` helper): `consume` peers must equal the configured
  signing-service UID, all other operations must equal the configured
  facilitator UID, and UID 0 (root) is rejected even when it matches.
- The socket is mode `0660`, owned by the Owner user; the Owner directory is
  `0700`, owned by the Owner UID, so the facilitator UID cannot traverse it
  to reach the private database, idempotency store, or key file.
- The Owner, the facilitator, and the signing service MUST run as three
  distinct UIDs. This is enforced on both sides, by default: the Owner
  launcher refuses to start when the facilitator UID equals its own UID or
  the signing-service UID equals the facilitator UID, and the facilitator's
  real-mode startup probe (and `/healthz`) refuses an Owner whose
  `db_identity` reports the facilitator's or the signing-service's UID (or
  no UID at all). A compromised facilitator that shares the Owner's UID
  could read the Owner key and database no matter what the file modes say,
  so same-UID deployment is a startup failure, not a warning. The Testnet
  layout uses facilitator `agenttrust` (uid 1101), Owner
  `agenttrust-owner` (uid 1102), and signing service `agenttrust-signing`
  (uid 1103) — the same numbers the systemd units carry. The only exception
  is the explicit test-harness opt-out `AUTHZ_ALLOW_SAME_UID_HARNESS=1`, for
  suites that deliberately share one UID between the Owner and the
  facilitator; it is never set outside those suites.

## Operations

Start (Owner first, then signing service, then facilitator — the facilitator
probes the signing service and the Owner at startup, and `/healthz` reports
`ownerReachable` live). The Owner runs as its own user, distinct from both
peers named on its command line:

```sh
# as agenttrust-owner (uid 1102); facilitator uid 1101, signing uid 1103
cd /opt/agenttrust
AUTHZ_SPONSOR_ADDRESS=3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK \
AUTHZ_NETWORK=ccd:4221332d34e1694168c2a0c0b3fd0f27 \
AUTHZ_MAX_ENERGY=1000 AUTHZ_MAX_EXPIRY_OFFSET_SECONDS=600 \
AUTHZ_ALLOWED_ASSETS=CCD AUTHZ_POLICY_VERSION=v348 \
AUTHZ_DB_FILE=/home/agenttrust-owner/.agenttrust/authz-dir/authz.db \
AUTHZ_SETTLEMENT_DB_FILE=/home/agenttrust/.agenttrust/facilitator.db \
AUTHZ_AUTHORIZATION_KEY_FILE=/home/agenttrust-owner/.agenttrust/authz-dir/owner-authorization-key.pem \
AUTHZ_OWNER_LOG=/home/agenttrust-owner/.agenttrust/authz-dir/owner.log \
npx tsx scripts/authz-owner.mts /home/agenttrust-owner/.agenttrust/authz-dir \
  /var/lib/agenttrust/sockets/authz.sock 1101 1103
```

`AUTHZ_SEED_FIXTURES` must not be set at all — any value refuses startup.
The settlement file named by `AUTHZ_SETTLEMENT_DB_FILE` must already exist,
be readable by uid 1102, and not be writable by it (facilitator-owned,
mode `0644`); the key file must be mode `0600` and owned by uid 1102.

Stop: SIGTERM (the Owner closes the server and both databases, then exits
0). SIGKILL leaves a stale socket file; the next start removes it (it
refuses only a symlink or a non-socket file at that path).

Restart: state is durable — the Owner-private authorization records and
`idem.db` survive. After an Owner crash between the authorization commit
and the idempotency record, a re-authorize returns
`authorization_already_recorded` and `recover` with the matching
exact-transaction context proves the approval and re-issues its
certificate, as long as the approval is still unconsumed and unrevoked.
That proves the approval at the protocol level; it does not by itself make
the payment settleable again. If the facilitator already handled the
crash as `owner_unavailable`, its row is terminally `rejected` (see
above); if the facilitator died before handling it, the row is `created`
with the attempt already recorded and a retry is refused
as in progress (`settle_in_progress`).
The recover → sign sequence completes only inside a single fresh
`settle()` call whose row is still `created` with `tx_hash` NULL (see
[Resumable path](#resumable-path-crash-recovery)).

Failure modes (all fail closed, none settle):

- Owner dead / socket missing → client resolves `owner_unavailable`; the
  facilitator never calls the signer and returns `settlement_pending` with
  `extra.nonTerminal: true`, but the settlement row has already been moved
  to terminal `rejected` by `markFailed` — the same payload cannot be
  retried or reconciled, a new payload is required; `/healthz` reports
  `ownerReachable: false` (503);
- Owner not separated (same database file or directory as the facilitator,
  or running as the facilitator/signing-service UID) → the Owner launcher
  refuses the same-file/same-directory configuration at startup, and a
  reachable but unseparated Owner fails facilitator real-mode startup
  (`ConfigurationError: authorization owner database not separated: …`); the
  reason is also visible in `/healthz` while it persists;
- unauthorized peer → `protocol_error` / `unauthorized_peer`;
- malformed frame or caller-supplied decision/certificate field →
  `protocol_error` / `rejected` with a specific reason;
- duplicate live approval → `authorization_already_recorded`, at most one
  live (unconsumed) approval recorded per payment at a time;
- consumed or revoked approval presented again → `recover` refuses it
  (`authorization_consumed` / `authorization_revoked`), no certificate is
  issued, and a resumable (`prepared`) row is moved to terminal `rejected`
  by the failed recovery — it does not stay `prepared`.

## Verification

`scripts/verify-authz-owner.mts` is a self-contained harness, not a probe
of a deployed Owner: it creates temporary split Owner/settlement
databases, generates an ephemeral Owner key, seeds dummy payment digests,
and spawns its own Owner processes with the real sponsor address and
Testnet network (energy cap 1000, lowered to 500 for one core-level
check). Core-level checks use a recording mock signer whose submit path
refuses to broadcast.

Prerequisites, all enforced or assumed by the harness: run from the repo
root (the Owner script and the default `scripts/authz-peercred` helper are
resolved from the working directory, so the compiled helper must exist
there or `AUTHZ_OWNER_PEERCRED_BIN` must point at it); run as uid **1001**
exactly — any other uid exits immediately with code 2; and set
`AUTHZ_ALLOW_SAME_UID_HARNESS=1` in the environment, because the harness
spawns the Owner as the same uid 1001 it names as the facilitator UID and
the Owner otherwise refuses same-UID startup. That opt-out is test-only
and must never be set for a deployed Owner. The harness itself presents
the settlement file read-only at each Owner startup and restores it
afterwards, which is what lets a same-UID Owner pass the
settlement-not-writable check.

Its 38 checks assert exactly this, and nothing beyond it:

- direct client: valid → approved; wrong sponsor / expired / energy over
  cap / wrong network / unsupported asset → rejected with the specific
  reason (`wrong_sponsor`, `expired`, `energy_exceeds_cap`,
  `wrong_network`, `unsupported_asset`);
- duplicate authorize (new `requestId`) →
  `authorization_already_recorded`, exactly one approval recorded;
- a raw authorize with an explicit `requestId` → approved, exactly one
  approval recorded, and the same `requestId` with different canonical
  content → `request_id_conflict`. (No second call with the same
  `requestId` and the same canonical content is made, so stored-outcome
  replay is not actually exercised here);
- recover with matching context → approved; mismatched context →
  `unknown` / `context_mismatch`;
- owner dead → `owner_unavailable`; after restart a new payment is still
  authorizable and the earlier approval is still recorded;
- crash after commit (`CRASH_AT=3`) surfaces as `owner_unavailable` (no
  false approval); after restart, re-authorize reports
  `authorization_already_recorded` and recover proves the approval;
- missing socket → `owner_unavailable`;
- core level: owner rejection (cap 500 below the recomputed energy) →
  `authorization_rejected`, signer never called; owner approval → signer
  called exactly once, outcome `settlement_pending` (mock submitter
  refuses to broadcast), a 64-hex transaction hash in the response; owner
  dead at settle time → `settlement_pending` with
  `authorizationOutcome: owner_unavailable`, signer never called;
- amount mismatch → `requirements_mismatch`, signer never called;
- `db_identity` reports the Owner-private database file (device + inode
  match that file and do not match the settlement file), and a second
  Owner on a different database reports a different identity;
- eight concurrent duplicate `requestId`s all resolve with exactly one
  approval, and the Owner still answers afterwards (an unseeded payment
  gets `rejected` / `unknown_payment`);
- a fresh Owner on a fresh Owner-private database authorizes a digest
  seeded only in the settlement database (settlement state is read, never
  written, by the Owner);
- `AUTHZ_SEED_FIXTURES=1` refuses Owner startup (only the value `1` is
  exercised here);
- the Owner-private and settlement database files are both mode `0600`
  at the end of the run.

Not covered by this harness: unauthorized-peer rejection (including a
root client), `consume` and `revoke`, separation startup failures (Owner
on the facilitator's file or in its directory, same-UID deployment
without the harness opt-out), and the resumable path. Those behaviours
are enforced in code and covered, where covered, by the regression tests
below — do not cite this harness as evidence for them.

No real transaction is signed or submitted by any of these checks.

Regression tests in the suite: `test/amount-binding.test.mts` (core level),
`test/authz-owner-config.test.mts` (spawns the real owner, no IPC),
`test/facilitator-sponsor-signer-wiring.test.mts` (startup separation check,
`/healthz` owner reachability, close-without-response, file modes — stub
owner, no privileges), `test/narrow-sponsor-auth.test.mts` (energy 0
rejected).

## Known limits

- A `prepared` (resumable) payment cannot be settled to completion in real
  mode: its approval is already consumed, and `consume` in any case
  requires a `created` row with `tx_hash` NULL. Attempting it terminalizes
  the row to `rejected`; a new payload is required. See
  [Resumable path](#resumable-path-crash-recovery).
- The Owner does not parse the transaction, so it cannot itself verify the
  facilitator's asserted context against the signed transaction behind
  `transactionDigest`; the certificate binding plus the signing service's
  recomputation and `consume` carry that check. See
  [Trust boundary](#trust-boundary).
- Amount binding covers transfer-family payloads only. A non-transfer
  payment records the asserted amount.
- Concurrent duplicate `requestId`s: conflict detection is best-effort
  under true concurrency (both calls can miss the idempotency read). The
  durable gate — not the idempotency store — is what prevents a second
  approval, and a duplicate insert is dropped instead of crashing the
  owner.
- Split storage is mandatory: `AUTHZ_DB_FILE` must be the Owner-private
  file inside the Owner directory and `AUTHZ_SETTLEMENT_DB_FILE` the
  facilitator's file in a different directory. The same file or directory
  refuses Owner startup and fails the facilitator's separation probe before
  any settlement.
- `LocalAuthorizationClient` still exists for mock/test flows. It is
  unreachable in real mode (config-enforced); do not re-enable a fallback
  without a separate review.
