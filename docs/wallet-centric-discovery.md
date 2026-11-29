# Wallet-centric multi-agent discovery for AgentTrust — design (Phase 2)

Status: design accepted as the build spec for Phases 3–5. Phase 1 (architecture
audit) is the input; its verified findings are restated here only where the
design depends on them.

## 1. Problem (Phase 1 root cause, restated in one paragraph)

`loadAgentsPage` in `web/prototype-v5-6.html` only lists pairing-provisioned
wallets in session-active mode. The owner-authorized branch returns early
("wallet listing requires a provider session") and never fetches anything;
`ownerProvisionEligibility` needs a typed-in numeric agent ID plus
`/api/config` with `ok:true` and `ownerPrimaryAccount`, which the staging stub
never served; and the page contains no enumeration call anywhere. So a
connected wallet with agents in the registry sees nothing.

## 2. Sources that actually exist (verified 2026-11-29)

| # | Source | What it returns | Role in discovery |
|---|--------|-----------------|-------------------|
| S1 | Agent Registry indexer REST `GET https://agent-registry-indexer.concordium.com/agents?network=<testnet\|mainnet>&owner=<account>&limit=500` | The account's agents: `token_id`, `owner_account`, `agent_uri`, `metadata_hash_hex`, `agent_wallet`, `status`, `registered_at`, `last_event_block` | **Enumeration.** Owner `3o2g…` → only 1500; owner `4dWn…` → only 1004; unfiltered total testnet 1562. |
| S2 | Registry badge-check REST `GET https://agent-registry-mcp.concordium.com/v1/badge-check/<token_address>` | 14 checks + `badge_valid` + on-chain `owner_account`/`status`/`metadata_hash_hex` in one call | **Per-token verification.** 1500: `card_sha256 1502a11c…` matches the indexer's `metadata_hash_hex`. The token address is NOT in the indexer record: it is resolved from the agent's own published Agent Card, whose Concordium badge extension carries `params.tokenAddress` as `ccd:<genesis>/cis-2:<token_address>` (verified live for 1004). A card without the badge extension yields no token address, so that token stays `unverified` — honestly, never guessed. |
| S3 | Pairing `GET /api/owner/authorization?walletAddress=<account>&agentId=<id>` | `{ok, authorized}` per (account, agent) | **Authorization.** One active row per (agent, network) regardless of wallet. |
| S4 | `services/facilitator/src/identity/roleBinding.ts:36-62` | Operator for 1004/1500 only (both `3o2g…`); `UNBINDABLE = [3dX7… (old payTo), 3whd… (sponsor)]` | **Operator.** Every other token classifies operator as UNKNOWN, honestly, never inferred. |
| S5 | Pairing `GET /api/wallets?owner=` (session-gated, 401 without session) | Provisioned agent wallets | **Secondary listing only.** Never a precondition for displaying discovery results. |

NOT sources: CIS-2 `balanceOf` cannot enumerate (needs token IDs first);
gRPC `getAccountInfo` does not list CIS-2 balances; CCDScan has no verified
public token-balance API (probed endpoints 404/empty); the CIS-8004 contract
source is not in the repo.

Transport (verified 2026-11-29): the indexer and badge-check both return
`access-control-allow-origin: *`, so the browser can call them directly.
The staging proxy `/api/discovery` is still the primary path (single
same-origin call, no CORS dependency, authorization enrichment server-side);
browser-direct indexer is the fallback when the proxy fails, labelled
partial. No mock/fake data anywhere; a 404 is never answered with a mock.

## 3. Scope (honest)

All agents registered in the official CIS-8004 contract (`<12802,0>`,
CIS-8 `<12801,0>`) on the selected network — a superset of AgentTrust agents
(1004/1500 are 2 of 1562 testnet) but NOT "all Concordium agents": other
contracts, other standards, and unregistered agents are excluded. Never claim
global discovery.

## 4. Discovery flow (wallet-centric)

```
connect wallet ──► active account + network (official wallet API)
  ──► validate account (base58) + network (testnet|mainnet only)
  ──► GET /api/discovery?owner=<account>&network=<network>   [primary: staging proxy]
        │  proxy: indexer (S1) → card per token (name + token address from
        │         its badge extension) → badge-check per token (S2) →
        │         authorization per token (S3)
        │  on proxy failure: browser-direct indexer (S1) → card (S2 addr) →
        │         badge-check (S2) → /api/owner/authorization (S3)
  ──► merge registry + badge-check records, dedupe by (network, tokenId)
  ──► classify each agent (separate fields, never conflated)
  ──► render all results with status; refresh / relogin / account-change re-runs discovery
```

No signature for discovery (read-only). No private keys or signatures in
browser storage. Discovery results live in memory only (no localStorage);
a 30 s in-memory cache bounds repeat calls, same as the registry cache.
Card fetches go only to public https URLs: a registry `agent_uri` pointing
at a loopback/private host or plain http is never fetched (the token stays
`unverified`) — discovery must not become a server-side request forgery
via agent-supplied registry data.

## 5. Response contract (shared by all three implementations)

`GET /api/discovery?owner=<account>&network=testnet` →

```json
{
  "ok": true,
  "network": "testnet",
  "caip2": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "owner": "3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf",
  "agents": [{
    "tokenId": 1500,
    "tokenAddress": "JyP9Y3DNsuL1NMnVnq4JE",
    "ownerAccount": "3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf",
    "operatorAccount": "3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf",
    "operatorKnown": true,
    "agentUri": "https://api.sabokun.my.id/agenttrust/.well-known/agent-card-b.json",
    "agentWallet": "4jaNVVejGDeKv9N5zTks1Xt64o2jbt1ZPBEamNiajuhjT5xXHe",
    "status": "Active",
    "metadataHashHex": "1502a11c…",
    "registeredAt": "2026-11-25T05:12:01.593+00:00",
    "lastEventBlock": 51265467,
    "sources": ["registry-indexer", "badge-check"],
    "verification": "verified",
    "badgeValid": true,
    "relationship": {
      "isOwner": true,
      "isOperator": true,
      "authorization": "authorized"
    }
  }],
  "badgeOnly": [],
  "partial": false,
  "unavailable": [],
  "authorizationEnriched": true,
  "discoveredAt": "2026-11-29T…Z"
}
```

Phase 5 (2026-11-29) contract changes:

- `agents` is the OWNER-INDEXED list only: a row is included only when the
  indexer listed it for the queried owner. `badgeOnly` carries badge-check
  rows for tokens the indexer never listed for this owner (R-L06) — shown
  separately in the UI, never silently dropped, never presented as
  owner-indexed.
- `hasBadgeExtension` per agent (R-M02): `true` when the agent's own card
  carries a badge extension with a token address, `false` when the card was
  fetched and has none (verification is then structurally impossible for
  that agent — the UI says so in one line), `null` when the card could not
  be read. The card chip is neutral `ENUMERATED`, never badge-live
  `DISCOVERED`.
- `authorizationEnriched` (R-M03) is true only when at least one per-agent
  authorization check actually resolved (`authorized`/`not_authorized`).
  A supplied-but-failing checker, or no checker at all, yields `false`.
- Per-token work (card fetches, badge-checks, authorization checks) runs
  with bounded parallelism (10 in flight, R-M01) instead of sequentially.
  The pairing-server route and the staging aggregator bound a run at 13 s
  overall (the browser allows 15 s for `/api/discovery`): past the bound
  no new per-token work starts and the run returns the partial results
  gathered so far with `overall-timeout` in `unavailable`, instead of
  failing the whole run.

Per-agent classification — separate fields, never conflated:

| Field | Values | Meaning |
|---|---|---|
| `ownerAccount` | account string | On-chain owner from the registry record (`owner_account`). |
| `relationship.isOwner` | boolean | `ownerAccount === connected account`. |
| `operatorAccount` / `operatorKnown` | account / `null` + boolean | From the role table (S4). `null` + `false` = UNKNOWN, never inferred. |
| `relationship.isOperator` | boolean | `operatorKnown && operatorAccount === connected account`. |
| `relationship.authorization` | `authorized` \| `not_authorized` \| `pending` \| `unknown` \| `unavailable` | From S3. `pending` only if the server reports it (`authorized: "pending"` / `status: "pending"`); the live pairing server reports only true/false today, so `pending` is a reserved, classifier-tested value, not a live state. `unknown` = no authorization source was consulted. `unavailable` = the authorization call failed. |
| `verification` / `badgeValid` | `verified` \| `rejected` \| `unverified` | From S2: `badge_valid` true + `hash_matches_on_chain` → `verified`; `badge_valid` false → `rejected`; fetch fail / non-200 → `unverified` (that token only, page stays partial). |
| `hasBadgeExtension` | `true` \| `false` \| `null` | From the agent's own card (R-M02): `true` = badge extension present, `false` = card fetched and has none (verification structurally impossible), `null` = card unread. |
| `badgeOnly` | array of agent records | Badge-only rows (R-L06): verified by badge, never listed by the indexer for this owner. Same record shape as `agents`; excluded from the owner-indexed list. |

A discovered agent with no ownership/authorization relationship is still
shown, with its honest status. Discovery never grants authorization, never
treats a discovered agent as owned, and never requires pairing to display.

Merge/dedupe: key `(network, tokenId)`. Badge-check wins for
owner/status/metadata hash (it re-reads on-chain); the indexer wins for
`registeredAt` / `lastEventBlock` / `agentWallet`; `sources` is the union.
Pagination overlap collapses to one record.

Network mismatch: the wallet's network comes from the official wallet API
(CAIP-2). Both CAIP-2 ids are pinned (Testnet
`ccd:4221332d34e1694168c2a0c0b3fd0f27`, Mainnet
`ccd:9dd9ca4d19e9393877d2c44b70f89acb`, from
`src/pairing/walletSession.ts` `GENESIS_TO_CAIP2`); anything else →
discovery unavailable with reason `network_unsupported`, and the testnet
indexer is never queried as if it were the wallet's network. Live mainnet
is still NOT TESTED — no mainnet wallet is in scope.

Bounds: indexer `limit=500` with offset pagination; badge-check is capped at
20 tokens per discovery run (rest stay `unverified`, page flagged partial
with `truncated: true`); per-call timeout 10 s (badge-check 8 s). Per-token
phases run with bounded parallelism (10 in flight); the server route and
the staging aggregator apply a 13 s overall bound (see above). On account
change the page clears discovery results on every route (grid, status,
failure panel, cache) and re-runs only on `#/agents` (R-M04); a failed run
renders the failure state, never the empty state (R-M10).

## 6. Before / after architecture

BEFORE (staging, as audited):

```
Browser ──► staging site-server :8877
  ├─ /identity/* ──────────────► mock facilitator 127.0.0.1:8797
  ├─ GET /api/config ──────────► STATIC STUB {network, defaultAgentId:1500}
  │                              (no ok, no ownerPrimaryAccount → fetchPairingConfig throws)
  └─ (no /api/owner/*, /api/wallets, /api/services, no enumeration)
My Agents: agentPageAccess → owner-authorized branch returns early.
  "wallet listing requires a provider session." No discovery call exists.
```

AFTER (this job):

```
Browser ──► staging site-server :8877 (same origin, no CORS, no public exposure
  │         of loopback services; allowlisted loopback targets only)
  ├─ /identity/* ──────────────► mock facilitator 127.0.0.1:8797   [unchanged]
  ├─ GET /api/config ──────────► pairing 127.0.0.1:4518 (real config)
  ├─ /api/owner/authorization ─► pairing 127.0.0.1:4518
  ├─ /api/wallets ─────────────► pairing 127.0.0.1:4518 (session still required; 401 honest)
  ├─ /api/services ────────────► resource 127.0.0.1:4590
  └─ GET /api/discovery ───────► AGGREGATE in site-server:
                                 indexer (S1) + badge-check (S2) + pairing auth (S3)
                                 no pairing session required; 502 JSON on upstream failure
My Agents: wallet connect ──► discovery runs automatically ──► every agent
  rendered with OWNER / OPERATOR / AUTHORIZED as separate fields.
  Pairing/wallet listing stays a separate, session-gated section below.
  ownerProvisionEligibility still gates only the provisioning ACTION.
Repo (worktree pairing server): GET /api/discovery implemented with the same
  contract, with authorization enrichment sourced in-process from its own
  owner-authorization store (Phase 4 G1) — `authorizationEnriched` is true
  only when at least one per-agent check resolved. NOT live: the deployed
  pairing server runs a different tree; the repo route needs reconciliation
  before production. See §8.
```

## 7. Files

| File | Change |
|---|---|
| `web/discovery.mjs` (new) | Browser reference implementation: indexer + badge-check fetch, merge/dedupe, classification, `discoverAgents`. Pure, fetch-injected, no DOM. |
| `web/api-routing.mjs` | Add `['/api/discovery', 'pairing']` to `ROUTE_OWNERSHIP`. |
| `web/prototype-v5-6.html` | Import `discovery.mjs`; new discovery section on My Agents (`#agents-discovery-grid`, refresh button, status line); `loadAgentsPage` runs discovery for any connected wallet; provisioning gate untouched for the action; wallet listing stays session-gated below discovery. |
| `web/build.mjs` | Copy `discovery.mjs` to `dist/`. |
| `src/discovery/walletDiscovery.ts` (new) | Server-side implementation of the same contract for the pairing-server route. |
| `src/pairing/server.ts` | `GET /api/discovery` (read-only, no session, validated `owner` + `network`, injected fetch). |
| `test/fixtures/wallet-discovery-fixtures.mjs` (new) | Shared canonical fixtures (indexer + badge-check payloads for 1004/1500/9999, zero-agent, duplicate, unknown-agent) used by both suites so the two implementations are contract-tested against identical inputs. |
| `test/wallet-discovery.test.mjs` (new) | Unit suite for `web/discovery.mjs`: the 16-case matrix at unit level. |
| `test/wallet-discovery-server.test.mts` (new) | Route suite for the pairing-server `GET /api/discovery` (real HTTP on loopback, injected fetch). |
| `docs/wallet-centric-discovery.md` (this file) | Design + diagrams + limitations + physical test steps. |
| `site-server.mjs` (staging-only, outside the repo) | Real `/api/config`, `/api/owner/authorization`, `/api/wallets`, `/api/services` proxies + `/api/discovery` aggregation. |

## 8. Known divergence / blockers (not fixed in this job)

1. The live pairing server on 4518 runs a DIFFERENT tree
   (`/home/ubuntu/agenttrust-muse-handoff-2026-11-23/agenttrust-sol-v3-impl-2026-11-23/agenttrust-sol-v3-impl`).
   The worktree's `src/pairing/server.ts` has zero occurrences of
   `owner/authorization` / `ownerPrimaryAccount`; the deployed tree has them.
   Any pairing-server change landed only in `feature/identity-path-s` will
   NOT reach the live server. Do not modify the deployed tree (another
   worktree with dirty state). The repo `GET /api/discovery` needs
   reconciliation before production.
2. The deployed tree's `src/core/walletRoles.ts:17` sets
   `OWNER_PRIMARY_WALLET = '3dX7…'` (old payTo, never an owner); the live
   server is only correct because env `AGENTTRUST_OWNER_PRIMARY_ACCOUNT`
   overrides it to `3o2g…`. Fixing that constant is an authorization-behavior
   change needing user approval — NOT done here, recorded as a blocker.
3. `pending` authorization is not observable from the live pairing server
   today (see §5). The classifier and UI support it; no live evidence for it
   is claimed.

## 9. Guardrails (carried from the task)

No change to Agent Card #1004; no change to token 1004/1500; no change to
payTo, facilitator, sponsor, signing authority, payment path, or grant; no
automatic authorization on wallet connect; no signature for read-only
discovery; no private keys/signatures in browser storage; pairing stays
required for session operations; Path V and the Owner pre-consume gate
untouched; no Testnet transactions; no production deploy; no push, PR, or
merge; no reset/stash/clean/checkout/branch-switch; other worktrees and
uncommitted changes undisturbed.

## 10. Physical wallet test (user's test, exact steps)

1. Open `http://168.110.220.227:8877/app.html#/agents` in desktop Chrome with
   the Concordium Browser Wallet extension, Testnet selected.
2. Connect the wallet holding `3o2g…` (owner of 1500, operator of 1004/1500).
   Expected, with NO signature prompt: discovery runs automatically; agent
   1500 shows OWNER + OPERATOR + AUTHORIZED (or NOT AUTHORIZED per the live
   server row); agent 1004 is NOT listed for this account (its on-chain
   owner is `4dWn…` — the indexer returns only the connected account's
   agents). The provisioning panel stays gated until authorization confirms.
3. Switch the extension to the `4dWn…` account (or reconnect). Expected:
   re-discovery runs automatically; agent 1004 shows OWNER, OPERATOR
   `3o2g…` (known from the role table, but not the connected account, so
   `isOperator: false`) and authorization per the live
   server row for (`4dWn…`, 1004) = NOT AUTHORIZED.
4. Press the discovery Refresh button. Expected: results re-fetch, no
   signature prompt, same agents.
5. Disconnect. Expected: discovery section shows "wallet not connected", no
   stale agents.

## 11. Live evidence (2026-11-29, captured 04:42 UTC)

Full payloads: `evidence/wallet-discovery-live-2026-11-29.json`.

- Indexer testnet total: 1562 agents.
- Staging `GET /api/discovery?owner=3o2g…`: 1 agent — 1500, verified,
  `badge_valid` true, `card_sha256 1502a11c…` == indexer
  `metadata_hash_hex`, name "AgentTrust A2A Text Utility Agent",
  OWNER + OPERATOR + AUTHORIZED, `partial: false`.
- Staging `GET /api/discovery?owner=4dWn…`: 1 agent — 1004, verified,
  `card_sha256 3f614404…`, name "AgentTrust Gateway", OWNER,
  operator `3o2g…` (`isOperator: false`), NOT AUTHORIZED, `partial: false`.
- Browser-direct module (`web/discovery.mjs`, real fetch): same two results,
  `partial: false`.
- Repo pairing-server route (`GET /api/discovery`, worktree code, scratch
  port): same two agents verified, `authorizationEnriched: false`,
  authorization `unknown` — as designed; NOT live on the deployed server.
- Third-party owner `3dt3…` (32 agents, cards 404): all `unverified`,
  operator UNKNOWN, `partial: true`,
  `unavailable: ["badge-check", "card", "badge-check-limit"]` — honest
  partial labelling, no allowlist (tokens 0–890 discovered).
- Staging `GET /api/config`: real config (`ok: true`, `defaultAgentId`
  1004, `ownerPrimaryAccount 3o2g…`).
- `GET /api/wallets` without session: 401 `missing_authorization` (correct).
- `GET /api/services`: `svc_agenttrust_x402`.
- Path S `POST /identity/challenge` 200 for (3o2g…, 1500, token-owner) and
  (4dWn…, 1004, token-owner).
- Production probe unchanged: 200, 33,106 B, SHA-256
  `cdeec3d5fb1cfbd67a40fc6814f4226ee947a18d449102fe3f3cbe3fcc17f522`.
