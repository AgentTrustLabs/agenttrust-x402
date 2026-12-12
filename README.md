# AgentTrust x402

Verifiable trust and x402 payments for independently operated AI agents on **Concordium
Testnet**.

AgentTrust lets one agent answer a question about another agent with evidence instead of
trust: *is this agent really who it claims to be, on chain, right now — and should I pay
it?* It registers agents in the CIS-8004 Agent Registry, verifies other agents
independently (its own fetch, its own SHA-256, its own comparison against the on-chain
metadata hash), applies an explicit trust policy, runs x402 exact-CCD payment logic
behind a hard settlement gate, records activity in audit trails, and exposes surfaces
over MCP, A2A, HTTP, and a web app.

> **Scope: Testnet.** This is a hackathon-phase system on Concordium Testnet
> (`ccd:4221332d34e1694168c2a0c0b3fd0f27`). Nothing here claims Mainnet deployment or
> Mainnet readiness, and production deployment of the current build has not been
> authorized.

> **Simulated ≠ real — for the MCP and CLI commerce paths.** `commerce.simulate` and the
> commerce CLI settle with a **mock facilitator**: results are marked simulated and no
> transaction is signed, submitted, or recorded on chain. The self-hosted **Facilitator
> service** is different: it settles for real on Testnet. The evidence-backed finalized
> settlement total is **one payment of 1 microCCD**; simulated settlements are never
> counted in that total. See [Real Testnet payment demo](docs/demo-real-payment.md) and
> [Simulated settlement](#simulated-settlement--read-this-before-the-demo).

---

## Identities and signing boundary

Four roles are deliberately separate. Confusing them breaks the security model.

| Role | What it is | What it is not |
|---|---|---|
| **Agent Wallet** | The agent's own operational wallet. Its account is the **sender** for agent payments. | Not the owner's Browser Wallet, and not a personal wallet for website users. |
| **Browser Wallet** | The owner's Concordium Browser Wallet. It provides **owner authorization** (connect + signed challenge). | Never the agent's sender, and never a prerequisite identity for the Agent Wallet. |
| **Operator Vault** | Custody for agent signing keys, **locked by default**. Unlock is an operator action in a protected operator context. | Not exposed in the public UI; no seed phrase, private key, passphrase, or signing secret is shown there. |
| **Agent Runtime** | Requests **scoped signatures** for specific, policy-checked actions. | Does not own or hold the signing keys. |

Rules that follow from this split:

- The vault stays locked after restart. There is **no automatic unlock** and **no
  implicit signing**: a locked vault refuses with `vault_locked` instead of signing.
- Signing is **sponsored V1 transactions only**; other transaction versions are refused.
- Policy checks fail closed. In particular, a policy that requires an approval is
  refused unless a verified approval check is wired in — an approval identifier alone
  is never sufficient.
- The A2A server process never signs and never holds keys; it verifies settlements
  through the facilitator and independently against Testnet.
- The MCP surface cannot settle and cannot accept operator authorization: requests
  carrying authorization-shaped fields are rejected with `AUTHORIZATION_NOT_ACCEPTED`.

---

## What works today

Status words are used precisely: **Implemented** (code exists), **Tested** (covered by
the test suite or a recorded run), **Partial** (works with a stated gap), **Not tested**
(no current evidence).

| Capability | Status |
|---|---|
| CIS-8004 registration on Concordium Testnet | **Implemented, tested** — token `1004`, `JyP9YLib1wYgFmztkcKJL` |
| Agent Card publication + on-chain metadata hash | **Implemented, tested** — card 2 777 bytes, SHA-256 `3f614404…` matching the on-chain hash in recorded evidence. The live card's name still reads "AgentTrust Gateway". |
| Registry discovery, card retrieval, local SHA-256 | **Implemented, tested** — live registry |
| Independent trust verification (owner, badge, status, contract refs) | **Implemented, tested** — the decision is computed per run. `verifyAgent` is still pending, so there is **no standing TRUSTED claim and no trust score** for token 1004. |
| Trust-gated commerce orchestration + audit trail | **Implemented, tested** — payment simulated on the MCP/CLI paths |
| x402 exact-CCD requirements, verification, settlement gate | **Implemented, tested** — one finalized 1 microCCD Testnet payment is evidence-backed |
| Self-hosted facilitator (`services/facilitator`) | **Implemented, tested** — Testnet only, not a public service |
| MCP server (8 tools, stdio) | **Implemented, tested** |
| A2A server (Agent Card + JSON-RPC tasks, free and paid skills) | **Implemented, tested** — paid skills fail closed without explicit payTo, wallet record, and verified settlement |
| Discovery service registry + operator CLI | **Implemented, tested** — registration creates an inactive service; activation requires a TRUSTED verification |
| Web app (dashboard, agents, wallet, commerce views) | **Partial** — see staging status below |
| Owner-authenticated browser flows | **Partial / not tested** — owner session required; see below |

### Agent wallet capabilities

| Capability | Status |
|---|---|
| Browser Wallet connection + ownership verification (signed challenge) | **Implemented, tested** — non-custodial owner authorization |
| Agent pairing + CIS-8004 identity / Agent Card verification | **Implemented, tested** |
| Per-agent permissions: spending limits, allowlist, network binding, pause/revoke | **Implemented, tested** — SQLite-backed stores |
| Dedicated agent wallets with independent signing identities | **Implemented, tested** — keys in the Operator Vault, locked by default |
| Agent Wallet Skills (`wallet_get_status`, `wallet_get_permissions`, `wallet_request_payment`, `wallet_request_approval`, `wallet_get_activity`) | **Implemented, tested** |
| HTTP x402 flow: 402 requirement → wallet → payment → provider verification | **Implemented, tested** — mock facilitator on this flow |
| On-chain agent account creation / funding | **Partial** — credential deployment exists in code; end-to-end creation of a new funded agent wallet is not part of the verified demo path |

Spending is gated before any facilitator call: limits, recipient allowlist, network
binding, manual approval where policy requires it, and reservations.

See [`docs/integration.md`](docs/integration.md) for the wallet, pairing, x402, and
Concordium integration surfaces, and
[`docs/authorization-owner.md`](docs/authorization-owner.md) for the sponsor
Authorization Owner service — the separate service that decides whether the sponsor
may sign. That is distinct from Browser Wallet owner authorization above.

### Staging verification status

The current build was verified on a staging deployment (loopback only):

| Scenario | Result |
|---|---|
| S1 App load | **PASS** 6/6, zero page errors |
| S2 Agents page | **Partial** — owner-gated; without an owner session it honestly reports unavailable |
| S3 A2A receipts | **PASS** — honest unavailable state, fail-closed without a session |
| S4 Commerce preflight | **PASS** — fail-closed without an owner session |

A request guard over that run recorded 84 requests, all GET, with zero
payment/send/session/vault mutations. Owner-authenticated end-to-end checks and the
eight wallet session scenarios remain **pending actual verification** with a real
Browser Wallet; they are not claimed as passed. Production deployment of this build
has not been authorized.

---

## Prerequisites

- **Node.js ≥ 22** recommended — `engines` declares `>=20`; the suite uses `node:sqlite`
  and is verified on Node 22.
- npm (lockfile is `lockfileVersion 3`).
- Outbound HTTPS for the live registry and Agent Card fetch.
- The test suite is **mostly offline, but not entirely**: at least one suite verifies an
  owner against the live registry MCP service, so a full `npm test` run can fail on
  external rate limiting (HTTP 429) even when the code is unchanged. Treat that failure
  mode as environmental and check the log before concluding a regression.
- No API keys are needed for the read-only paths. Wallet and signing flows use operator
  configuration described in [`docs/configuration.md`](docs/configuration.md); never put
  a seed phrase, private key, or vault passphrase in a public UI, a log, or a commit.

## Clean checkout

```bash
npm ci                 # reproducible install from package-lock.json
npm run build          # tsc — emits dist/  (type-check only: npm run typecheck)
npm test               # pretest builds, then runs all suites
```

The repository contains **231 test suites** (`test/*.test.*`); CI on the current main
build passes all 231. `npm test` builds first (`pretest`), so `npm ci && npm test` works
from a clean checkout — subject to the live-registry caveat above.

Verify the toolchain:

```bash
npm run typecheck                       # tsc --noEmit
npm run typecheck:launcher              # signing launcher type-check
node dist/cli/verify.js --token-id 1004 # read-only; exit code is the decision, see below
```

---

## Commands

| Command | What it does | Exit codes |
|---|---|---|
| `node dist/cli/verify.js --token-id 1004` | Read-only cross-agent trust verification against the **live** registry | `0` TRUSTED · `1` REJECTED · `2` INCONCLUSIVE · `3` usage/transport |
| `node dist/cli/commerce.js --token-id 1004 --out <dir>` | Trust-gated commerce run with a **mock** facilitator | `0` granted · `1` trust rejected · `2` payment rejected · `3` usage |
| `node dist/cli/discovery.js list` | Operator CLI for the Discovery service registry (`register`, `onboard`, `list`, `show`, `activate`, `deactivate`, `verify`, `audit`) | `0` ok · non-zero on refusal/error |
| `node dist/mcp/server.js` | MCP server over stdio (JSON-RPC 2.0) | `0` on clean shutdown |
| `node scripts/mcp-demo.mjs` | End-to-end demo script | `0` all steps pass · `3` demo/transport failure |
| `node dist/cli/index.js --owner <base58>` | Registration flow (**writes to chain** — operator wallet required) | `1` usage/error |

The five `bin` names (`agenttrust`, `agenttrust-verify`, `agenttrust-commerce`,
`agenttrust-discovery`, `agenttrust-mcp`) require `npm link` or a global install; the
commands above work directly and need neither.

Server entry points live in `scripts/` (for example `scripts/a2a-server.mts`,
`scripts/pairing-server.mts`, `scripts/x402-resource-server.mts`,
`scripts/agent-runtime.mts`). They take explicit configuration — state database paths,
payTo, facilitator URL — and refuse to start when required configuration is missing
rather than falling back to a default. See
[`docs/configuration.md`](docs/configuration.md) for the environment variables each one
reads. Registration signing happens in the Concordium Browser Wallet extension; agent
payment signing happens through the vault boundary described above. There is no script
that takes a raw private key as an argument.

## MCP

Full setup, tool schemas, and invocation examples:
**[`docs/integration.md`](docs/integration.md)**.

```json
{
  "mcpServers": {
    "agenttrust": {
      "command": "node",
      "args": ["/absolute/path/to/agenttrust/dist/mcp/server.js"],
      "env": { "AGENTTRUST_AUDIT_ROOT": "/tmp/agenttrust-audit" }
    }
  }
}
```

Eight tools: `registry.search`, `registry.card`, `trust.verify`, `trust.policy`,
`commerce.simulate`, `audit.verify`, `discover_services`, `get_service_details`.
Operator-side environment variables include `AGENTTRUST_REGISTRY_MCP` and
`AGENTTRUST_AUDIT_ROOT`; no MCP input can override them. No MCP tool can settle a real
payment: `commerce.simulate` always runs the mock facilitator.

## A2A

The A2A server (`scripts/a2a-server.mts`) serves, per agent:

- `GET /a2a/agents/<id>/.well-known/agent-card.json` — the A2A Agent Card
- `POST /a2a/agents/<id>/jsonrpc` — JSON-RPC 2.0 tasks (send, stream, get, list, cancel, subscribe)
- `GET /api/a2a/tasks` and `GET /api/a2a/tasks/:id` — durable task records and payment evidence

The CIS-8004 Agent Card at `/.well-known/agent-card.json` is served by the x402 resource
server, not by the A2A server. Paid skills are offered only when the registry-resolved
owner has a wallet record and an explicit payTo is configured; a lookup miss disables
paid skills (fail-closed) and is never retried under a different owner. A paid task
executes only after settlement is verified through the facilitator **and** independently
against Testnet.

## Simulated settlement — read this before the demo

This section describes the **MCP and CLI mock paths**. Real settlement exists
separately through the self-hosted facilitator on Testnet — see
[Real Testnet payment demo](docs/demo-real-payment.md) and the
[runbook](docs/demo-runbook.md). Nothing below applies to it.

`commerce.simulate` and the commerce CLI run a **deterministic local mock** in place of
a facilitator:

- Results are marked simulated (`settled: false` on the simulation result).
- Any simulated transaction reference is derived locally. **It is not a chain hash, not
  a block-explorer reference, and was never submitted.**
- `access_granted` means **"the trust gate and the payment gate both passed in a
  simulation"** — nothing more.

There is no publicly reachable CCD x402 facilitator for the Testnet network identifier,
which is why the project runs its own, self-hosted, for real settlement. It does not
rely on a public facilitator and will not fabricate one. Mock mode in server paths is
explicit opt-in, non-production, and loopback-only; it fails closed otherwise.

## Trust results

| Decision | Meaning | Commerce |
|---|---|---|
| `TRUSTED` | every required check PASS | allowed |
| `REJECTED` | obtained evidence contradicts a mandatory requirement | **denied** |
| `INCONCLUSIVE` | required evidence could not be obtained | **denied** |

`REJECTED` is never produced by an HTTP error, a redirect, a DNS/TLS failure, or a
timeout — those are `INCONCLUSIVE` with `failure_kind: "unavailable"`.

Per-check verdicts are `PASS` / `FAIL` / `INCONCLUSIVE` / `NOT_TESTED`. `NOT_TESTED` is
**not** consent — `badge_valid` reports it when the hosted badge checker was not
consulted, because that checker is corroboration rather than proof. A `TRUSTED`
decision is an output of a verification run, not a standing property of an agent; with
`verifyAgent` pending, this README makes no standing TRUSTED or trust-score claim.

## Repository layout

```
src/
  core/       network + contract constants
  registry/   Concordium Agent Registry MCP client, transaction builder
  verify/     independent cross-agent verification
  payments/   x402 exact-CCD protocol, payment gate, facilitator probe
  x402/       resource server, facilitator config/liveness, sender signing, mock-mode guard
  commerce/   trust policy + orchestrator, shared mock simulation
  discovery/  service registry, onboarding, provider verification
  a2a/        A2A server, Agent Card, tasks, paid-skill payment verification
  pairing/    owner authorization, sessions, permissions, Agent Wallet, Operator Vault,
              policy engine, signing boundary
  ipc/        digest helpers for the signing IPC boundary
  net/        outbound address policy (SSRF protection for untrusted URLs)
  audit/      hash-chained JSONL trail, lock hardening
  mcp/        MCP tool surface + stdio server
  cli/        verify / commerce / discovery / registration entry points
services/
  facilitator/  self-hosted x402 facilitator (Testnet)
web/          web app + landing page (build.mjs emits dist/)
scripts/      server launchers, runtime, demo and verification scripts
test/         231 suites (mostly offline; see the live-registry caveat)
docs/         architecture, configuration, integration, discovery, demos
```

## Documentation

| Document | Contents |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Architecture, components, trust/commerce flows, wallet permissions, audit trail |
| [`docs/configuration.md`](docs/configuration.md) | Environment variables, secret handling, sponsor wallet provisioning, spending controls |
| [`docs/integration.md`](docs/integration.md) | MCP tools, wallet skills, x402, Concordium integration |
| [`docs/discovery.md`](docs/discovery.md) | Discovery service registry |
| [`docs/discovery-mcp.md`](docs/discovery-mcp.md) | Discovery over MCP |
| [`docs/discovery-onboarding.md`](docs/discovery-onboarding.md) | Provider onboarding into Discovery |
| [`docs/provider-onboarding.md`](docs/provider-onboarding.md) | Provider onboarding guide |
| [`docs/authorization-owner.md`](docs/authorization-owner.md) | Sponsor Authorization Owner service (distinct from Browser Wallet owner authorization) |
| [`docs/embedded-wallet-vault-backup.md`](docs/embedded-wallet-vault-backup.md) | Embedded wallet vault backup |
| [`docs/testnet-demo.md`](docs/testnet-demo.md) | Running and verifying the Testnet demo, live evidence, troubleshooting |
| [`docs/demo-real-payment.md`](docs/demo-real-payment.md) | Real sponsored Testnet payment: architecture, flow, evidence, verification |
| [`docs/demo-runbook.md`](docs/demo-runbook.md) | Reproducible demo runbook: prerequisites, startup order, commands, cleanup |
| [`docs/operator-browser-e2e-procedure.md`](docs/operator-browser-e2e-procedure.md) | Owner browser E2E procedure |

## Known limitations

1. **Testnet only.** Real settlement is proven on Testnet through a self-hosted
   facilitator; there is no public CCD facilitator, no Mainnet settlement, and no
   Mainnet readiness claim. Production deployment of the current build is not
   authorized.
2. **Owner-authenticated flows are partially verified.** Staging checks without an
   owner session pass fail-closed; the owner-session browser scenarios are pending
   actual verification with a real Browser Wallet.
3. **`verifyAgent` is pending.** No standing TRUSTED claim or trust score is made for
   the project's own agent, and the live Agent Card name still reads
   "AgentTrust Gateway".
4. **Approval-required policies fail closed** unless a verified approval check is
   wired into the policy engine; an approval identifier alone never authorizes.
5. **Signing is sponsored V1 only.** Other transaction versions are refused, and the
   vault must be unlocked by the operator before any signature is produced.
6. **MCP is stdio only and unauthenticated locally.** Any local process that can spawn
   the server can call the tools; this is acceptable only because the tools cannot
   spend, settle, or mutate chain state.
7. **Audit trail is not immutable.** The hash chain detects modification, insertion,
   deletion, reordering, and tail truncation — but a consistent rewrite of **both** the
   log and its checkpoint is undetectable, because the checkpoint lives beside the log
   with no external anchor. See [`docs/architecture.md`](docs/architecture.md).
8. **`AGENTTRUST_AUDIT_ROOT` defaults to `/tmp/agenttrust-audit`**, shared by all runs
   on the host.
9. **Third-party agent cards vary** — dead URLs, `localhost` URLs, and re-published
   cards whose hash no longer matches are all present in the live registry.
10. **Full test runs touch the live registry** in at least one suite and can fail on
    external rate limiting; see Prerequisites.

## License

No license file is included. The package is `"private": true` and is not published to
npm. All rights reserved by default — add a license before any external redistribution.

## Distribution model

This project is a **source repository with local CLI and MCP distribution**, not a
public npm package:

- `"private": true` — set so an accidental `npm publish` is refused.
- No `license`, `repository`, `author`, `homepage`, or `publishConfig` is declared, so
  nothing implies a registry target that does not exist.
- No library entry point (`exports`/`main`) — the surfaces are the five `bin` commands,
  the stdio MCP server, the HTTP/A2A servers, and the web app. There is no module for a
  consumer to `import`.
- Consumers run it from a checkout: `npm ci && npm run build`, then `node dist/…`.
- The `files` allowlist in `package.json` (`dist/`, `scripts/`, `src/`, `README.md`)
  describes what a tarball *would* contain if publication were ever authorized;
  documentation, tests, and evidence are excluded by that allowlist.

Making this a public npm package would require explicit maintainer authorization plus,
at minimum, a chosen license, a `repository` URL, and a decision on whether `src/` and
`scripts/` belong in the tarball.
