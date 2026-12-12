# AgentTrust x402 — Architecture

AgentTrust x402 is a verifiable trust and payment layer for independently operated AI agents on the
Concordium blockchain. This document describes the system architecture and workflows.
Scope is Concordium Testnet only: there is no Mainnet settlement or Mainnet
readiness claim, and production deployment of the current build has not been
authorized.

## Overview

AgentTrust answers one question with evidence: *is this agent really who it claims to be, on
chain, right now — and should I pay it?*

It registers an agent in the CIS-8004 Agent Registry, verifies other agents **independently**
(its own `fetch`, its own SHA-256, its own comparison against the on-chain metadata hash),
applies an explicit trust policy, runs x402 exact-CCD payment logic behind a hard settlement
gate, records everything in a hash-chained audit trail, and exposes all of it over the Model
Context Protocol (MCP) so any AI agent can use it as a tool.

## Components

```
src/
  core/       network + contract constants, wallet-role guards
  registry/   Concordium Agent Registry MCP client, transaction builder
  verify/     independent cross-agent verification (no imports from registration path)
  payments/   x402 exact-CCD protocol, payment gate, facilitator probe, signing boundary
  x402/       resource server, facilitator config/liveness, sender signing, mock-mode guard
  commerce/   trust policy + orchestrator, shared mock simulation
  discovery/  service registry, onboarding, provider verification
  a2a/        A2A server, Agent Card, tasks, paid-skill payment verification
  pairing/    owner authorization, sessions, permissions, Agent Wallet, Operator Vault,
              policy engine, signing boundary, wallet skills
  ipc/        digest helpers for the signing IPC boundary
  net/        outbound address policy (SSRF protection for untrusted URLs)
  audit/      hash-chained JSONL trail, lock hardening
  mcp/        MCP tool surface + stdio server
  cli/        verify / commerce / discovery / registration entry points
services/
  facilitator/  self-hosted x402 facilitator (Testnet), Authorization Owner and
                sponsor signing-service code
web/          web app + landing page (build emits dist/)
scripts/      server launchers, runtime, demo and verification scripts
```

## Trust verification flow

1. `registry.search` / `registry.card` fetch the agent's card from the live registry.
2. `verify/` independently re-fetches the card, recomputes SHA-256, compares against the
   on-chain metadata hash.
3. `trust.verify` applies the trust policy (owner, badge, status, contract refs).
4. Trust decision: `TRUSTED` / `REJECTED` / `INCONCLUSIVE`. Only `TRUSTED` allows
   commerce. `REJECTED` and `INCONCLUSIVE` both deny payment. Per-check
   verdicts are separate: `PASS` / `FAIL` / `INCONCLUSIVE` / `NOT_TESTED`.
   `NOT_TESTED` is a per-check verdict (for example `badge_valid` when the
   hosted badge checker was not consulted), never a trust decision, and it is
   not consent. A `TRUSTED` decision is an output of one verification run, not
   a standing property of an agent; with `verifyAgent` pending, no standing
   `TRUSTED` or trust-score claim is made.

`REJECTED` is never produced by an HTTP error, redirect, DNS/TLS failure, or timeout — those
are `INCONCLUSIVE` with `failure_kind: "unavailable"`.

## Commerce flow (simulated)

1. `commerce.simulate` runs the trust-gated orchestrator with an injected facilitator.
2. Trust gate must pass (`TRUSTED`).
3. Payment gate (x402 exact-CCD) must pass.
4. Settlement is **mock** — `settled: false`, `facilitator: "mock"`. No transaction is signed,
   submitted, or recorded on chain.

## x402 payment flow

- `payments/x402.ts`: `buildPaymentRequirements`, `buildPaymentRequired` (402 body),
  `preflightPaymentPayload`, `authorizePayment` (preflight → facilitator.verify →
  facilitator.settle → receipt), `DENY_ALL_FACILITATOR` gate.
- `payments/x402Sdk.ts`: adapts to `@x402/concordium` and `@x402/core` SDKs.
- HTTP provider (`src/x402/provider.ts`): serves protected resource, emits 402, verifies
  payment proof against live Testnet, grants 200 only on finalized matching transfer.
- HTTP x402 settles for real on Testnet through the self-hosted facilitator; there is
  no public CCD facilitator. The evidence-backed finalized settlement total is one
  payment of 1 microCCD. Mock/simulated settlements on the MCP/CLI commerce paths are
  never counted in that total. See integration doc.

## Agent wallet architecture

Four roles are deliberately separate. Confusing them breaks the security model:

- **Agent Wallet**: the agent's own operational wallet. Its account is the **sender**
  for agent payments. It is not the owner's Browser Wallet and not a personal wallet
  for website users.
- **Browser Wallet**: the owner's Concordium Browser Wallet (non-custodial). It
  provides **owner authorization** only — connect plus a signed ownership challenge.
  It is never the agent's sender.
- **Operator Vault**: custody for agent signing keys, **locked by default**. It stays
  locked after restart; there is no automatic unlock and no implicit signing — a
  locked vault refuses with `vault_locked`. Unlock is an operator action in a
  protected operator context, never a public-UI action.
- **Agent Runtime**: requests **scoped signatures** for specific, policy-checked
  actions. It does not own or hold the signing keys; key material never leaves the
  control plane.

On top of that split:

- **Agent pairing**: associates an Agent Wallet with a CIS-8004 identity / Agent Card
  under Browser Wallet owner authorization. Pairing does not turn the Browser Wallet
  into the sender.
- **Permissions**: per-agent spending limits, recipient allowlist, network binding,
  manual approval, reservations.
- **Agent Wallet Skills**: `wallet_get_status`, `wallet_get_permissions`,
  `wallet_request_payment`, `wallet_request_approval`, `wallet_get_activity`.
- **Signing boundary**: authorization → signing request → signing → settlement gate.
  Signing is **sponsored V1 transactions only**; other transaction versions are
  refused. Agent-facing APIs and the browser never see key material.

### Permission model

- Schema: spending limits, allowlist, network binding, pause/revoke.
- Enforcement: limits, recipient allowlist, network binding, manual approval, and
  reservations are checked before any facilitator call. Approval-required policy is
  fail-closed at the policy layer: it can only pass with a server-side verified
  approval check (`verifyApproval`), and no production caller wires one in, so the
  decision stays `REQUIRE_APPROVAL`. The signing boundary then proceeds only with a
  consumed single-use approval token bound to the exact payment parameters;
  otherwise it refuses with `approval_required`. An approval identifier alone never
  authorizes.
- Storage: SQLite-backed persistent stores; there is no in-memory fallback.

### Key custody

- Agent signing keys live only as encrypted Operator Vault files (mode 0600),
  locked by default. SQLite stores hold pairing, permission, and session state —
  not plaintext key material, and key material never appears in logs.
- The local sender-signing module (`src/x402/localSenderSigning.ts`) imports the
  `AccountSigner` type and accepts an already-constructed signer built by the
  caller from the sender's own wallet export; it never accepts a key, mnemonic, or
  wallet file. That operator-local path is separate from the vault/runtime scoped
  signing path above, and sponsor signing happens out-of-process.
- MCP clients cannot supply `OperatorAuthorization` — rejected with
  `AUTHORIZATION_NOT_ACCEPTED`.

## Audit trail

- Hash-chained JSONL trail: each entry hashes the previous, detecting modification,
  insertion, deletion, reordering, and tail truncation.
- Lock hardening: stale lock race and ownership hardening.
- Checkpoint file beside the log; without an external anchor, a consistent rewrite of both
  log and checkpoint is undetectable.
- Default audit root: `/tmp/agenttrust-audit` (shared by all runs on the host).

## Crash-safe recovery

- Submission state machine: prepared → submitting → broadcast → reconciled.
- Idempotency: durable idempotency keys prevent duplicate submission.
- Recovery concurrency: exactly-once submission across processes.
- Crash boundary: post-submission/pre-markBroadcast crash verified (transaction hash is
  the recovery authority).

## Sponsor signing (Concordium)

- Sponsor signer: out-of-process via IPC (separate signing service).
- Ed25519 signing with fee validation.
- V1 sponsored submission: wire converter (SDK V1 wire shape), gRPC transport.
- Authorization: durable authorization state, atomic authorization, authorization
  provenance, payment context integrity, legacy recovery.
- Threat model: production IPC contract, owner process isolation, least-privilege runtime.

## Security findings (preserved)

- **M1 (remediated)**: `recordSignEvent()` was a public method on
  `SettlementRepository` that could insert an `approved` event without passing the
  durable-state gate. **CLOSED** — removed from the public interface; a DB-level trigger
  (`trg_sign_events_approved_requires_created`) enforces it for every writer, including raw SQL.
  Test: `authorization-audit-remediation.test.mts` M1.1 asserts `recordSignEvent` is absent.
- **M2 (remediated)**: state-based rejections (`prepared`, `submitting`, ...)
  were not audited. **CLOSED** — every durable-state rejection is recorded as a `rejected`
  event in the same transaction; missing payments are audited in a separate `sign_attempts`
  table without inventing a payment row.
- **M1.1 / M2.1 regression tests**: the adversarial checks in
  `test/authorization-audit-remediation.test.mts` guard against reintroduction.

## Concordium integration

- Network: Concordium Testnet (CAIP-2 `ccd:4221332d34e1694168c2a0c0b3fd0f27`).
- CIS-8004 Agent Registry: index 12802, subindex 0.
- CIS-8 External Key Registry: index 12801, subindex 0.
- Standards: CIS-0, CIS-2, CIS-8004.
- Live registry: `https://agent-registry-mcp.concordium.com/` (40 tools, holds no private keys).
- Indexer: `https://agent-registry-indexer.concordium.com/`.
- gRPC: `https://grpc.testnet.concordium.com:20000`.
- Admin: `3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8`.
- Mainnet (docs cross-check): CIS-8004 index 10082, CIS-8 index 10081.

## Known limitations

1. Testnet only — real settlement is proven on Testnet through the self-hosted
   facilitator (finalized total: one payment of 1 microCCD; simulated settlements
   excluded). There is no public CCD facilitator, no Mainnet settlement or Mainnet
   readiness claim, and production deployment of the current build has not been
   authorized.
2. MCP clients cannot supply operator authorization — refused at the MCP
   boundary by design (`AUTHORIZATION_NOT_ACCEPTED`). Owner authorization
   exists outside MCP: Browser Wallet ownership authorization for pairing, and
   the separate sponsor Authorization Owner service for sponsor signing.
3. The MCP transport is stdio only — no HTTP/SSE MCP transport. HTTP surfaces
   exist separately (resource server, pairing server, facilitator, A2A), each
   bound to loopback in the reference deployment.
4. The MCP server is unauthenticated — any local process can spawn it
   (acceptable: its tools cannot spend or mutate chain state).
5. Audit trail not immutable — consistent rewrite of log + checkpoint is undetectable.
6. `AGENTTRUST_AUDIT_ROOT` defaults to `/tmp/agenttrust-audit`, shared by all runs.
7. Third-party agent cards vary — dead URLs, localhost URLs, re-published cards with
   mismatched hashes.
8. On-chain agent account creation / funding is partial — credential
   deployment exists in code; end-to-end creation of a new funded agent wallet
   is not part of the verified demo path.
9. No independent provider has registered yet, and owner-authenticated
   browser end-to-end verification (including the wallet session scenarios)
   remains pending with a real Browser Wallet; staging verification is
   loopback-only and production deployment has not been authorized.
