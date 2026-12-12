# AgentTrust x402 — Testnet Demo

This document covers running and verifying the AgentTrust demo on Concordium Testnet.
Scope is Testnet only: no Mainnet deployment or Mainnet readiness is claimed, and
production deployment of the current build has not been authorized. The MCP/CLI demo
below settles through a mock facilitator (`settled: false`, simulated); the separate
self-hosted Facilitator service settles for real on Testnet, with an evidence-backed
finalized settlement total of one payment of 1 microCCD (see
[`docs/demo-real-payment.md`](demo-real-payment.md)). Simulated settlements are never
counted in that total.

## Prerequisites

- Node.js ≥ 22 (verified on 22.23.3 and 26.7.0).
- `npm ci && npm run build`.
- Outbound HTTPS for the live registry and Agent Card fetch.
- No API keys, no wallet, and no credentials are required for the read-only
  verification and MCP demo paths in this document. Wallet and signing flows use
  operator configuration described in [`docs/configuration.md`](configuration.md).
- The test suite is mostly offline, but not entirely: at least one suite verifies an
  owner against the live registry MCP service, so a full `npm test` run can fail on
  external rate limiting (HTTP 429) even when the code is unchanged.

## Quick start

```bash
npm ci                 # reproducible install
npm run build          # tsc — emits dist/
npm test               # compiles via pretest, then runs all suites
```

Verify the toolchain:

```bash
npm run typecheck                       # tsc --noEmit
node dist/cli/verify.js --token-id 1004  # read-only; exit 0 TRUSTED, 1 REJECTED,
                                         # 2 INCONCLUSIVE, 3 usage/transport error
```

The exit code reports the decision computed by that verification run only. It is not
a standing property of the agent: `verifyAgent` is still pending, so no standing
`TRUSTED` claim and no trust score is made for token 1004.

## Demo (≈3 minutes)

```bash
# from the root of a checkout of this repository
npm run build            # the demo drives dist/mcp/server.js
node scripts/mcp-demo.mjs --out "$(mktemp -d /tmp/agenttrust-mcp-demo.XXXXXX)"
```

Always pass `--out` pointing at a fresh scratch directory, as above: the
script's default output directory is `docs/evidence/mcp-demo`, and writing there
would overwrite the recorded 2026-11-05 evidence artifacts.

Exit `0` means all nine steps passed, evidence artifacts were written and re-read,
`settled` is `false`, and the server shut down cleanly. Any failure — missing `dist/`,
server crash, malformed JSON-RPC, request timeout, missing evidence — exits `3` with a
`DEMO FAILED:` line on stderr. A failure before the evidence step writes no
artifacts, but once the steps complete the script writes `demo-results.json` and
`demo-transcript.jsonl` into `--out` and re-reads them *before* its final
all-steps-passed check. The demo script also requires that run's trust decision
to be `TRUSTED` before it reports success, so a run that computes
`INCONCLUSIVE` (for example when a live check is unavailable) still leaves those
artifacts in `--out`, then exits `3`; artifacts from a failed run are not
success evidence — the exit code and the trust decision recorded inside them
decide. That is a per-run outcome, not a standing verdict.

The transcript below is the recorded evidence run of 2026-11-05
(`docs/evidence/mcp-demo/`), kept as a dated artifact. It lists 6 tools because that
was the tool count then; the current MCP server exposes 8 tools, and a current run
prints the actual tool count and that run's trust decision. Byte counts, hashes, and
the second agent's identity and decision likewise reflect the recorded run and can
differ on a re-run against the live registry.

```
tools                6
1 discover          token 1004
2 card              2777 bytes  sha256 3f6144046d843b7b…
3 trust             TRUSTED
4 second agent      19  REJECTED  (live third-party)
6 success           access_granted  settled=false (SIMULATED)
7 trust reject      trust_rejected  facilitator calls=0
8 payment reject    payment_rejected  settled=false
9 audit verified    3/3
  forged auth       AUTHORIZATION_NOT_ACCEPTED
  shutdown          exit 0, stderr clean
NO REAL PAYMENT · NO ON-CHAIN TRANSACTION · NO SIGNING KEY USED
```

Narrative, in order:

1. **Discovery** — `registry.search` finds AgentTrust (token 1004) in the live registry.
2. **Card** — 2 777 bytes, SHA-256 `3f614404…` — the same value the chain records.
3. **Verification** — in the recorded run every required check passed, so that run's
   decision was `TRUSTED`. A re-run computes its own decision; with `verifyAgent`
   pending there is no standing `TRUSTED` claim or trust score.
4. **A second, independent agent** — token 19 from the live registry, `REJECTED` because
   its card lacks the Concordium badge extension. Real third party, real rejection.
5. **Commerce** — trust gate passes, mock payment verifies, mock settlement, access granted.
   Read the disclaimer aloud: simulated.
6. **Trust rejection** — an owner pin mismatch stops the flow *before* a payment
   requirement exists: `facilitator calls = 0`.
7. **Payment rejection** — `mode: "reject"` → `payment_rejected`, no receipt, nothing settled.
8. **Audit** — all three trails verify: 8 events for the grant, 4 for the trust rejection,
   7 for the payment rejection, each with a matching checkpoint.
9. **Boundary** — a forged authorization is refused by name.

## Live read-only Testnet evidence

Recorded evidence, executed against `grpc.testnet.concordium.com:20000` (read-only).
The three transactions below are not three settlements: the first two are controlled
sponsored transfers from sender-wallet verification and demo work, and only the third
is a payment settled through the Facilitator service. The evidence-backed finalized
settlement total is therefore one payment of 1 microCCD; the mock settlement in the
MCP demo above is simulated and excluded.

### Registration (token 1004)

- Agent: `JyP9YLib1wYgFmztkcKJL`
- Agent Card: 2 777 bytes, SHA-256 `3f614404…` (on-chain metadata hash).
- Trust verdict in the recorded run: `TRUSTED` (read-only, exit 0). Per-run decision
  only; no standing `TRUSTED` claim is made while `verifyAgent` is pending.

### First controlled sponsored transaction (sender-wallet verification)

- Transaction hash: `c1029c57ae5d44b3c65870c86f363139fbbc2deaefd2a0a9e95534ae8a1bd67a`
- Finalization status: `finalized`
- Block hash: `f7dcec686e29bfd6acca13f7b8f3d2e88d054058776c4a4df5db68d6b4320bd7`
- Outcome: `transfer` (successful), 635 NRG, 4.695636 CCD fee, 1 microCCD amount.
- Sender: `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d`
- Sponsor: `3xRV448QMiTDyeAdiS9FfzZLWFUnKqTJZ2bx2aNd44zksrSxUK`
- Recipient: `3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB`

### Second transaction (testnet demo)

- Transaction hash: `b472caa354f9c017cc7d6254fbe12ef8fc2bc0ee3c989a561c6cd9bf957220c2`
- Block hash: `cf0b758b7c79350c3c4fe6458b298da15e1adde31b8eb29d4f19c18708db5022`

### Third transaction — real facilitator payment (2026-11-11)

The first — and so far only evidence-backed finalized — payment settled through the
self-hosted three-service Testnet deployment (Facilitator + Authorization Owner +
Signing Service) is documented in
[`docs/demo-real-payment.md`](demo-real-payment.md): transaction
`b271dc8b69fcd0296b4087c01cb308646d7bc55c22f35001fb9702b6eddcfdbb`, finalized, 1 microCCD,
635 NRG, sponsor fee 4.620843 CCD. Verify it with `npx tsx scripts/demo-real-payment.mts`.

### Provider end-to-end over the real verifier

Recorded results; the retained evidence does not date this run, so no date is
claimed for it.

| Scenario | Result |
|---|---|
| Correct recipient + amount | **200 paid** |
| Wrong recipient | 402 `chain_mismatch` (`recipient mismatch`) |
| Wrong amount | 402 `chain_mismatch` (`amount mismatch`) |
| Unknown transaction | 503 `verification_unavailable` (no release) |
| Replay same (requestId, txHash) | first 200, second **409 replay** |

### Concordium verification rules

- `getBlockItemStatus` for finalized/rejected outcome.
- Recipient, amount, network, finality verified before granting access.
- Replay protection: track consumed (requestId, txHash) pairs.

## Configuration for demo

- `AGENTTRUST_AUDIT_ROOT` — audit trail directory (default `/tmp/agenttrust-audit`).
- `AGENTTRUST_REGISTRY_MCP` — registry base URL (default `https://agent-registry-mcp.concordium.com`).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `AUDIT_READ_DENIED` on a filename you just saw | `AGENTTRUST_AUDIT_ROOT` differs between runs |
| `UPSTREAM_ERROR: registry agent_of` | registry unreachable, or the token does not exist |
| `card_retrieved: FAIL` | the agent's `agent_uri` is dead (common for third-party agents) |
| Host sees nothing | the host is talking HTTP, not stdio |
| `TIMEOUT` | a tool exceeded 30 s (slow registry) |
| Missing `dist/` | run `npm run build` first |
| `dist/mcp/server.js not found` | build output missing; `npm run build` |

## Testnet readiness

- Read-only account verification: `npx tsx scripts/account-verify-live.mts`.
- Testnet readiness probe: `npx tsx scripts/testnet-readiness.mts`.
- Runtime readiness: `bash scripts/runtime-readiness.sh`.

## Limitations

1. The MCP/CLI commerce paths settle through a mock facilitator only: simulated,
   `settled: false`, no transaction signed or submitted. Real settlement exists only
   through the self-hosted Facilitator service on Testnet, with one evidence-backed
   finalized payment of 1 microCCD. There is no public CCD x402 facilitator, no
   Mainnet settlement, and production deployment of the current build has not been
   authorized.
2. The MCP surface cannot accept operator authorization — authorization-shaped
   requests are refused at the MCP boundary (`AUTHORIZATION_NOT_ACCEPTED`).
3. The MCP server is stdio only — no HTTP/SSE transport for that surface.
4. The MCP server is unauthenticated locally — any local process can spawn it. This
   is acceptable only because its tools cannot settle or sign.
5. Audit trail not immutable without external anchor.
6. `AGENTTRUST_AUDIT_ROOT` defaults to `/tmp/agenttrust-audit`, shared by all runs.
7. Third-party agent cards vary — dead URLs, localhost URLs, mismatched hashes.
8. On-chain agent account creation / funding is Partial: credential deployment
   exists in code, but end-to-end creation of a new funded agent wallet is not part
   of the verified demo path.
9. `verifyAgent` is pending: trust decisions are computed per run, with no standing
   `TRUSTED` claim and no trust score. Owner-authenticated browser flows likewise
   remain pending actual verification with a real Browser Wallet; without an owner
   session they report unavailable rather than passing.
