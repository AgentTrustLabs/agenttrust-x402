# AgentTrust x402 — Staging Deployment Preparation

> **PREPARED ONLY — NOT DEPLOYED.**
> This document prepares a staging deployment. **Nothing in it has been deployed, restarted, or changed on staging or production.** No commit, push, merge, PR, deploy, restart, broadcast, funding, or transaction has been performed. Staging (PID 3469899) and production are untouched.

| Field | Value |
|---|---|
| Date prepared | 23 Nov 2026 ~10:0x WIB |
| Repo | `~/workspace/agenttrust-sol-v3-impl` |
| Branch | `fix/payment-dashboard-atomic-snapshot` |
| Baseline HEAD | `b2073cf` (all changes uncommitted) |
| Scope | Concordium Testnet only, token CIS-8004 **1004** (never changed) |
| Staging host | VPS `168.110.220.227`, dir `/home/ubuntu/agenttrust-e2e-staging/` |
| Staging server (current) | PID **3469899**, user `ubuntu`, `127.0.0.1:4518`, cwd `/home/ubuntu/agenttrust-e2e-staging`, launched as `node node_modules/tsx/dist/cli.mjs scripts/pairing-server.mts` |
| Staging state | `state/e2e.sqlite` (user_version 2) + `state/wallets.db`, both WAL mode, owned `ubuntu:ubuntu` |
| Production (never touch) | `/home/ubuntu/agenttrust-gateway`, `/home/ubuntu/pr-live-payment-listing`, `/opt/agenttrust` |

## 0. What staging runs today vs what this deployment would add

Staging currently runs code from **22 Nov 20:58** (atomic session replacement) + **23 Nov 01:03** (listener lifecycle, frontend-only). SHA-256 comparison local vs staging (23 Nov ~10:00 WIB, read-only) proves it:

| File | Local | Staging | Verdict |
|---|---|---|---|
| `src/pairing/sessions.ts` | `f66c46c5…` | `f66c46c5…` | identical — already deployed |
| `src/pairing/sessionsSqlite.ts` | `cac22553…` | `cac22553…` | identical — already deployed |
| `src/pairing/server.ts` | `7e587bda…` | `189b51ac…` | **DIFFERS — must deploy** (staging has atomic-replacement version only; local adds signing-service wiring + A2A mount + closure-sprint changes) |
| `web/wallet-connect.mjs` | `96ab06e7…` | `96ab06e7…` | identical — already deployed |
| `web/dist/wallet-connect.mjs` | `96ab06e7…` | `96ab06e7…` | identical — already deployed |
| `test/session-lifecycle.test.mts` | `97851813…` | `97851813…` | identical (test-only, not deployed) |
| `test/connect-wallet-pairing.test.mts` | `cfbec7a2…` | `cfbec7a2…` | identical (test-only, not deployed) |
| `test/wallet-connect.test.mts` | `8ada2420…` | `edda6864…` | differs, but **test-only — do not deploy** |

Consequences:

- **The signing service does not exist on staging yet.** No `agent-signing.sock` in `state/`, no `state/agent-keys/` directory. The current staging launcher predates `ensureAgentSigningService`. This deployment introduces the signing service to staging for the first time.
- **The A2A tasks mount does not exist on staging yet.** `GET /api/a2a/tasks` is not served by PID 3469899.
- **The staging facilitator does not exist.** `services/facilitator/` on staging has `package.json` + `src/` but **no `dist/`** (never built there) and no facilitator process runs from the staging directory.
- **Port 8787 on staging is the PRODUCTION facilitator.** `ss` shows `127.0.0.1:8787` owned by user `agenttrust` (uid 994), PID 1425848, `node /opt/agenttrust/node_modules/.bin/tsx services/facilitator/src/server.ts`, up 2+ days. The staging pairing server currently sets **no** `AGENTTRUST_FACILITATOR_URL`, so it defaults to `http://127.0.0.1:8787` — i.e. it would probe/pay through the **production** facilitator. **This deployment MUST set `AGENTTRUST_FACILITATOR_URL` to a dedicated staging facilitator on a different port (suggested `8788`) and must never rely on the default.** See §2 and §6.

---

## 1. File manifest

Worktree state at preparation time: **29 modified tracked files + 50 untracked files = 79 changed/new files** (`git status --short`, `git diff --stat`: 4314 insertions, 931 deletions across the 29 tracked files).

### 1.1 Runtime source — MUST DEPLOY (37 files + 1 build tool)

**Modified tracked (17):**

| File | Sprint | What it carries |
|---|---|---|
| `scripts/pairing-server.mts` | Closure + A2A completion | Signing-service wiring (`ensureAgentSigningService`, `AGENT_SIGNING_SECRET` fail-closed) + A2A task-store wiring on the same state DB |
| `src/pairing/server.ts` | Closure + A2A completion | A2A tasks mount (`GET /api/a2a/tasks[/:id]`, 503 when dep absent), readiness UI wiring, session routes |
| `src/pairing/agenticWallet.ts` | Demo + Closure | Dedicated wallet manager, `signDigest` via signing-service client, readiness |
| `src/pairing/pairing.ts` | Demo + Closure | Pairing flow, durable SQLite backend |
| `src/pairing/permissions.ts` | Demo + Closure | Permission manager, policy/spending limits |
| `src/pairing/walletConnector.ts` | Demo | Wallet connect module |
| `src/pairing/walletPaymentPipeline.ts` | Demo + Closure | Payment executor, readiness gate (`wallet_not_payment_ready`) |
| `src/pairing/walletSigner.ts` | Demo + Closure | `FileWalletKeyStore`, `agentKeyStoreDir` (0o700/0o600) |
| `src/pairing/walletStore.ts` | Demo + Closure | Wallet metadata store + additive recovery-credential migration (§4) |
| `src/pairing/walletX402Client.ts` | Demo + Closure | x402 client, provider payment executor |
| `src/payments/x402.ts` | Demo + Closure | Payment requirements, preflight |
| `src/payments/x402Sdk.ts` | Demo + Closure | `createHttpFacilitator` |
| `src/x402/provider.ts` | Demo + Closure | x402 provider, chain verification gate |
| `src/x402/resourceServer.ts` | Demo + Closure | Protected resource server |
| `services/facilitator/src/core.ts` | Demo (attribution) | Facilitator core, attribution `agent_id`/`wallet_id` |
| `services/facilitator/src/repository.ts` | Demo (attribution) | Settlement store + attribution migration (§4) |
| `services/facilitator/src/server.ts` | Demo (attribution) | Facilitator HTTP server, `/healthz`, `/supported`, `/verify`, `/settle`, `/reconcile` |

**New untracked (18):**

| File | Sprint | What it carries |
|---|---|---|
| `scripts/agent-signing-service.mts` | Closure | Signing-service child CLI (`<socket> <network> <allowed-uid> <key-root>`, `AGENT_SIGNING_SECRET` from env, socket chmod 0o660) |
| `scripts/a2a-server.mts` | Closure | Standalone A2A server launcher (port 4020 default, loopback-only) — needed only if the standalone A2A server is also wanted on staging; the pairing-server mount does not need it |
| `src/a2a/agentCard.ts` | Closure | Agent Card (no top-level `url`, a2a-x402 extension `required: true`) |
| `src/a2a/client.ts` | Closure | A2A client (`fetchAgentCard`, `sendTaskWithPayment`) |
| `src/a2a/discovery.ts` | Closure | `discoverAgent` (verified only when card validates AND wallet record exists) |
| `src/a2a/payment.ts` | Closure | Paid-skill payment, `a2aPaymentDigest` (byte-identical to facilitator's) |
| `src/a2a/server.ts` | Closure + A2A completion | A2A server, `createA2ATasksHandler`, ListTasks `UNRECOGNIZED` fix |
| `src/a2a/skills.ts` | Closure | `echo` (free) + `reverse_text` (paid, 1 µCCD) |
| `src/a2a/taskStore.ts` | Closure + A2A completion | Durable SQLite task store (WAL, `busy_timeout = 5000`) |
| `src/a2a/types.ts` | Closure | A2A v1.0 types |
| `src/a2a/x402Extension.ts` | Closure | a2a-x402 extension definition |
| `src/pairing/agentCredentialDeployment.ts` | Demo | Credential deployment builders (step 1 + step 2) |
| `src/pairing/agentSigningService.ts` | Closure | Signing-service protocol, `ensureAgentSigningService` (spawn/probe/reuse/stop) |
| `src/pairing/pairingSqlite.ts` | T2 | SQLite pairing backend |
| `src/pairing/permissionsSqlite.ts` | T2 | SQLite permission backend |
| `src/pairing/persistentState.ts` | T2 | State DB schema v1+v2, versioned migration (§4) |
| `src/pairing/persistentStores.ts` | T2 | `createPersistentStores` (shared-file stores, fail-closed) |
| `src/x402/agentSenderSigning.ts` | Demo | V1 sponsored-tx builder, agent payment factory, gRPC nonce provider |

**Web source (2):**

| File | Sprint | Note |
|---|---|---|
| `web/prototype-v5-6.html` | Closure (readiness UI) | Readiness badge, pay pre-check; rebuilt into `web/dist/index.html` by `web/build.mjs` |
| `web/concordiumHelpers.min.js` | Demo | Vendored official helper 3.3.0; copied verbatim by `web/build.mjs` |

**Build tool (1):** `web/build.mjs` (modified) — deploys as a tool; run it on staging to rebuild `web/dist/`. It is plain `node`, no npm.

**Operator tooling (1, copy only, never auto-run):** `scripts/deploy-agent-credential.mts` (Demo) — the credential deployment CLI. Copy it so the operator can run it later with `--broadcast` under a separate approval. It must never be executed as part of this deployment.

**Docs (1, optional copy):** `docs/demo-agent-wallet-e2e.md` (Demo) — reference doc, not runtime. Copy is harmless; not required for the server to run.

### 1.2 Test-only — DO NOT DEPLOY (33 files)

All `test/*.test.mts` (8 modified tracked + 23 new untracked) plus `test/ui-header-probe.py` and `test/ui-hidden-probe.py` (new). New test files include the A2A suites (`a2a-protocol`, `a2a-task-store`, `a2a-server-client`, `a2a-tasks-mount`, `a2a-cross-process`, `a2a-sdk-compat`), the signing suites (`agent-signing-service`, `agent-signing-service-ipc`, `agent-signing-service-wiring`), and the wallet/payment/persistence suites. They run only in this sandbox/CI against temp DBs. Copying them to staging is harmless but pointless; they must never be executed against the staging DB.

### 1.3 Test driver — DO NOT DEPLOY as runtime (1 file)

`scripts/a2a-e2e-driver.mts` (A2A completion) — the cross-process E2E driver (Agent A). Test-only; it speaks to a facilitator **test double** and must never run against staging.

### 1.4 Build artifacts — REBUILD ON STAGING, DO NOT COPY (2 trees)

| Tree | Why not copied | Rebuild command (on staging, as `ubuntu`) |
|---|---|---|
| `web/dist/` (4 files: `index.html`, `three.module.js`, `wallet-connect.mjs`, `concordiumHelpers.min.js`) | Gitignored (`dist/` in `.gitignore`); generated from `web/prototype-v5-6.html` + vendored files | `node web/build.mjs` — verified locally this task: exit 0, 4 files built |
| `services/facilitator/dist/` (`server.js` + modules) | Gitignored; generated from `services/facilitator/src/` | `cd services/facilitator && npm run build` — verified locally this task: exit 0, `dist/server.js` 35,492 B. **Safe: that package.json has NO postinstall** (verified by reading it). This is the ONLY `npm` command allowed, and only inside `services/facilitator/` |

### 1.5 Pre-existing diff — DO NOT DEPLOY BLINDLY (2 files)

`package.json` / `package-lock.json` show as modified, but the diff predates these sprints (it adds `@concordium/browser-wallet-api-helpers ^3.3.0`). **Never run `npm install` in the repo** — the repo `postinstall` (`npm run build:peercred` → `sh scripts/build-peercred.sh`) compiles and installs the native `scripts/authz-peercred` binary on any install. Staging already has `node_modules/` (from the 22 Nov tarball) and its own `scripts/authz-peercred` (70,720 B, built 22 Nov 11:53); `authz-peercred.c` is unchanged in this change set, so no rebuild is needed. Deploy source files only; do not touch `node_modules/` or `package*.json` on staging.

### 1.6 Already deployed, unchanged — SKIP (5 files)

SHA-256 verified identical local vs staging (§0): `src/pairing/sessions.ts`, `src/pairing/sessionsSqlite.ts`, `web/wallet-connect.mjs`, `test/session-lifecycle.test.mts`, `test/connect-wallet-pairing.test.mts`. Copying them again is harmless but unnecessary.

### 1.7 Manifest totals

- Files to copy to staging: **38 runtime/build-tool files** (§1.1: 17 modified + 18 new + 2 web + 1 build tool) + optionally 1 operator tool + 1 doc = **40 files max**.
- Files to rebuild on staging: 2 trees (`web/dist/`, `services/facilitator/dist/`).
- Files to skip: 5 already-deployed-identical + 33 test-only + 1 test driver + 2 pre-existing `package*.json` (do not touch).
- Nothing in this change set bumps a schema version or renames a table (see §4), so the deploy is source-only plus additive, idempotent migrations that run at startup.

---

## 2. Environment variables

### 2.1 Pairing server launcher (`scripts/pairing-server.mts` header — source of truth)

| Variable | Default | Required? | Notes |
|---|---|---|---|
| `AGENT_SIGNING_SECRET` | — (none) | **REQUIRED — operator supplies** | 64+ hex chars. Shared HMAC secret for sign authorizations. Server refuses to start without it; signing-service child refuses to start without it. Never log, commit, or paste it. Supply via env at launch time only. **Staging currently has NO such variable set (verified: not in PID 3469899's environment).** |
| `AGENTTRUST_PAIRING_HOST` | `127.0.0.1` | No | Never expose publicly. Loopback-only. |
| `AGENTTRUST_PAIRING_PORT` | `4518` | No | Staging currently sets `4518`. |
| `AGENTTRUST_PAIRING_NETWORK` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (Testnet CAIP-2) | No | Testnet only. |
| `AGENTTRUST_PAIRING_AGENT_ID` | `1004` | No | CIS-8004 token 1004. |
| `AGENTTRUST_STATE_DB` | `<repo>/pairing-permissions.db` | No (set on staging) | Staging currently sets `/home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite`. |
| `AGENTTRUST_WALLET_DB` | `<repo>/wallets.db` | No (set on staging) | Staging currently sets `/home/ubuntu/agenttrust-e2e-staging/state/wallets.db`. |
| `AGENTTRUST_SESSION_TTL` | `3600` (seconds; integer 60..604800) | No | Staging currently sets `3600`. Invalid value fails startup. |
| `AGENTTRUST_FACILITATOR_URL` | `http://127.0.0.1:8787` | **MUST SET on staging** | Default points at the **production** facilitator (§0). Set to the staging facilitator URL (suggested `http://127.0.0.1:8788`). Server starts without a reachable facilitator but payments fail closed; the startup probe logs reachability. |
| `AGENTTRUST_SIGNING_SOCKET` | `<stateDir>/agent-signing.sock` | No | Staging default would be `/home/ubuntu/agenttrust-e2e-staging/state/agent-signing.sock`. An already-listening service answering the probe is reused instead of spawning a second one. |
| `AGENTTRUST_SIGNING_ALLOWED_UID` | `process.getuid()` | No | Must be a positive integer; uid 0 is refused by design — the server must run non-root. On staging this resolves to `ubuntu`'s uid (1000). |
| `AGENTTRUST_NODE_HOST` | `grpc.testnet.concordium.com` | No | Read-only Testnet node. |
| `AGENTTRUST_NODE_PORT` | `20000` | No | |
| `AGENTTRUST_REGISTRY_URL` | `https://agent-registry-mcp.concordium.com/mcp` | No | Agent Registry MCP (read-only `agent_of`). |
| `AGENTTRUST_X402_PAY_TO` | — (REQUIRED, no default) | Provider payTo for the built-in x402 requirement: verified payment-routing wallet `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d` (never owner `3dX7…` / sponsor `3xRV…`). |
| `AGENTTRUST_X402_AMOUNT` | `500` (microCCD) | No | Built-in requirement amount (not the A2A skill price; `reverse_text` is 1 µCCD). |
| `AGENTTRUST_X402_RESOURCE` | `https://example.com/protected` | No | Built-in requirement resource URL. |
| `AGENTTRUST_X402_MOCK_CHAIN` | unset | **NEVER on staging** | `=1` requires `AGENTTRUST_X402_ALLOW_MOCK=1`, loopback host, and `NODE_ENV != production`. The mock verifier only ever answers `{status:'unavailable'}` — it can never fake a payment. Do not set it. |
| `AGENTTRUST_X402_ALLOW_MOCK` | unset | **NEVER on staging** | Test-only gate for the mock chain verifier. Do not set it. |

### 2.2 Facilitator, real mode (`services/facilitator/src/config.ts` — `loadConfig`, fail-closed)

`FACILITATOR_MODE` must be explicit (`mock` or `real`); there is no implicit `real`. Mainnet is refused outright.

| Variable | Default | Required in real mode? | Notes |
|---|---|---|---|
| `FACILITATOR_MODE` | — (none, must be explicit) | **REQUIRED** | `real` for Testnet settlement. `mock` never signs and must bind loopback. |
| `FACILITATOR_HOST` | `127.0.0.1` | No | |
| `FACILITATOR_PORT` | `8787` | **MUST OVERRIDE on staging** | `8787` is taken by the production facilitator (§0). Suggested staging port: `8788`. |
| `FACILITATOR_NETWORK` | `ccd:4221332d…` (Testnet) | No | Mainnet refused. |
| `FACILITATOR_SPONSOR_ADDRESS` | — (none) | **REQUIRED in real mode** | Sponsor account paying tx fees. Validated as Concordium base58check. Must not be set in mock mode. |
| `FACILITATOR_SPONSOR_WALLET_FILE` | — (none) | No (path only) | Absolute path to the sponsor wallet export; the facilitator never reads its contents. Validated: absolute, no traversal, file must exist and be readable. |
| `FACILITATOR_DB_PATH` | `:memory:` | **REQUIRED in real mode (durable path)** | Real mode refuses `:memory:`. Suggested: `/home/ubuntu/agenttrust-e2e-staging/state/facilitator.sqlite`. |
| `FACILITATOR_DB_FILE_MODE` | `0600` | No | Octal like `0644`; must never grant group/world write (the Owner launcher refuses a settlement file writable by its UID). |
| `FACILITATOR_AUTHZ_SOCKET` | — (none) | **REQUIRED in real mode** | Absolute Unix socket path to the Authorization Owner. Without it the core would fall back to the local mock-only client, which must never authorize a real settlement. **No staging Owner exists yet — see §6 / operator approvals.** |
| `FACILITATOR_SIGNING_SERVICE_SOCKET` | — (none) | **REQUIRED in real mode** | Absolute path to the dedicated sponsor signing service socket. Must be absent in mock mode. |
| `FACILITATOR_SIGNING_SERVICE_UID` | — (none) | **REQUIRED in real mode** | Integer 1..65533; 0 refused. The sponsor signing service's UID for SO_PEERCRED. |
| `FACILITATOR_SENDER_VERIFICATION` | `passthrough` (mock default) | **REQUIRED `=sdk` in real mode** | `sdk` requires `FACILITATOR_NODE_HOST` + `FACILITATOR_NODE_PORT`. `passthrough` is an init error in real mode. |
| `FACILITATOR_NODE_HOST` / `FACILITATOR_NODE_PORT` | — (none) | **REQUIRED when evidence mode is `grpc` or sender verification is `sdk`** | Read-only Testnet node endpoint. |
| `FACILITATOR_NODE_USE_TLS` | `0` | No | `=1` enables TLS to the node. |
| `FACILITATOR_EVIDENCE_MODE` | `none` | No | `none` (default, reconciliation can never finalize), `fixture` (tests only), `grpc` (real read-only node query; requires node host/port). |
| `FACILITATOR_PENDING_TTL_MS` | `120000` | No | How long a submitted tx may stay `pending`. |
| `FACILITATOR_REPLAY_TTL_MS` | `600000` | No | Idle TTL for replay entries. |
| `FACILITATOR_RECONCILE_ENABLED` | `0` | No | `=1` exposes `/reconcile` and requires `FACILITATOR_OPERATOR_TOKEN_SHA256`. |
| `FACILITATOR_OPERATOR_TOKEN_SHA256` | — (none) | Required iff reconcile enabled | 64-hex SHA-256 digest of the operator token — never the token itself. |
| `FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT` | — (none) | No | Optional absolute expiry, epoch ms. |
| `FACILITATOR_MAX_FEE_MICROCCD` | `10000000` (10 CCD) | No | Per-settlement sponsor fee cap (estimate-based, not a guaranteed max — see `config.ts`). |
| `FACILITATOR_MAX_ENERGY` | `1000` NRG | No | Per-settlement energy cap (measured sponsored simple transfer: 603 NRG). |
| `FACILITATOR_BUSY_TIMEOUT_MS` | `5000` | No | SQLite writer busy timeout. |
| `FACILITATOR_SIGNING_TIMEOUT_MS` | `10000` | No | Per-request signing IPC timeout. |
| `FACILITATOR_SENDER_VERIFY_TIMEOUT_MS` | `10000` | No | Per-request account-info lookup timeout. |
| `FACILITATOR_RECOVER_ON_STARTUP` | `0` | No | `=1` runs `recoverPending()` once at startup (real mode only). |
| `FACILITATOR_STARTUP_RECOVERY_TIMEOUT_MS` | `30000` | No | Bounded timeout for the startup recovery pass. |
| `FACILITATOR_PROCESS_LABEL` / `FACILITATOR_SUBMIT_LEDGER` | — (none) | No | Optional ledger path/label for instrumented submission counting (tests). |
| `FACILITATOR_MOCK_SPONSOR_ADDRESS` | — (none) | **NEVER in real mode** | Mock-mode only. Real mode rejects it. |
| `FACILITATOR_BEHAVIOUR` / `FACILITATOR_DIE_AT` | — (none) | **NEVER on staging** | Test-only knobs (mock submission behaviour, crash injection). |

### 2.3 What the operator must supply (nothing else can be defaulted)

1. `AGENT_SIGNING_SECRET` (64+ hex) — via env at pairing-server launch, never in chat/repo/log. The same value must be in the signing-service child's environment (the launcher passes it through when spawning; a separately-started service needs it too).
2. Staging facilitator decision: port (`8788` suggested), mode (`real` vs `mock`), sponsor address, sponsor wallet export path, durable DB path, Owner socket, sponsor signing-service socket + UID, node host/port for `sdk` verification + `grpc` evidence. **Real mode cannot start without all of these; mock mode cannot settle.** See §6.
3. `AGENTTRUST_FACILITATOR_URL=http://127.0.0.1:8788` (or the chosen staging port) for the pairing server.

### 2.4 Current staging environment (verified read-only, names only)

PID 3469899's environment contains exactly these AgentTrust variables: `AGENTTRUST_PAIRING_PORT`, `AGENTTRUST_SESSION_TTL`, `AGENTTRUST_STATE_DB`, `AGENTTRUST_WALLET_DB`. It contains **no** `AGENT_SIGNING_SECRET` and **no** `AGENTTRUST_FACILITATOR_URL`. Any redeploy must set the missing ones explicitly — do not assume the shell that launched PID 3469899 will still have them.

---

## 3. Startup / shutdown order

### 3.1 Pairing server (`scripts/pairing-server.mts` `main()`, in code order)

1. **State stores first** — `createPersistentStores()` opens/migrates the state DB (§4). Throws → startup aborts, exit 1, no in-memory fallback. This happens before any network call.
2. **A2A task store** — `new A2ATaskStore({ path: stateDbPath })` on the **same** state DB file (third connection to the file; WAL + `busy_timeout = 5000`). Read-only from this process: the pairing server never creates or settles tasks.
3. **Signing service** — `ensureAgentSigningService()`: validates `AGENT_SIGNING_SECRET` (64+ hex, required, never logged), refuses uid 0, probes the socket; if a service is already listening and answers the probe it is **reused**, otherwise it **spawns** `scripts/agent-signing-service.mts` as a child (same uid, same env secret). Failure here aborts startup **before** the HTTP server listens. Log line: `signing-service: spawned|reusing running service at <socket>`.
4. **Wallet store + manager** — `WalletStore` (migrates `wallets.db`, §4) + `AgenticWalletManager` with `keyStore: signing.client`. **The pairing-server process never holds agent private keys.**
5. **Facilitator probe** — `facilitator.getSupported()` (`GET /supported`). Reachable → log `facilitator: reachable at <url> (<n> kind(s))`. Unreachable → **warn only, server still starts**; payments fail closed at the facilitator call until it is up.
6. **Agent payment factory** — `createAgentPaymentPayloadFactory` with the gRPC nonce provider (Testnet node). No payload is built at startup.
7. **Chain verifier** — `ConcordiumChainVerifier.verifyNode()` (unless mock chain, which is forbidden on staging). **Node must be reachable or startup fails.**
8. **x402 provider/client** — built from the facilitator + chain verifier; no payment is attempted at startup.
9. **`accountProvider.verifyNode()`** — second node liveness check (gRPC account-info provider).
10. **Registry + identity verifier** — `AgentRegistryMcp` client (read-only `agent_of`).
11. **HTTP handler + listen** — `createPairingHandler(...)` with `a2aTasks: a2aTaskStore`, then `server.listen(4518, 127.0.0.1)`. Log lines: `AgentTrust pairing server on http://127.0.0.1:4518`, `network=… default agent=1004`, `state db=…`, `session ttl=…s`, `node=… registry=…`.

**Dependency summary:** state DB → signing service → (facilitator reachable, warn-only) → Testnet node (hard requirement) → HTTP listen. The facilitator is NOT a startup dependency (payments fail closed without it), but it MUST be reachable before any payment can settle. The signing service IS a startup dependency (no fallback key store anywhere).

### 3.2 Facilitator (`services/facilitator/src/server.ts`, real mode)

1. `loadConfig(process.env)` — fail-closed validation (§2.2); any missing real-mode requirement is an init error.
2. Startup probes: Authorization Owner socket (reachability + DB separation) and sponsor signing-service socket; Testnet node identity verification.
3. Optional `recoverPending()` when `FACILITATOR_RECOVER_ON_STARTUP=1` (bounded by `FACILITATOR_STARTUP_RECOVERY_TIMEOUT_MS`).
4. Listen on `FACILITATOR_HOST:FACILITATOR_PORT`. Log: `facilitator listening on <url> (mode=real)`.
5. `/healthz` in real mode re-probes Owner reachability + DB separation on every call: dead Owner or shared DB → **503** (`ownerReachable: false`, `ownerReason` set). Mock mode always reports reachable (in-process client).

### 3.3 Shutdown (pairing server)

`SIGINT` / `SIGTERM` → `shutdown()`:

1. `server.close()` — waits for active connections to drain, so the DB is not closed while a request is using it.
2. `closeState()` — closes the three persistent stores (pairing, permissions, sessions).
3. `a2aTaskStore.close()`.
4. `signingHandle.stop()` — **only if this server spawned the child**; a reused service is left running. Then `process.exit(0)`.

**Startup failure path:** `main().catch` closes every entry in `stateClosables`, stops the signing handle if one was created, logs `pairing server failed to start: <message>`, exits 1. No orphan child, no half-open DB.

**Restart semantics to note for the operator:** challenges are in-memory only (300 s, single-use) — a restart drops every outstanding challenge, and any verify/pair/grant naming a pre-restart challenge fails closed as unknown. The durable authorization (pairing record, permission grant, session) survives; the bearer secret is never stored (only its SHA-256), so a restart does not invalidate live sessions.

### 3.4 What must be up before what (staging)

| Order | Process | Depends on |
|---|---|---|
| 1 | Authorization Owner (staging) | Its own DB (separate file from the facilitator DB — `/healthz` enforces separation) |
| 2 | Sponsor signing service (staging) | Owner socket; sponsor wallet export file |
| 3 | Facilitator, real mode (staging, port 8788) | Owner socket + signing-service socket + sponsor address + node |
| 4 | Pairing server (staging, port 4518) | State DBs + `AGENT_SIGNING_SECRET` + agent signing service (spawned or reused) + node; facilitator reachable for payments (warn-only at startup) |

Items 1–2 do not exist on staging yet (see §6). The pairing server can start without them, but **no real settlement is possible until all four are up**.

---

## 4. Database migration + backup / rollback

### 4.1 What migrates at startup (all additive, idempotent, fail-closed)

**State DB — `state/e2e.sqlite` (`src/pairing/persistentState.ts`, `STATE_SCHEMA_VERSION = 2`):**

- Opened with `PRAGMA journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`.
- Migration is a **single transaction**: read `PRAGMA user_version`, apply every missing migration in order, set version, commit. Re-opening an up-to-date DB is a no-op. A failure rolls the whole migration back — no partially applied schema is ever left. A DB whose version is **newer** than supported is refused (fail-closed).
- v1: `pairings` (+ unique index: at most one ACTIVE pairing per agent/network), `pairing_events`, `permissions`, `daily_spent`, `reservations`, `approvals` (+ unique token index), `permission_activity`.
- v2 (T3 sessions): `sessions` (only the SHA-256 of the bearer secret is stored — never the secret; unique index on `secret_hash`), `session_events`.
- **This change set does NOT bump `STATE_SCHEMA_VERSION`** (still 2). The staging DB is already at user_version 2 (verified in the previous deployments). No schema downgrade is needed on rollback.
- Three connections share this one file (pairing, permissions, sessions stores + A2A task store); WAL + `busy_timeout = 5000` is what makes that safe. The A2A task store adds its own tables (`a2a_tasks`, `a2a_task_events`) on first open; older code simply ignores those tables.

**Wallet DB — `state/wallets.db` (`src/pairing/walletStore.ts`, `migrateAgentWallets`):**

- Runs on **every** open of the store. Additive `ALTER TABLE agent_wallets ADD COLUMN …`, each guarded by a `PRAGMA table_info` check — a no-op once applied:
  - `deployment_status TEXT NOT NULL DEFAULT 'not_deployed'`
  - `recovery_credential_status TEXT NOT NULL DEFAULT 'not_installed'`
  - `credential_index INTEGER`
  - `threshold INTEGER`
  - `recovery_public_key TEXT`
- Existing rows get the safe defaults (never deployed, no recovery credential) — no data loss, no table rebuild, no rewrite of existing values. Rows predating the migration read as `not_deployed` / `not_installed` even defensively at read time.
- **Rollback-safe:** older code reading a migrated DB sees extra columns it ignores; the new code reading an unmigrated DB adds them. No downgrade step exists or is needed.

**Facilitator DB — `services/facilitator/src/repository.ts` (`migrate()`):**

- Adds the attribution columns (`agent_id`, `wallet_id`, nullable, first-writer-wins `COALESCE`) and `idx_payments_agent` to the settlement store. Same additive, idempotent pattern. Real mode requires a durable `FACILITATOR_DB_PATH` (refuses `:memory:`).
- **Separate file from the state DBs.** The two stores must never share a file, so a migration failure in one cannot touch the other's records.

### 4.2 Backup procedure (pattern from the two previous deployments)

The previous deployments (`backup/pre-atomic-replacement-20261122-205818/`, `backup/listener-lifecycle-20261123-0101/` on staging) each stored the pre-deploy source files + the state DB files in a timestamped `backup/<name>-<YYYYMMDD-HHMM>/` directory, with SHA-256 recorded and the backup DB verified readable (`user_version` 2, session/pairing counts checked). Repeat that pattern, with one correction: **use SQLite `.backup` for the DBs, not a raw file copy** — a live WAL-mode DB copied file-by-file can capture a torn state (the staging `e2e.sqlite-wal` is currently ~845 KB and actively written).

Prescribed steps (operator runs these; nothing here executes them):

1. Record the running state: `ps` (PID 3469899), `ss -ltnp` (4518), current SHA-256 of every file to be replaced (§1.1), `PRAGMA user_version` + row counts (`SELECT count(*) FROM pairings; SELECT count(*) FROM sessions;`) on both DBs.
2. Create `backup/<name>-<YYYYMMDD-HHMM>/` under `/home/ubuntu/agenttrust-e2e-staging/backup/`.
3. Copy the pre-deploy versions of every file in §1.1 into it (preserve paths).
4. Back up each DB with SQLite `.backup` (server may stay running for this — `.backup` is online-safe, unlike `cp`):
   - `sqlite3 /home/ubuntu/agenttrust-e2e-staging/state/e2e.sqlite ".backup '/home/ubuntu/agenttrust-e2e-staging/backup/<name>/e2e.sqlite'"`
   - `sqlite3 /home/ubuntu/agenttrust-e2e-staging/state/wallets.db ".backup '/home/ubuntu/agenttrust-e2e-staging/backup/<name>/wallets.db'"`
   - Same for the facilitator DB once it exists.
5. Record SHA-256 of every backup file; verify each backup is readable: `sqlite3 <backup> "PRAGMA user_version; SELECT count(*) FROM pairings; SELECT count(*) FROM sessions;"` (expect user_version 2; current counts: 1 pairing `paired`, 13 sessions — 12 revoked, 1 status-active-but-expired — verify at backup time, do not trust these numbers blindly).
6. Back up the agent key root **once it exists** (first deploy creates it): `cp -a /home/ubuntu/agenttrust-e2e-staging/state/agent-keys /home/ubuntu/agenttrust-e2e-staging/backup/<name>/agent-keys` — permissions preserved (0o700 dir, 0o600 files). Never print, log, or paste a key file's contents. The key root does not exist on staging yet; there is nothing to back up until the signing service first runs there.
7. Deploy the §1.1 files (copy, SHA-256 verify after copy), rebuild both dist trees (§1.4), then restart (§3.3 / §5).

### 4.3 Rollback procedure (exact steps)

1. Stop the new pairing server: `kill -TERM <new-PID>` (or `SIGINT`); wait for exit — the shutdown handler drains connections, closes the DBs, and stops a spawned signing child. Confirm the port is free: `ss -ltnp | grep 4518` returns nothing. If a facilitator was started for staging, stop it the same way.
2. Restore the source files from `backup/<name>/` over the deployed copies (same paths); verify SHA-256 matches the pre-deploy values recorded in step 4.2.1.
3. Restore the DBs **only if the new code wrote bad state** (normally unnecessary — §4.1 migrations are additive and rollback-safe; prefer keeping the live DBs): stop the server first, remove the `-wal`/`-shm` sidecars, replace the main DB file with the `.backup` output, verify `PRAGMA user_version` + counts.
4. Restore the key root from backup with `cp -a` if it was touched (it should not be — the signing service never rewrites existing keys on startup).
5. Restart the previous code with the previous environment (same `AGENTTRUST_*` vars, no `AGENT_SIGNING_SECRET` needed for the old code path — the old launcher does not call `ensureAgentSigningService`).
6. Run the §5 health checks; confirm the pairing count (1 `paired`), session count, and `GET /api/session/health` body match the pre-deploy values.
7. If the rollback itself fails, the staging server stays down (fail-closed) — do not improvise a fix on the box; the live DBs and the backup directory are the recovery inputs, and the production directories are never a fallback.

---

## 5. Health checks (after a deployment)

Run in this order. Every check is read-only except where noted.

| # | Check | Expected | What it proves |
|---|---|---|---|
| 1 | `ps -o user,pid,etime,args -p <new-PID>` | user `ubuntu`, `node … scripts/pairing-server.mts`, fresh elapsed | New server is up as non-root; old PID 3469899 is gone |
| 2 | `ss -ltnp \| grep 4518` | `127.0.0.1:4518` LISTEN, node PID = new PID | Loopback-only bind, correct process |
| 3 | `curl -s http://127.0.0.1:4518/api/session/health` | `200 {"ok":true,"service":"agenttrust-session","status":"ok","sessionsAvailable":true}` | Server up, sessions store open |
| 4 | `curl -s http://127.0.0.1:4518/website/` | `200`, HTML | `web/dist` rebuilt and served |
| 5 | `curl -s http://127.0.0.1:4518/api/a2a/tasks` | `200 {"ok":true,"tasks":[],"total":0}` | A2A mount wired on the same state DB (empty: no A2A server writes to the staging DB yet) |
| 6 | `curl -s http://127.0.0.1:4518/api/a2a/tasks/does-not-exist` | `404 {"ok":false,"error":"task_not_found"}` | Task-detail routing works |
| 7 | `curl -s http://127.0.0.1:4518/api/wallets` (or `/api/wallet`) | `200`, wallet list; `paymentReady: false` for the agent wallet (no on-chain account / no verified recovery credential yet) | Readiness gate computes fail-closed against the real state |
| 8 | `ls -la state/` | `agent-signing.sock` present (socket, 0o660), `agent-keys/` present (0o700) | Signing service spawned and listening |
| 9 | Startup log lines | `signing-service: spawned at <stateDir>/agent-signing.sock`; `facilitator: reachable at http://127.0.0.1:8788 (1 kind(s))`; `AgentTrust pairing server on http://127.0.0.1:4518` | Signing service up, staging facilitator reachable, server listening |
| 10 | Facilitator `curl -s http://127.0.0.1:8788/healthz` | `200 {"ok":true,"mode":"real","network":"ccd:4221332d34e1694168c2a0c0b3fd0f27","canSign":true,"ownerReachable":true}` | Real-mode facilitator ready; Owner live and DB-separated. `503` with `ownerReason` = Owner dead or shared DB — fail-closed, do not proceed |
| 11 | Facilitator `curl -s http://127.0.0.1:8788/supported` | `200`, `kinds[0]` = `{x402Version, scheme:"exact", network:"ccd:4221332d…", extra:{feePayer:"<sponsor address>"}}` | Sponsor identity correct, Testnet network |
| 12 | DB sanity | `PRAGMA user_version` = 2 on `e2e.sqlite`; pairing count 1 (`paired`); session count unchanged from pre-deploy | Migration ran (no-op), no data loss |
| 13 | Negative check | `curl -s http://127.0.0.1:4518/api/a2a/tasks` with the OLD server stopped must not answer from PID 3469899 | Old process is really gone (no two servers on one port/DB) |

**What NOT to use as a health check:** a payment attempt, a signing request, or any write to the staging DB. Payments need their own explicit approval and are out of scope for this deployment.

---

## 6. Users / permissions

| Component | OS user | How it runs on staging today | Socket / files / permissions |
|---|---|---|---|
| Pairing server | `ubuntu` (uid 1000) | Interactively via `npx tsx scripts/pairing-server.mts` (PID 3469899, cwd = staging dir). **No systemd unit is installed for it on staging** (the units in `deploy/systemd/` describe the production layout: `/opt/agenttrust`, users `agenttrust`/`agenttrust-signing`, `EnvironmentFile` paths — do not install them as-is on staging). | State DBs `ubuntu:ubuntu`, `-rw-r--r--`; WAL sidecars created as needed. |
| Agent signing service | `ubuntu` (same uid — spawned child of the pairing server) | Does not exist on staging yet; the new launcher spawns it. `AGENTTRUST_SIGNING_ALLOWED_UID` defaults to `process.getuid()` (1000). | Socket `<stateDir>/agent-signing.sock`, chmod **0o660** (set by `scripts/agent-signing-service.mts` after listen). Peer UID enforced via SO_PEERCRED (`scripts/authz-peercred` binary; already present on staging, 70,720 B, built 22 Nov; `authz-peercred.c` unchanged, no rebuild needed). Key root `<stateDir>/agent-keys`, **0o700** dir, **0o600** key files, created by the store when missing. Back up with `cp -a`; never print contents. |
| Facilitator (staging, to be started) | `ubuntu` (suggested — same operator user, separate process, separate port) | Does not exist on staging yet. **Must NOT run on 8787** (production facilitator, user `agenttrust` uid 994, `/opt/agenttrust`, PID 1425848). Suggested port `8788`. | Durable DB file: `0600` by default (`FACILITATOR_DB_FILE_MODE`); `0644` only if a second UID must read it, never group/world write. Signing-service socket + Owner socket: absolute paths, peer UID enforced. |
| Authorization Owner (staging) | — (does not exist yet) | **Gap.** Real-mode facilitator requires `FACILITATOR_AUTHZ_SOCKET`; the Owner is a separate service with its own DB (must be a different file from the facilitator DB — `/healthz` enforces separation with a 503 otherwise). Deploying a staging Owner is a separate decision with its own env/keys; it is not part of this file manifest. | Owner DB must not be the facilitator DB. Owner socket path goes in `FACILITATOR_AUTHZ_SOCKET`. |
| Sponsor signing service (staging) | — (does not exist yet) | **Gap.** Real-mode facilitator requires `FACILITATOR_SIGNING_SERVICE_SOCKET` + `FACILITATOR_SIGNING_SERVICE_UID` — a dedicated signing service holding the **sponsor** keys, distinct from the agent signing service (which holds agent keys). | Sponsor wallet export path goes in `FACILITATOR_SPONSOR_WALLET_FILE` (path only; contents never read by the facilitator). |

**Rules that bind this deployment:** run everything non-root (`ubuntu`); never run the pairing server as uid 0 (refused by design); never widen socket/key/DB permissions to make something connect; never copy a key file or wallet export into the repo, a log, or chat; never point staging at the production facilitator, Owner, or signing service.

---

## 7. Operator approvals still needed

**Nothing in this document is approved by its existence.** Each item needs its own explicit approval:

1. **Approve the file list (§1.1) and the SHA-256 verification step** — deploy exactly those 38 files (+ optionally the operator tool and the doc), rebuild the 2 dist trees on staging, do not touch `node_modules/`, `package*.json`, or any test file.
2. **Supply `AGENT_SIGNING_SECRET`** (64+ hex) via env at launch time. Never in chat, never in the repo, never in a log. Without it the new launcher refuses to start — that is the fail-closed design, not a bug.
3. **Decide the staging facilitator** (§2.2, §6): port (`8788` suggested), mode, sponsor address, sponsor wallet export path, durable DB path, Owner socket, sponsor signing-service socket + UID, node host/port. Real mode needs all of them; mock mode cannot settle. The staging Owner and sponsor signing service do not exist yet — approve whether to create them or to defer the facilitator to mock mode (with the consequence that staging payments fail closed).
4. **Set `AGENTTRUST_FACILITATOR_URL=http://127.0.0.1:8788`** (or the chosen staging port) for the pairing server. Confirm explicitly that staging must **not** use the default `8787` (production facilitator).
5. **Approve the restart window** — old PID 3469899 stops, new PID starts; in-memory challenges are dropped on restart (outstanding pair/grant challenges must be re-issued); live sessions survive.
6. **Approve the backup/rollback plan (§4.2–4.3)** — backup directory name, `.backup` for the DBs, SHA-256 recording.
7. **Confirm scope:** no credential deployment, no funding, no live payment, no Testnet broadcast in this deployment. Each of those needs its own separate explicit approval (the deploy-agent-credential step-1/step-2 broadcast and the single 1-microCCD A2A payment are already documented as separate approvals in `docs/demo-agent-wallet-e2e.md`).

---

## 8. Known gaps / things this preparation does NOT cover

- **Staging Owner + sponsor signing service do not exist.** A real-mode staging facilitator cannot start without them (§6). This is the largest open item; it needs its own preparation (Owner DB, sponsor wallet export, signing-service launch) before staging can settle a real payment.
- **No live paid A2A task exists yet** (test-double settlement only, from the A2A completion sprint). The first live 1-microCCD A2A payment is a separate approval.
- **No on-chain agent account, no verified recovery credential** — `paymentReady` will correctly read `false` on staging after this deploy. That is the readiness gate working, not a deployment failure.
- **Stale comment:** `src/pairing/persistentState.ts` header still says the state DB is "not wired anywhere yet — no caller opens this database in production". That is outdated — `createPersistentStores` is wired into the launcher. Cosmetic; fix it in a later change, do not block the deploy on it.
- **The staging facilitator has never been built or run.** `services/facilitator/dist/` does not exist there; the build was verified locally only (exit 0, this task).
- **No systemd unit for the staging pairing server.** It runs interactively as `ubuntu`. If the operator wants it supervised, a staging-specific unit (staging paths, `ubuntu` user, `EnvironmentFile` for the secret) must be written — the `deploy/systemd/` units are production layout and must not be installed as-is.

---

## Appendix — verification performed while preparing this document (local + read-only staging)

- `git status --short` + `git diff --stat` in the worktree (29 modified, 50 untracked, 4314+/931−).
- Read: `scripts/pairing-server.mts` (full, incl. env header, startup/shutdown order), `src/pairing/persistentStores.ts`, `src/pairing/persistentState.ts` (schema v1+v2, migration), `src/pairing/walletStore.ts` (recovery migration), `src/pairing/agentSigningService.ts` (spawn/probe/reuse/stop), `scripts/agent-signing-service.mts` (CLI, socket 0o660), `services/facilitator/package.json` (**no postinstall** — `npm run build` safe there), `services/facilitator/src/config.ts` (full `loadConfig` fail-closed rules), `services/facilitator/src/server.ts` (`/healthz`, `/supported` bodies), `src/pairing/server.ts` (`/api/session/health` body, `/api/a2a/tasks` routes), `src/a2a/server.ts` (`createA2ATasksHandler` response shape), `deploy/systemd/agenttrust-signing.service` + `agenttrust-facilitator.service` (production layout).
- Built locally (allowed): `node web/build.mjs` → exit 0 (4 files); `cd services/facilitator && npm run build` → exit 0 (`dist/server.js` 35,492 B). Root `npx tsc --noEmit` already known exit 0 (A2A completion sprint); not re-run.
- Read-only staging checks (SSH, no tests, no changes): PID 3469899 alive as `ubuntu`, elapsed 12:55:36, cwd staging dir, env names only (`AGENTTRUST_PAIRING_PORT`, `AGENTTRUST_SESSION_TTL`, `AGENTTRUST_STATE_DB`, `AGENTTRUST_WALLET_DB` — no secret, no facilitator URL); `state/` contents (`e2e.sqlite` 131,072 B + `-shm` + `-wal` ~845 KB, `wallets.db` + sidecars; **no signing socket, no `agent-keys/`**); backup dirs present with pre-deploy files + DB files; `127.0.0.1:8787` owned by production facilitator (user `agenttrust` uid 994, `/opt/agenttrust`, PID 1425848, up 2+ days); staging `services/facilitator/` has no `dist/`; SHA-256 comparison of the 8 previously-deployed files (§0).
- Nothing was committed, pushed, merged, deployed, restarted, or changed on staging/production; no DB was written; no secret was handled, printed, or logged.
