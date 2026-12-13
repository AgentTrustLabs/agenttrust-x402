# AgentTrust x402 — Configuration

This document covers configuration and environment variables for AgentTrust.
The system is Concordium Testnet only; production deployment has not been
authorized. Defaults below are read from the loaders and launchers named in
each section — where a variable is required, startup refuses without it
rather than substituting a silent default.

## Environment variables

### MCP server (`src/mcp/server.ts`)

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_REGISTRY_MCP` | `https://agent-registry-mcp.concordium.com` | Base URL of the Concordium Agent Registry MCP service. |
| `AGENTTRUST_AUDIT_ROOT` | `/tmp/agenttrust-audit` | Directory for the hash-chained audit trail. Shared by all runs on the host. |
| `AGENTTRUST_ALLOW_PRIVATE_CARD_HOSTS` | unset | Set to `1` to allow agent card fetches from loopback/cloud-metadata hosts (testing only). |
| `AGENTTRUST_DISCOVERY_DB` | unset | SQLite file for the discovery registry read by the discovery tools. When unset, `/home/hatch/agenttrust-state/discovery.db` is used only if its directory already exists; otherwise the registry is unconfigured and the discovery tools answer `STORE_UNAVAILABLE` instead of serving an empty registry. |

### Registration CLI (`src/cli/index.ts`)

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_OWNER` | (required) | Base58 owner account address for registration. |

### Discovery CLI (`src/cli/discovery.ts`)

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_DISCOVERY_DB` | `/home/hatch/agenttrust-state/discovery.db` | Persistent Discovery registry SQLite file. The `--db` flag wins over this variable. The default path is specific to the reference deployment environment, not a universal path — on other hosts, set a path whose directory exists and is writable. |

### Pairing server (`scripts/pairing-server.mts`)

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_PAIRING_HOST` | `127.0.0.1` | Bind host. Never expose publicly. |
| `AGENTTRUST_PAIRING_PORT` | `4518` | Bind port. |
| `AGENTTRUST_PAIRING_NETWORK` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` | Concordium Testnet CAIP-2. |
| `AGENTTRUST_PAIRING_AGENT_ID` | required — no default | Agent token ID to pair with. Startup refuses when unset or blank; there is no built-in default agent. |
| `AGENTTRUST_NODE_HOST` | `grpc.testnet.concordium.com` | Concordium gRPC host. |
| `AGENTTRUST_NODE_PORT` | `20000` | Concordium gRPC port. |
| `AGENTTRUST_REGISTRY_URL` | `https://agent-registry-mcp.concordium.com/mcp` | Registry MCP URL. |
| `AGENTTRUST_WALLET_DB` | `<repo>/wallets.db` | SQLite path for the agentic wallet store. |
| `AGENTTRUST_FACILITATOR_URL` | unset | Real HTTP facilitator this server settles through. Exactly one facilitator selection must be configured: this URL, or the explicit mock below. Neither set, or both set, refuses startup. A facilitator URL on port `8787` additionally requires `AGENTTRUST_ENV=local` or `AGENTTRUST_ENV=production`; staging must use its own facilitator port. |
| `AGENTTRUST_X402_MOCK_FACILITATOR` | unset | Set to exactly `1` for the explicit mock facilitator (staging rehearsal only; settlements are simulated and never touch a chain). Any other value does not enable the mock. |
| `AGENTTRUST_ENV` | unset | Declared deployment environment: `local`, `staging`, or `production` (case-insensitive). It is parsed only when `AGENTTRUST_FACILITATOR_URL` is selected; in that mode any other value refuses startup, and it gates access to a facilitator URL on port `8787` (see `AGENTTRUST_FACILITATOR_URL` above). With the explicit mock facilitator (`AGENTTRUST_X402_MOCK_FACILITATOR=1`, no URL) it is not parsed, so an invalid value does not refuse startup. |
| `AGENTTRUST_FACILITATOR_SETTLE_TOKEN` | unset | Bearer credential for the facilitator's gated POST `/verify` and POST `/settle`, attached when the HTTP facilitator is selected. A malformed value refuses startup; the value is never logged and is verified against the facilitator at startup. Ignored with the mock facilitator. |
| `AGENTTRUST_X402_FEE_PAYER` | unset | Facilitator sponsor address announced as `extra.feePayer` in the 402 requirement. Without it, checkout preparation fails closed (`missing_fee_payer`). |
| `AGENTTRUST_RUNTIME_ENROLMENT` | unset | Optional operator-issued enrolment proof for first runtime registration (`POST /api/runtime/register`), presented by the runtime in the `X-AgentTrust-Enrolment` header and compared by hash in constant time. Env-only: never logged and never passed in argv. When unset or blank, first runtime registration cannot succeed (fail closed); heartbeats use per-runtime credentials, never this token. |
| `AGENTTRUST_MAX_SINGLE_PAYMENT_MICRO_CCD` | `1` | Single-payment ceiling in microCCD: no single payment above this amount is authorized, and no per-transaction grant cap above it is accepted. Must be a positive integer string; a malformed value refuses startup. The default challenge amount (`AGENTTRUST_X402_AMOUNT`, `500`) exceeds the default ceiling, so that challenge is refused until one of the two is set deliberately. |
| `AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS` | loopback origins for the pairing port | Comma-separated origins allowed to ask the embedded-wallet contexts to sign. When unset, `http://127.0.0.1:<port>` and `http://localhost:<port>` are allowed. |
| `AGENTTRUST_OWNER_PRIMARY_ACCOUNT` | unset | Owner primary account shown by the page and used as the expected operator grantor. Not display only: when set to a non-blank value, the pairing launcher also passes it as `ownerAuthorizationAllowedOwner`, so only that account may hold an owner authorization grant (any other wallet is refused with `owner_account_mismatch`). When unset or blank, `/api/config` reports no owner (null, fail closed) instead of a static default, and the owner-authorization allowed owner falls back to the default agent's known owner, if any. |
| `AGENTTRUST_VAULT_DIR` | `<repo>/agent-vault` | Encrypted Operator Vault root (mode 0700). Never a shared or world-readable directory. |
| `AGENTTRUST_VAULT_IDLE_TTL_SECONDS` | `900` | Lock the vault after this many seconds without unlock, staging, sealing, or signing use. `0` or negative disables the idle lock; shutdown still locks. A non-numeric value falls back to `900`. |
| `AGENTTRUST_VAULT_PASSPHRASE` | not read | The pairing launcher never reads this variable: a value present in its environment is deleted unseen at startup and never unlocks anything. The vault always starts locked; the operator unlocks after startup from the hidden terminal prompt or `POST /api/vault/unlock`, which requires a live owner-paired bearer session matching the configured operator (when no operator is configured, any live paired session is the gate). Loopback reachability alone is not access control. |
| `AGENTTRUST_STATE_DB` | `<repo>/pairing-permissions.db` | Durable pairing / permission / session / authorization state (SQLite, no in-memory fallback). A relative override resolves against the current working directory; a path naming an existing directory refuses startup. Challenges, approval tokens, and prepared checkouts stay in-memory by design and do not survive a restart. |
| `AGENTTRUST_SESSION_TTL` | `3600` | Bearer-session lifetime in seconds (integer, 60–604800). An invalid value fails startup. |
| `AGENTTRUST_X402_PAY_TO` | required — no default | Agreed provider recipient for x402 payment. Startup refuses without this set to the agreed recipient (`4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`); there is no silent default. |
| `AGENTTRUST_X402_AMOUNT` | `500` | Payment amount in microCCD (pairing-server default). Note: the payment path enforces a 1 microCCD single-payment ceiling, so a challenge at the 500 default is refused until the ceiling is raised or the amount lowered (operator decision). |
| `AGENTTRUST_X402_RESOURCE` | `https://example.com/protected` | Protected resource URL. |
| `AGENTTRUST_X402_MOCK_CHAIN` | unset | Set to `1` to use a mock chain verifier (testing only). |

### A2A server (`scripts/a2a-server.mts`)

The A2A launcher serves one provider agent over loopback HTTP and never
signs or holds keys. Several variables below are also read by the pairing
and resource servers, but with different defaults there — the values in
this table are the A2A launcher's own. Where a flag and a variable both
exist, the flag wins. A missing or unreachable facilitator does not abort
startup: free skills keep working and paid skills are disabled. There is
no A2A unit under `deploy/systemd/`; the operator supplies this
environment to the launcher process directly.

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_STATE_DB` | required — no default | SQLite state DB file for the durable A2A task store and the policy backend (the `--state-db` flag wins). Missing or blank refuses startup; no database is created in a repo location by default. If the named file does not exist it is created empty and a warning is logged — check the path before serving if it was meant to hold live state. Unlike the pairing server, there is no `<repo>/pairing-permissions.db` fallback. |
| `AGENTTRUST_WALLET_DB` | required — no default | SQLite wallet DB file (the `--wallet-db` flag wins). Missing or blank refuses startup. If the named file does not exist it is created empty and a warning is logged. Paid skills are offered only when a wallet record exists in this DB for the registry-resolved owner; a lookup miss disables paid skills (fail-closed) and is never retried under a different owner. Unlike the pairing server, there is no `<repo>/wallets.db` fallback. |
| `AGENTTRUST_FACILITATOR_URL` | required — no default | Facilitator base URL (the `--facilitator-url` flag wins). Missing, malformed, non-`http:`/`https:`, credential-bearing, query/fragment-bearing, or non-root-path values refuse startup. Unlike the resource server, there is no `http://127.0.0.1:8787` default. A URL on port `8787` (the production facilitator port) is accepted only when `AGENTTRUST_ENV` is explicitly `local` or `production`; staging and undeclared environments are refused on that port. |
| `AGENTTRUST_ENV` | unset | Declared deployment environment (the `--environment` flag wins): `local`, `staging`, or `production`, case-insensitive with surrounding whitespace ignored; any other value refuses startup. It gates the facilitator port above: staging must declare `AGENTTRUST_ENV=staging` and name its own facilitator (for example `http://127.0.0.1:8788`), while `production` only labels the deployment environment for that gate — the system remains Concordium Testnet only and production deployment has not been authorized. |
| `AGENTTRUST_ATTRIBUTION_TOKEN` | unset | Dedicated facilitator attribution token (secret; the `--attribution-token` flag wins, then this variable, then `AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN`). Sent as a bearer token only on POST `/settle`, and only when the settle carries agent/wallet attribution. Without it, payments still settle but stay unattributed. Never logged. |
| `AGENTTRUST_FACILITATOR_ATTRIBUTION_TOKEN` | unset | Fallback name for the same dedicated attribution token, read only when neither `--attribution-token` nor `AGENTTRUST_ATTRIBUTION_TOKEN` is set. Same handling as above. |
| `AGENTTRUST_FACILITATOR_SETTLE_TOKEN` | unset | Bearer token for the facilitator's gated POST `/verify` and POST `/settle` (secret, env-only — there is no flag). For the facilitator client, surrounding whitespace is trimmed and a blank value (empty or whitespace-only) counts as unset, so no bearer is sent. The startup acceptance check is different: it reads the raw environment value, runs whenever the raw value is non-empty and the attribution token is `undefined`, and verifies that raw, untrimmed value with an empty-body POST `/verify`, exiting if the facilitator does not accept it — so a whitespace-only value still triggers the check (and can exit startup) even though the client treats it as unset. An attribution token set to the empty string (`""`) counts as configured for this check and skips it, even though no attribution bearer is sent. Optional at startup, but a token-gated facilitator rejects verify/settle without it, so paid skills fail closed. Never logged. |
| `AGENTTRUST_NODE_HOST` | `https://grpc.testnet.concordium.com` when unset | Concordium Testnet node host for independent on-chain settlement verification. When unset, the default is `https://grpc.testnet.concordium.com` and TLS is on. An explicitly set bare host (no scheme) is used as-is with plaintext (no TLS). An `https://` prefix is stripped for the gRPC host and selects TLS. An `http://` prefix is likewise stripped, leaving the bare host, and the connection is plaintext (no TLS). |
| `AGENTTRUST_NODE_PORT` | `20000` | Concordium node gRPC port for the chain verifier. The launcher converts it with `Number(...)` and does not range-check it, so set a valid numeric port. |
| `AGENTTRUST_REGISTRY_URL` | `https://agent-registry-mcp.concordium.com/mcp` | Registry MCP URL used to resolve the provider agent's owner (env-only, no flag). |
| `AGENTTRUST_OWNER_PRIMARY_ACCOUNT` | unset | Operator-configured owner fallback (env-only, no flag). Used only when `--owner` is not given and the registry owner cannot be resolved; startup then logs a loud warning that the value is not registry-verified. With `--owner` there is no fallback: a registry mismatch or an unreachable registry refuses startup. With neither a resolvable registry owner nor this variable, startup refuses. This differs from the pairing server, where the same variable is shown as the owner / expected operator grantor and, when set, also gates owner authorization as `ownerAuthorizationAllowedOwner` — it is not a display-only value there. |
| `AGENTTRUST_X402_PAY_TO` | unset | Explicit paid-skill recipient (the `--pay-to` flag wins). Optional for startup: when unset or blank, paid skills are disabled and free skills still work; it is never taken from the wallet record or a hardcoded default. When a wallet record exists for the resolved owner and a recipient is configured, it must be the agreed provider recipient (`4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`) or startup refuses. Unlike the pairing server, a missing value does not refuse startup. |
| `AGENTTRUST_A2A_TASK_TOKEN` | unset | Bearer token gating the task API — the JSON-RPC task methods and `GET /api/a2a/tasks*` (secret; the `--task-token` flag wins). When neither is set, a random token is generated for the process and only an 8-character fingerprint is logged, so no client can use the task API until the server is restarted with an explicit token. Set the same value on the server and on every task client (`scripts/a2a-e2e-driver.mts` reads this same variable); the Agent Card stays public. Never logged in full. |
| `AGENTTRUST_A2A_POLICY_ALLOW_SKILLS` | unset | Comma-separated skill ids to allow for this provider (env-only, no flag), for example `reverse_text`. Each non-blank entry is trimmed and seeded at startup as an active `payment.authorize` allow policy for the resolved owner, agent, and network in the state DB. Without a seeded or otherwise configured policy, paid execution is denied (fail-closed). Entries are not checked against the known skill list, so an id must match the skill id exactly to take effect. |

Flag-only launcher settings (no environment variable): `--agent-id` is
required with no default agent; `--host` defaults to `127.0.0.1` and a
non-loopback host is refused; `--port` defaults to `4020` (`0` binds an
ephemeral port); `--network` defaults to the Concordium Testnet CAIP-2
(`ccd:4221332d34e1694168c2a0c0b3fd0f27`) and any other network refuses
startup; `--owner` names the expected owner and is verified against the
registry (see `AGENTTRUST_OWNER_PRIMARY_ACCOUNT` above); `--fee-payer`
overrides the sponsor address and must be a valid Concordium account.
A mismatch with the facilitator's announced sponsor refuses startup
only when `/supported` returns a usable response that announces a
`feePayer` different from the override — mere reachability is not
enough: if the facilitator is unreachable, or `/supported` is not
usable, or it announces no `feePayer`, the mismatch check does not run
and the override stands. Without an override, the sponsor is read from
that usable announcement and is never invented; without an override
and with no usable announcement there is no sponsor and paid skills
stay disabled.

### x402 resource server (`scripts/x402-resource-server.mts`)

> `AGENTTRUST_X402_PAY_TO` and `AGENTTRUST_X402_AMOUNT` are read by
> BOTH this script and `scripts/pairing-server.mts`, with DIFFERENT
> defaults. The values below are the resource-server defaults. The
> agreed provider recipient is `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`;
> the sponsor / fee payer account is `3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK`.
> `3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB` is a retired
> recipient and must not be used. The pairing server has no payTo
> default: startup refuses without `AGENTTRUST_X402_PAY_TO` set to the
> agreed recipient. The resource server guards the effective
> requirement in real mode (startup refuses an unagreed recipient) and
> names the agreed recipient in its test-only mock-mode 402 challenge.

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_X402_HOST` | `127.0.0.1` | Bind host. An unset, empty, or whitespace-only value is normalized to `127.0.0.1` (loopback). Never expose publicly without an auth layer in front. |
| `AGENTTRUST_X402_PORT` | `4590` | Bind port. |
| `AGENTTRUST_FACILITATOR_URL` | `http://127.0.0.1:8787` | Facilitator URL (real mode only). Note: there is no `X402` in this name. |
| `AGENTTRUST_FACILITATOR_SETTLE_TOKEN` | unset | Required in real mode: the shared-secret bearer token the facilitator gates POST `/verify` and POST `/settle` behind. Sourced from `process.env` only (delivered via the service's systemd `EnvironmentFile`, `resource.env`); no env file is read and there is no `*_FILE` override. Unset (including empty/whitespace-only) or malformed fails startup before any probe or network I/O. Malformed = not matching the facilitator token shape (16–512 chars, letters/digits and `. _ ~ + / = -` only, no surrounding whitespace — a whitespace-padded value is rejected, not trimmed). Ignored in mock mode (no facilitator is contacted). The value is never logged. A well-formed token the facilitator rejects fails startup after the probe, before any payment is attempted (the launcher verifies the token is accepted with an empty-body POST `/verify` — see `src/x402/settleToken.ts`). The code cannot verify `resource.env` is mode 0600 / owned by the service UID — that stays a deployment-time preflight check. |
| `AGENTTRUST_X402_PAY_TO` | required in real mode — no default; `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d` in mock mode | Agreed provider recipient for x402 payment. Real mode refuses startup unless the effective recipient is the agreed recipient; mock mode names the agreed recipient in its test-only 402 challenge. |
| `AGENTTRUST_X402_AMOUNT` | `1` | Payment amount in microCCD. Amounts are always microCCD (1 microCCD = 10^-6 CCD); the resource-server default is 1 microCCD per access. |
| `AGENTTRUST_X402_RESOURCE_PATH` | `/protected` | Protected resource route served by this server. |
| `AGENTTRUST_X402_PUBLIC_URL` | unset | Optional public URL of this resource (absolute `https:`, e.g. `https://api.example.com/agenttrust/protected`). When set, the 402 challenge and the payment binding use it; the server still binds loopback. Never derived from request headers. |
| `AGENTTRUST_X402_FACILITATOR_MODE` | `real` | Facilitator mode: `real` (real Testnet mode, the default — Testnet only; production deployment has not been authorized) or `mock` (testing only — no real facilitator, sponsor, or signing; paid requests can never unlock). Invalid values fail startup. |
| `AGENTTRUST_X402_ALLOW_MOCK` | unset | Mock-mode safety guard: `mock` mode additionally requires this set to `1` (or `true`). Without it, mock mode refuses to start, so a single mistyped or leaked mode variable can never put a server into mock mode. The guard also refuses mock mode when `NODE_ENV=production` and requires the bind host to be loopback (`127.0.0.1`, `::1`, or `localhost`) — a non-loopback, empty, or ambiguous host is rejected fail-closed, before any probe or network I/O. See `src/x402/mockModeGuard.ts`. |
| `AGENTTRUST_X402_SENDER` | unset | Optional: pin the expected sender account. |
| `AGENTTRUST_X402_SPONSOR` | unset | Optional: pin the expected sponsor account. |
| `AGENTTRUST_NODE_HOST` | `grpc.testnet.concordium.com` | Concordium gRPC host. |
| `AGENTTRUST_NODE_PORT` | `20000` | Concordium gRPC port. |
| `AGENTTRUST_DISCOVERY_DB` | `/home/hatch/agenttrust-state/discovery.db` | Persistent Discovery registry SQLite file (the same file the `agenttrust-discovery` CLI writes to). This default is specific to the reference deployment environment, not a universal path — on other hosts, set a path that fits your environment and ensure the directory exists and is writable. |
| `AGENTTRUST_X402_REPLAY_DB` | `x402-replay.db` beside the discovery database | Durable consumed-payment claims (SQLite), so a restart cannot forget a redeemed payment. |
| `AGENTTRUST_CORS_ORIGINS` | unset | Comma-separated exact origins allowed to call the API cross-origin. No `*` and no wildcard subdomain: a wildcard or malformed entry fails startup. Unset disables CORS. |
| `AGENTTRUST_AGENT_CARD_FILE` | `signing-site/.well-known/agent-card.json` in the checkout | Agent Card JSON served at `/.well-known/agent-card.json`. An empty value is treated as unset. |
| `AGENTTRUST_STATIC_DIR` | unset | Optional directory of static website files served at `/`. When unset, no static site is served. |

### Facilitator (`services/facilitator/src/config.ts`)

Configuration is fail-closed: the mode must be explicit, real mode requires
its sponsor, signing-service, Authorization Owner, and sender-verification
settings, and any network other than Concordium Testnet is refused.

| Variable | Default | Description |
|---|---|---|
| `FACILITATOR_MODE` | required — no default | `real` (real Testnet mode) or `mock` (testing only; never signs). Any other value, including unset, refuses startup. |
| `FACILITATOR_NETWORK` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` | CAIP-2 network. Only the Concordium Testnet value is accepted; Mainnet and every other network are refused. |
| `FACILITATOR_HOST` | `127.0.0.1` | Bind host. Must be loopback (`127.0.0.1`, `::1`, or `localhost`) in every mode; a non-loopback bind refuses startup. |
| `FACILITATOR_PORT` | `8787` | Bind port (`0` lets the OS assign an ephemeral port, as tests use). |
| `FACILITATOR_SPONSOR_ADDRESS` | required in real mode | Sponsor (fee payer) account. Mock mode must not be given a real sponsor address. |
| `FACILITATOR_MOCK_SPONSOR_ADDRESS` | unset | Mock-mode-only placeholder sponsor the mock signer reports. Real mode must not be given this variable. |
| `FACILITATOR_DB_PATH` | `:memory:` | Settlement database file. Real mode requires a durable path; `:memory:` refuses startup in real mode. In the split-storage deployment this is the settlement DB the Authorization Owner opens read-only, never the Owner-private database. |
| `FACILITATOR_DB_FILE_MODE` | unset | Octal file mode for the settlement database (for example `0644`). A mode granting group or world write is refused. |
| `FACILITATOR_AUTHZ_SOCKET` | required in real mode | Absolute path of the Authorization Owner Unix socket. In the reference deployment this is under `/var/lib/agenttrust/sockets/`. |
| `FACILITATOR_SIGNING_SERVICE_SOCKET` | required in real mode | Absolute path of the sponsor signing-service Unix socket. Mock mode must not configure the signing service. |
| `FACILITATOR_SIGNING_SERVICE_UID` | required in real mode | Expected signing-service UID for the peer-credential check (integer 1–65533; root is refused). Mock mode must not configure it. |
| `FACILITATOR_SIGNING_TIMEOUT_MS` | `10000` | Signing-service IPC timeout in milliseconds. |
| `FACILITATOR_SENDER_VERIFICATION` | `passthrough` in mock mode; required `sdk` in real mode | Sender signature verification. Real mode refuses `passthrough` or unset; `sdk` requires the node host and port below. |
| `FACILITATOR_SENDER_VERIFY_TIMEOUT_MS` | `10000` | Sender-verification timeout in milliseconds. |
| `FACILITATOR_NODE_HOST` | unset | Concordium node gRPC host. Required for `sdk` sender verification and for `grpc` evidence mode. |
| `FACILITATOR_NODE_PORT` | unset | Concordium node gRPC port. Required for `sdk` sender verification and for `grpc` evidence mode. |
| `FACILITATOR_NODE_USE_TLS` | unset | Set to `1` to use TLS to the node. |
| `FACILITATOR_EVIDENCE_MODE` | `none` | Settlement evidence verifier: `none`, `fixture`, or `grpc`. With `none` there is no trusted verifier, so reconciliation can never finalize anything. |
| `FACILITATOR_PENDING_TTL_MS` | `120000` | Pending-payment lifetime in milliseconds. |
| `FACILITATOR_REPLAY_TTL_MS` | `600000` | Replay-record lifetime in milliseconds. |
| `FACILITATOR_MAX_ENERGY` | `1000` | Maximum energy (NRG) per signed transaction. |
| `FACILITATOR_MAX_FEE_MICROCCD` | `10000000` | Maximum estimated sponsor fee in microCCD per signed transaction (an estimate-based policy bound, not a guaranteed maximum actual chain fee). |
| `FACILITATOR_SPONSOR_WALLET_FILE` | unset | Absolute, traversal-free path of the sponsor wallet export. The facilitator checks the path shape only; the signing service reads the file (see Sponsor wallet provisioning below). |
| `FACILITATOR_RECONCILE_ENABLED` | unset | Set to `1` to enable the operator reconciliation route. Requires `FACILITATOR_OPERATOR_TOKEN_SHA256`. |
| `FACILITATOR_OPERATOR_TOKEN_SHA256` | unset | SHA-256 hex digest of the operator credential for reconciliation. Configure the digest, never the credential itself. |
| `FACILITATOR_OPERATOR_TOKEN_EXPIRES_AT` | unset | Absolute expiry of the operator credential, as an epoch timestamp in milliseconds. |
| `FACILITATOR_SETTLE_TOKEN_SHA256` | unset | Required in real mode: the SHA-256 hex digest of the shared-secret bearer token that gates POST `/verify` and POST `/settle`. Configure the digest, never the token itself. Unset in real mode fails startup. Optional in mock mode (unset means no bearer gate). |
| `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256` | unset | Optional: the SHA-256 hex digest of the previous settle token, accepted only inside its rotation window (see below). Lets a credential be replaced without dropping callers that still hold the old token, for a bounded time. Must differ from the current digest. |
| `FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT` | unset | Required whenever `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256` is set: the absolute expiry of the previous-token window, as an epoch timestamp in milliseconds. Once the expiry passes, the previous token is rejected (a digest match past the window reports `expired`, distinct from a wrong token's `invalid`). A previous digest without an expiry, an expiry without a digest, a malformed digest, or a non-numeric expiry all fail facilitator startup. An expiry already in the past is accepted as configuration but the window is closed: the previous token is rejected from the start. |
| `FACILITATOR_BUSY_TIMEOUT_MS` | `5000` | SQLite busy timeout in milliseconds. |
| `FACILITATOR_SUBMIT_LEDGER` | unset | Optional submit-ledger path. |
| `FACILITATOR_PROCESS_LABEL` | unset | Optional process label recorded with submissions. |
| `FACILITATOR_RECOVER_ON_STARTUP` | unset | Set to `1` to run startup recovery. Real mode only; enabling it in mock mode refuses startup. |
| `FACILITATOR_STARTUP_RECOVERY_TIMEOUT_MS` | `30000` | Startup-recovery timeout in milliseconds. |

The sponsor signing service (`scripts/sponsor-wallet-service.mts`) is
configured separately and requires `FACILITATOR_SPONSOR_WALLET_FILE`,
`FACILITATOR_SIGNING_SERVICE_SOCKET`, `FACILITATOR_SPONSOR_ADDRESS`,
`FACILITATOR_NETWORK`, and `FACILITATOR_SIGNING_SERVICE_UID`, plus the
Authorization Owner settings `SIGNING_OWNER_PUBLIC_KEY`,
`SIGNING_OWNER_SOCKET`, and `SIGNING_OWNER_UID`; a missing or invalid value
refuses startup before the wallet export is touched. Its optional caps are
`FACILITATOR_MAX_ENERGY` (default `1000`) and `FACILITATOR_MAX_FEE_MICROCCD`
(default `10000000`).

Readiness (`GET /healthz`) reports the settle-auth configuration state without leaking any secret material: `settleAuthConfigured` (whether a bearer gate is configured) and `rotationWindowActive` (whether a previous token is configured and its window is still open).

### Rotating the settle token (safe deployment order)

The facilitator and the resource server are configured separately, so a rotation done in the wrong order leaves one side holding a credential the other side rejects — and in real mode that breaks payment silently until the first payment fails. Rotate in this order:

1. Generate the new token and its SHA-256 digest (the digest is what the facilitator is configured with; the token itself is what the caller holds).
2. Configure the facilitator with the new digest as current (`FACILITATOR_SETTLE_TOKEN_SHA256`) and the old digest as previous (`FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256`) together with a bounded window expiry (`FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT`, epoch ms). Pick a window long enough to update and restart the caller — an hour is a reasonable default; the window must have an end, it is never open-ended.
3. Restart (or reload) the facilitator. Both tokens are accepted from this point: the new one as current, the old one inside its window. Verify with `GET /healthz`: `settleAuthConfigured` is `true` and `rotationWindowActive` is `true`.
4. Update the caller environment (`AGENTTRUST_FACILITATOR_SETTLE_TOKEN`) to the new token.
5. Restart the caller. At startup the caller verifies the token is actually accepted by the facilitator (empty-body POST `/verify`) before any payment is attempted: a mismatch fails caller startup with an error naming the mismatch, instead of failing the first payment. Verify the startup log carries `facilitator settle token accepted by the facilitator`.
6. After the window expires, remove the previous digest and its expiry from the facilitator configuration and restart the facilitator. From then on only the new token is accepted; the old token is rejected. Verify with `GET /healthz`: `rotationWindowActive` is `false`.

Rollback: to go back to the old token, restore the old digest as the current token (`FACILITATOR_SETTLE_TOKEN_SHA256`) and clear the previous slot (unset `FACILITATOR_SETTLE_TOKEN_PREVIOUS_SHA256` and `FACILITATOR_SETTLE_TOKEN_PREVIOUS_EXPIRES_AT`), restart the facilitator, then restore the old token in the caller environment and restart the caller. After a rollback the old token works and the newer token is rejected. Do not "roll back" by re-adding the newer token as the previous token while the old token is current unless that is the rotation you actually intend — the previous slot is for the token being replaced, not a second current token.

### Registry verification (`scripts/registry-verify.mjs`)

| Variable | Default | Description |
|---|---|---|
| `AGENTTRUST_CARD` | `docs/evidence/agent-card/agent-card.v2.json` | Path to the agent card JSON for verification. |

### Functional identifiers (do not rename)

The following identifiers are functional (env vars, constants). They are
preserved for backward compatibility:

- `AUTHZ_OWNER_LOG`, `AUTHZ_OWNER_PEERCRED_BIN` — IPC test harness (env vars).
- `AUTHZ_CRASH_OWNER_LOG`, `AUTHZ_CRASH_OWNER_PEERCRED_BIN` — SQLite crash test (env vars).
- `TEST_SIGNING_SEED_HEX` — Ed25519 test key (env var).
- `SENDER_WALLET_FILE` — sender wallet file path (env var).

These are internal test identifiers and do not appear in production code paths.

## Secret handling

- The read-only MCP/CLI paths need no API keys, no wallet, and no credentials.
- Wallet and signing flows do use operator-held secrets, each scoped to its own
  component: agent signing keys in the Operator Vault (encrypted vault files,
  mode 0600, locked by default — no automatic unlock, no implicit signing); the
  sponsor wallet export read by the sponsor signing service at startup (mode 0600,
  owned by the service user; see Sponsor wallet provisioning below); and the
  facilitator settle token (held by the caller via its environment, configured on
  the facilitator only as a SHA-256 digest).
- The Browser Wallet is non-custodial owner authorization only and is never the
  Agent Wallet sender. No seed phrase, private key, or vault passphrase is shown
  in the public UI, written to logs, or committed; agent-facing APIs and the
  browser never see key material.
- `AGENTTRUST_ALLOW_PRIVATE_CARD_HOSTS` is for testing only and must not be set in production.
- `AGENTTRUST_X402_MOCK_CHAIN=1` is for testing only.

## Sponsor wallet provisioning

The sponsor wallet (Concordium account used to pay transaction fees) is provisioned by the
maintainer, not by the gateway:

1. Create the account with **Concordium Wallet for Web** (browser extension) or
   **Concordium Wallet** (mobile). Confirm the network is **Testnet**.
2. Use **Export private key → Export to file** to produce a single-account JSON key file.
   - Do NOT use the Desktop Wallet encrypted backup (password-protected, rejected by
     `parseWallet`).
   - Do NOT use a bare 64-hex private key (rejected by `parseWallet`).
3. Save the file to a safe destination on the signing-service host only, and
   point `FACILITATOR_SPONSOR_WALLET_FILE` at it. The path must be absolute
   with no `..` traversal. The file must be a regular file (not a symlink),
   mode `0600` exactly, owned by the signing-service user; anything else
   refuses startup.
4. The signing service reads the file at every startup, before binding its
   socket, and cross-checks the export's address against
   `FACILITATOR_SPONSOR_ADDRESS`. The file must therefore remain in place for
   every restart — deleting it after a successful start breaks the next one.
   Its contents are never logged or printed.
5. Verify the account read-only with
   `npx tsx scripts/sponsor-account-verify.mts <account-address>`.

Expected: the account `EXISTS` on Testnet with account threshold 1 and
credential threshold 1 (`ready for loader: YES`). The script reports the
live balance and nonce; it promises no particular balance — funding the
sponsor enough to cover transaction fees is an operator decision.

## Spending controls

- Permission schema: spending limits, recipient allowlist, network binding, manual approval,
  reservations.
- Enforcement happens before any facilitator call.
- Storage: SQLite-backed persistent stores; there is no in-memory fallback.
- Pause/revoke: permissions can be paused or revoked per agent.

## Package distribution

- `private: true` — not published to npm.
- No license, repository, author, homepage, or publishConfig declared.
- No library entry point (`exports`/`main`). The five `bin` commands declared
  in `package.json` are `agenttrust` (`dist/cli/index.js`),
  `agenttrust-verify` (`dist/cli/verify.js`), `agenttrust-commerce`
  (`dist/cli/commerce.js`), `agenttrust-discovery` (`dist/cli/discovery.js`),
  and `agenttrust-mcp` (`dist/mcp/server.js`, the stdio MCP server). The HTTP
  resource server, pairing server, A2A server, facilitator, Authorization
  Owner, and sponsor signing service are launched from `scripts/` and
  `services/` in the checkout, not through `bin`.
- Consumers run from a checkout: `npm ci && npm run build`, then `node dist/…`.
