# Provider Onboarding Foundation

The second layer of the Agent Network foundation: how a provider gets
listed, how its identity is verified, and how the listing survives a
restart — without opening registration to the public, without inventing
trust, and without touching the payment flow.

## Architecture

```
                        operator (human, this machine)
                                     │
                                     ▼
              ┌─────────────────────────────────────────┐
              │  agenttrust-discovery CLI (src/cli/)    │
              │  onboard · register · list · show ·     │
              │  activate · deactivate · verify · audit │
              └──────────────────┬──────────────────────┘
                                 │  SQLite (node:sqlite)
                                 ▼
              ┌─────────────────────────────────────────┐
              │  Service Registry (src/discovery/)      │
              │  registry.ts  — validation, duplicates, │
              │                 verification mapping,   │
              │                 audit                   │
              │  store.ts     — ServiceStore interface  │
              │                 + memory + SQLite impls │
              │  verify.ts    — production verifier     │
              │                 (verifyAgent adapter)   │
              └──────────────────┬──────────────────────┘
                                 │  read-only
                                 ▼
              ┌─────────────────────────────────────────┐
              │  Discovery API (src/discovery/http.ts)  │
              │  GET /api/services · GET /api/services/ │
              │  :id — mounted on the x402 resource     │
              │  server, same file the CLI writes to    │
              └─────────────────────────────────────────┘
```

Three boundaries that the architecture enforces, not just documents:

1. **Registration is operator-only.** The only write path is the local CLI.
   The Discovery API has no POST/PUT/DELETE (they return 405). MCP has no
   registration tool. A client that wants a service listed must ask the
   operator.
2. **Registration is not verification.** A registered service is
   `providerVerification.status: 'registered'` — listed, not trusted.
   `verified` requires a TRUSTED verdict from `verifyAgent`. Nothing in
   this layer can produce `verified` on its own.
3. **Discovery never pays.** The registry builds the x402
   `PaymentRequirements` an agent reads *before* paying. It never verifies,
   settles, or constructs a transaction.

## Storage — why SQLite, why this file

**Chosen: `node:sqlite` (`DatabaseSync`), the same component the
facilitator already uses** (`services/facilitator/src/repository.ts`).
No new dependency, no native build, no new service to run.

| Option | Why not |
|---|---|
| Keep in-memory | The MVP's limitation: a restart forgets every registration. |
| JSON file | No atomicity, no constraints, no concurrent-writer safety. |
| A new database service (Postgres, etc.) | A deployment, a credential, and a dependency for a directory of a few dozen rows. Unjustified. |
| Reuse the facilitator's database file | Different concern, different schema, different owner. Mixing settlement state with a public directory couples two things that must evolve independently. |

**File:** `$AGENTTRUST_DISCOVERY_DB`, default
`/home/hatch/agenttrust-state/discovery.db` — the durable directory that
survives VM replacement, next to `facilitator.db`. The resource server and
the CLI open the same file. That default is specific to the reference
deployment environment; it is not a universal path. On any other host,
set `--db` or `$AGENTTRUST_DISCOVERY_DB` to a path that fits your
environment, and make sure the directory exists and is writable by the
process.

**Durability posture (copied from the facilitator):** WAL +
`synchronous=FULL`, `BEGIN IMMEDIATE` write transactions, a 5s busy
timeout, and 0600 file permissions (best-effort). The schema enforces the
invariants so the application cannot violate them by forgetting a check:
`services.id` is PRIMARY KEY (one row per service), `status` and
`verification_status` are CHECK-constrained to their closed value sets,
and `audit` is append-only.

**Two processes, one file.** The resource server (running as `agenttrust`)
reads the file; the operator CLI (running as root) writes it. When root
creates the file first, the store best-effort `chown`s it to the service
user (`agenttrust`, configurable) so the server can still read it. Root can
always write, regardless of ownership.

**What the store holds** (one row per service): id, name, description,
category, endpoint, provider token id / owner account / agent URI, network,
pricing (amount, payTo, optional timeout and description), status,
verification status / decision / checked-at / reason, registered-at. Plus
one `audit` row per operator action (time, actor, action, service, detail).

## Production provider verification

("Production verifier" is the code name — `createProductionVerifier` —
for the operator verifier that checks a real provider identity, as
opposed to a test stub. It does not imply a production deployment,
which is not authorized; everything here is Concordium Testnet.)

`src/discovery/verify.ts` — `createProductionVerifier()`. It contains no
verification logic of its own; it wires the pieces that already exist:

1. **Registry record:** `agent_of` on the hosted Concordium Agent
   Registry MCP (`src/registry/mcpClient.ts`), by the provider's CIS-8004
   token id.
2. **Identity verification:** `verifyAgent`
   (`src/verify/crossAgent.ts`) — the same function the MCP `trust.verify`
   tool and the `agenttrust verify` CLI already use. It fetches the
   provider's Agent Card from the registry's `agent_uri` over the pinned
   transport, recomputes SHA-256 locally over the exact response bytes,
   and compares hash, owner, status and contract references against the
   on-chain record.
3. **Decision mapping:** TRUSTED → `verified`, REJECTED → `rejected`,
   INCONCLUSIVE → `unverified`. Any error (registry unreachable, card
   fetch failing, malformed record) or any timeout is INCONCLUSIVE.

Invariants:

- **Only TRUSTED can produce `verified`.** There is no fallback, no
  "close enough", no upgrade path. A failed card fetch, a timed-out MCP
  call, a missing `agent_uri` — all are INCONCLUSIVE, never TRUSTED.
- **The card is fetched from the provider's own published `agent_uri`.**
  The adapter never substitutes a local copy of a card: that would be
  verifying a claim against evidence the provider did not publish.
- **The default transport is the pinned one** (`verifyAgent` with no
  `fetchImpl`). Callers that need a different transport (tests, a
  proxy-aware environment) inject it explicitly; the default never
  silently downgrades.
- **A total deadline** (default 30s) bounds the whole verification
  (registry lookup + card fetch + checks). A hung lookup is INCONCLUSIVE,
  not a hung operator.
- **No credential is stored or displayed.** Only public data: token ids,
  account addresses, card URLs, hashes.
- The checked-at time and the decision are stored with the service, so an
  agent can see *when* a provider was last verified, not just *whether*.

Token 1004, the Agent Card URI, the registry and the metadata hash are
never modified by this adapter. It only reads them.

## Operator registration procedure

The CLI is `agenttrust-discovery` (bin `dist/cli/discovery.js`, source
`src/cli/discovery.ts`). It reads and writes the persistent registry
database. `--db` overrides the database path for one invocation;
`$AGENTTRUST_DISCOVERY_DB` overrides it for the process; the default is
`/home/hatch/agenttrust-state/discovery.db`.

> **Warning — these are AgentTrust's own identity values, not universal
> defaults.** The example below uses CIS-8004 token ID `1004`, owner
> `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`, Agent URI
> `https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json`,
> and payment recipient `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`
> because it registers AgentTrust's own provider. **Do not copy them
> verbatim for your own provider.** An independent operator must replace
> all four with their own token ID, owner address, Agent URI, and payment
> recipient. Listing AgentTrust's identity is only appropriate if you are
> running the AgentTrust-operated provider yourself, with the
> corresponding authorization.

```bash
# 1. Register a service (validation is the same as the registry's).
agenttrust-discovery register \
  --name "Testnet Price Feed" \
  --description "Live CCD price ticks from Concordium Testnet." \
  --category data \
  --endpoint https://api.example.com/price \
  --token-id 1004 \
  --owner 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d \
  --agent-uri https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json \
  --amount 10 --pay-to 4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d \
  [--max-timeout 300] [--price-description "Per price-tick request"] \
  [--id svc_price-feed] [--actor alice]

# 2. Verify the provider (production verifier: registry MCP + verifyAgent).
agenttrust-discovery verify --id svc_price-feed

# 3. List / inspect / change status / audit.
agenttrust-discovery list [--status active|inactive|all] [--category data]
agenttrust-discovery show --id svc_price-feed
agenttrust-discovery deactivate --id svc_price-feed   # hides it from the default list
agenttrust-discovery activate --id svc_price-feed     # only if verified TRUSTED; refused otherwise
agenttrust-discovery audit [--id svc_price-feed]
```

**Duplicate ids.** Re-registering the same id with *identical* content is
an idempotent no-op (the existing service is returned, nothing is
rewritten). The same id with *different* content is a conflict error —
never a silent overwrite. A service's id never changes.

**Exit codes.** 0 = success. 1 = usage, validation, storage, or
unknown-service error. `verify` exits 0 whenever a verification result
was produced (TRUSTED, REJECTED, and INCONCLUSIVE are all outcomes, not
command failures); it exits 1 only when the command itself could not run.

**What the CLI does not do.** It does not sign, settle, broadcast, or
construct a transaction. It does not read, display, or store a wallet
secret. It does not change token 1004, the Agent Card, the registry, or
the metadata hash.

## First provider readiness

The first-provider service is defined in code
(`src/discovery/firstProvider.ts`: service id `svc_agenttrust_x402`,
provider token 1004, Testnet, 1 microCCD) with an operator onboarding
script (`scripts/onboard-agenttrust.mts`) that registers it as
inactive, verifies it, and activates it only on a TRUSTED verdict. The
resource server reads that service from the SQLite registry and uses
it only while it is discoverable (active and verified TRUSTED);
otherwise it falls back to environment-based payment requirements.
This document makes no claim about the current contents of any live
registry database or about a provider's current verification state:
activation still requires a fresh TRUSTED `verifyAgent` verdict, and
until that is established a service stays inactive and undiscoverable.
Concordium Testnet only; a production deployment is not authorized.

The checks below are a historical snapshot from 2026-11-12/15, kept to
explain why activation was not possible at that time. They do not
describe the current state.

**Historical status (2026-11-12): BLOCKED — no provider could be
activated yet.** The onboarding flow was complete, but there was no
real, publicly reachable x402 endpoint to list, and the one provider
identity that existed could not then be verified.

What was checked (live, 2026-11-12 ~19:57 WIB):

- **The resource server is loopback-only.** The only x402 endpoint in
  the repository binds `127.0.0.1:4590` (`/protected`). It is a real
  endpoint, but it is not publicly reachable, so an agent discovering it
  could not call it. Listing a loopback URL as a provider would be a
  placeholder, not a provider.
- **The Agent Card URL is down.** `https://api.sabokun.my.id/agenttrust/
  .well-known/agent-card.json` returns HTTP 502 consistently (three curl
  attempts and a Node fetch). The egress proxy works for the registry
  MCP health endpoint (an ordinary, non-pinned fetch, which returns
  200 through the same proxy), so the 502 is the origin, not the
  network. That says nothing about the pinned card fetch, which never
  uses proxy environment variables (see the update below).
- **The on-chain identity is real.** `agent_of` for token 1004 returns a
  live record: owner `4dWn8miA…`, agent URI as above, metadata hash
  `3f614404…`, status `Active`, registered 2026-11-04. The identity exists;
  its published card cannot currently be fetched.
- **Live verification of token 1004 returns INCONCLUSIVE.** The
  production verifier (registry MCP + `verifyAgent`, pinned transport)
  finds the agent (`agent_discovered: PASS`, `status_active: PASS`) but
  cannot retrieve the card (`card_retrieved: INCONCLUSIVE` — the pinned
  transport is blocked by the VM's direct-TCP interception, and the card
  host itself returns 502). The result is `unverified`, honestly, not
  `verified`.

**Update (2026-11-15):** the card host no longer returns 502 — a
proxy-resolved fetch returns HTTP 200 — but the pinned verifier still
cannot retrieve the card on this VM, so verification stays
INCONCLUSIVE. The pinned transport (`src/verify/crossAgent.ts`) never
reads or honours `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, or
`https_proxy`; by default it connects directly to the pinned
destination IP (DNS pinning with prohibited-address checks), and an
explicit proxy is available only through the `proxy` option as a
CONNECT tunnel to the pinned destination IP, never the hostname, with
TLS SNI and certificate verification still using the original
hostname. On this VM the local resolver can return a CGNAT address
(`198.18.218.137` for the card host) and the direct path can be
intercepted, so the pinned fetch cannot reach the real host here; an
explicit proxy does not fix it on this VM either (CONNECT succeeds
but the TLS handshake times out). Public verification needs a
resolver and network path that provide the real destination IP and
proper TLS connectivity. This is a limitation of this VM's network,
not of the verifier or of deployments in general.

**Concrete data that was still needed then to activate the first provider:**

1. A **publicly reachable x402 endpoint URL** (the resource server
   deployed behind a public host, or another provider's endpoint — not a
   loopback address, not `api.example.com`).
2. That endpoint's **price** (amount in microCCD) and **payTo** address.
3. The provider's **identity**: CIS-8004 token id, owner account, and
   Agent Card URL.
4. The **Agent Card host must be reachable by the pinned verifier**
   (reachable today via a proxy-resolved fetch, HTTP 200, but not by
   the pinned transport on this VM — see the update above), so
   `verifyAgent` can return TRUSTED and the provider can be listed as
   `verified` rather than `unverified`.

At that time the registry therefore stayed empty and no placeholder
service was registered. Whether any given deployment's registry now
holds the first-provider service, and in what verification state, is a
property of that deployment's database — check it with
`agenttrust-discovery show --id svc_agenttrust_x402` against that
database rather than assuming it from this document.

## Tests

`test/discovery-onboarding.test.mts` — 26 tests, fully offline
(the production verifier is exercised through injected stubs; the live
path is verified separately by the smoke test below).

- Persistence after restart (service, status both directions,
  verification state, audit log).
- Duplicate ids (identical → idempotent; conflicting → error; same rule
  after a restart; id validation).
- Production verifier: TRUSTED → verified; tampered card → REJECTED;
  card fetch 503 → INCONCLUSIVE; card fetch throwing → INCONCLUSIVE;
  registry lookup throwing → INCONCLUSIVE; hung lookup cut off by the
  deadline → INCONCLUSIVE; no `agentUri` can never become verified (even
  with a verifier that would return TRUSTED); owner mismatch → REJECTED.
- Storage failure: a database in a missing directory fails loudly at
  open; a read-only database file makes registration fail closed (no
  phantom service).
- Operator CLI (spawned as a subprocess against a temp database):
  register (always inactive) → list → show → activate refused
  (unverified, exit 1) → deactivate → audit; invalid registration
  rejected (exit 1, no service); unknown service / unknown command /
  missing database directory (exit 1). Activation after a TRUSTED
  verification is covered by the `onboard` command and by
  `test/provider-activation-policy.test.mts`.
- Unauthorized registration: POST and PUT to the Discovery API → 405 on
  the persistent registry (no service created); MCP exposes no
  service-registration tool.
- Regression: Discovery list/detail + `/protected` 402/200 on the
  persistent registry (including a restart in the middle), and the
  in-memory and persistent registries return the same Discovery view.

## Live smoke test (2026-11-12 ~19:58 WIB)

Operator CLI against a **temporary** database (deleted after; the
production database was not touched):

- `register` — service `svc_local-resource` created (endpoint the local
  resource server, `http://127.0.0.1:4590/protected`, labelled loopback /
  smoke-test-only), `providerVerification.status: 'registered'`,
  `paymentRequirements` present (amount 1, payTo the real recipient, no
  invented feePayer). **Note:** this smoke test ran before the activation
  policy change (2026-11-13); under the current policy a freshly
  registered service is `inactive` and has no `paymentRequirements`
  until it is verified TRUSTED and activated.
- `verify` — production verifier, live registry MCP: `unverified
  (INCONCLUSIVE)` — "verification evidence could not be established
  (unavailable: card or registry unavailable)". `checkedAt` stored.
  The provider is **not** marked verified.
- `show` — the verification state persisted.
- `audit` — two rows (register, verify), newest first, actor + detail.
- `list` from a second process — the service is there (persistence
  across processes). Database file mode 0600.

## Files

Created:

- `src/discovery/store.ts` — `ServiceStore` interface, in-memory store,
  `SqliteServiceStore` (`node:sqlite`), audit rows, file permissions +
  service-user ownership.
- `src/discovery/verify.ts` — the production verifier adapter
  (`verifyAgent` + registry MCP).
- `src/cli/discovery.ts` — the operator CLI (`agenttrust-discovery`).
- `test/discovery-onboarding.test.mts` — 26 tests.
- `docs/discovery-onboarding.md` — this document.

Changed:

- `src/discovery/registry.ts` — the registry now runs over a
  `ServiceStore` (default in-memory; pass a `SqliteServiceStore` for
  durability), supports explicit ids with idempotent duplicate handling,
  and writes an audit row per mutation (register / activate / deactivate /
  verify). The HTTP Discovery contract is unchanged; the discovery API suite
  (`test/discovery-api.test.mts`, 35 tests) covers it.
- `scripts/x402-resource-server.mts` — serves the persistent registry
  (`$AGENTTRUST_DISCOVERY_DB`, default
  `/home/hatch/agenttrust-state/discovery.db`) instead of an in-memory
  one, and closes it on shutdown.
- `package.json` — new bin `agenttrust-discovery`.

## What is NOT done (deliberately)

- **No standing claim about live registry contents.** See "First
  provider readiness" above: the first-provider definition and
  onboarding script exist, but a service is discoverable only while
  verified TRUSTED, and this document does not assert the contents or
  verification state of any live database.
- **No MCP registration tool.** The read-only MCP tools
  `discover_services` and `get_service_details` are implemented (see
  [discovery-mcp.md](discovery-mcp.md)); writing to the registry stays
  operator-side through the CLI.
- **No marketplace** — no listings, reviews, escrow, tokenomics, or
  staking.
- **No facilitator or signing change.** The payment flow is untouched;
  the regression tests prove it.
