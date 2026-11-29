# Concordium Identity Verification — Path S (Signature Proof)

- **Status:** implemented (Phase B). Testnet only.
- **Scope:** proves a human holds the private key of a named Concordium
  account. It does NOT prove any identity attribute, KYC status, or
  "verified human". Signature proof is NOT identity verification
  (Concordium docs; audit §5f). Full Verify and Access is Path V, a later
  phase.
- **What VERIFIED grants:** nothing. A VERIFIED status changes no
  permission, grant, binding, spending authority, operator, transaction
  authorization, or payment recipient. Owner authorization stays a
  separate mechanism; the Phase C owner gate is NOT implemented here.

## Role binding (audit §2 — source of truth)

| Agent | Role | Account |
|---|---|---|
| 1004 | token-owner | `4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d` |
| 1004 | operator | `3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf` |
| 1500 | token-owner | `3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf` |
| 1500 | operator | `3o2gp4jwrDA7ctB2pwp4dqXVuxqboEYVPAuyn2RnQUuVi9y2Zf` |

Never bindable (API rejects with `unbindable_account`, HTTP 400):

- `3dX7PEbUkmarXKhPo6HwRK6YWZtmAgJdDRt5UELd7k63AsUwUB` — old x402
  payment recipient (`payTo`), never an owner.
- `3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8` — sponsor, never
  an owner.

Token-owner, operator, payment recipient, sponsor, and the facilitator
Owner process are five different concepts. The binding is hardcoded in
`services/facilitator/src/identity/roleBinding.ts` and fails closed.

## Flow

1. Human clicks "Verify owner identity" (after a successful owner
   connect — see `web/wallet-connect.mjs` `verifyOwnerIdentity`).
2. `POST /identity/challenge {account, agentTokenId, role}` →
   `{challengeId, challenge, expiresAt}`. Challenge text:
   `AgentTrust identity verification\naccount=<base58>\nagent=<tokenId>\nrole=<role>\nnetwork=ccd:4221332d34e1694168c2a0c0b3fd0f27\nnonce=<32 hex>\nexpires=<unix>`
   (challenge TTL 90 s, single-use, bound to account/agent/role/network).
   Issuing a new challenge supersedes older unconsumed ones for the same
   binding. Rate limit: 5 challenges per account per minute (429).
3. The Concordium Browser Wallet signs the challenge text
   (`signMessage`). Only sign on `wallet.sabokun.my.id`, and only the
   exact challenge text the backend issued.
4. `POST /identity/verify-signature {challengeId, account, signature}` →
   `{status: "VERIFIED", verifiedAt, verificationExpiresAt}` or
   `{status: "REJECTED", reasonCode}`. The backend fetches fresh
   `getAccountInfo` from the Testnet node and verifies with the official
   SDK `verifyMessageSignature`. Errors: 400 invalid/expired/used
   challenge (`unknown_challenge`, `challenge_used`, `challenge_expired`,
   `account_mismatch`), 401 invalid signature (`invalid_signature`,
   `account_not_found`), 503 node unreachable (`account_info_unavailable`).
5. `GET /identity/status?account=<base58>&agentTokenId=<n>[&role=<role>]` →
   `{status, verifiedAt?, verificationExpiresAt?, method?, role?}`.
   Statuses: `UNVERIFIED → PENDING → VERIFIED → EXPIRED`, with
   `PENDING ↘ REJECTED`. Verification TTL: 90 days (Phase A decision
   pending — recorded in `config.ts` as
   `FACILITATOR_IDENTITY_VERIFICATION_TTL_DAYS`).

## Configuration

`services/facilitator/src/config.ts` (all optional, defaults shown):

- `FACILITATOR_IDENTITY_CHALLENGE_TTL_SECONDS` — default `90` (10–600).
- `FACILITATOR_IDENTITY_VERIFICATION_TTL_DAYS` — default `90` (1–365).
- `FACILITATOR_IDENTITY_CHALLENGES_PER_MINUTE` — default `5` (1–60).

No new dependency. `@concordium/web-sdk` 12.0.2 (already pinned) provides
`verifyMessageSignature` (backend). Its `signMessage` takes a caller-held
`AccountSigner` (local-key signing, `src/signHelpers.ts`) and is NOT the
browser-wallet path: the website signs through the extension provider's
own `signMessage` (`window.concordium`), discovered via the vendored
`@concordium/browser-wallet-api-helpers` 3.3.0
`detectConcordiumProvider` (`web/concordiumHelpers.min.js`). The website
never imports `@concordium/web-sdk`.

## Storage and audit

- Challenge store: in-memory by default; JSON-file backed
  (`<dbPath>.identity-challenges.json`, atomic write) when the
  facilitator runs with a durable database path. Same interface can be
  backed by Redis/DB in production.
- Verification records: `<dbPath>.identity-records.json` (same rule).
  Only the §6d record is stored; after a challenge is used, only the
  SHA-256 of the challenge text is kept. No signature is stored.
- Audit events: `identity.challenge.issued`, `identity.verified`,
  `identity.rejected`, `identity.expired` are written to
  `<dbPath>.identity-audit.jsonl` by the facilitator. The types
  `identity.revoked` and `identity.gate.denied` are registered in
  `src/audit/trail.ts` for Phase C; they have no Phase B producer.
- Privacy: no DOB, national ID, nationality, document image, or revealed
  attribute value is stored or logged anywhere. The record has no field
  for one (verified by schema review + grep — see tests).

## Website wiring

- `web/identity-verify.mjs` — pure challenge/sign/verify/status client
  plus `explainIdentityFailure()` user-facing errors. No DOM, no session
  dependency.
- `web/api-routing.mjs` — `/identity/` routes to the `facilitator`
  service, which defaults to same origin (no new env var for Path S).
  A deployment serving the facilitator elsewhere needs a facilitator
  base configuration (Phase C).
- `web/wallet-connect.mjs` — `verifyOwnerIdentity({agentTokenId, role})`
  runs AFTER a successful owner connect; the existing connect flow is
  unchanged. The identity state is exposed in the connection context
  (`ctx.identity`) for the UI to render status + expiry + failures.
- `web/build.mjs` — copies `identity-verify.mjs` to `dist/`; no new env
  var for Path S.

## Known open items (NOT fixed by this change)

- **A2 session contract** (audit Phase A item A2): the website ↔
  pairing-server session contract is still broken at main. Path S does
  not depend on it — challenges bind to (account, agentTokenId, role,
  network), not to a website session.
- **gRPC port tension** (audit §5g item 7): the account-info provider
  uses the repo's existing config (`grpc.testnet.concordium.com:20000`,
  `src/core/types.ts`); the Integrate page's 20001 claim is unresolved.
- **No live wallet proof in this change:** the suites below use locally
  generated keypairs (labelled UNIT). A real Browser Wallet + Testnet
  node end-to-end run is still required before any production claim.
- **Owner gate (Phase C):** `consume` is NOT gated on VERIFIED. Do not
  treat VERIFIED as authorization.

## Tests

Run one suite at a time from the repo root:

```sh
node node_modules/tsx/dist/cli.mjs test/identity-signature-proof.test.mts
node node_modules/tsx/dist/cli.mjs test/identity-challenge-replay.test.mts
node node_modules/tsx/dist/cli.mjs test/identity-negative-cases.test.mts
```

- `identity-signature-proof` — happy path; wrong-account signature →
  REJECTED; expired → 400; reused → 400; tampered challenge text → 401;
  unbindable role → 400; verification grants no permission
  (bounded-auto state, IPC authorization, operator, payTo unchanged);
  audit events; facilitator HTTP routes end-to-end on loopback.
- `identity-challenge-replay` — replay used challenge → 400; older of
  two challenges → 400; cross-network mainnet CAIP-2 → 400; wrong
  account → 400; rate limit → 429.
- `identity-negative-cases` — storage failure → throw / HTTP 500, status
  stays UNVERIFIED, corrupt store files start empty; backend unavailable
  → 503 `account_info_unavailable` (no provider, throwing provider),
  challenge not consumed, unknown account → 401; unauthorized status
  modification → no status-write route (404), forged challenge id → 400,
  failed re-verification cannot downgrade live VERIFIED, illegal state
  transitions throw; wrong-token isolation (VERIFIED for 1004 never
  leaks to 1500).
