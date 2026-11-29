# AgentTrust x402 — Agent-Wallet Demo: End-to-End Testnet Scenario

**Status: READY WITH BLOCKERS — the code is integrated and verified; the
on-chain steps below are NOT yet executed.** This document is the single
runnable scenario for the 10-step hackathon demo: an AI Agent owns a
dedicated Concordium Testnet wallet and makes an autonomous x402 payment
with no per-transaction owner approval.

**Hard rules (sprint boundaries):** Testnet only. No Mainnet/KYC. CIS-8004
token 1004 and the Agent Card unchanged. No mock settlement passed off as
real payment. No broadcast without the operator's explicit approval at the
step that broadcasts. The identity file is supplied by the operator out of
band, never in chat, never in this repository.

## The 10-step demo

1. Owner connects the Concordium Browser Wallet on the website (header
   Connect → challenge → sign → pair → session).
2. Owner creates an agent (My Agents → Create, agent ID 1004).
3. The agent gets a dedicated Testnet wallet (provision → Ed25519 keypair
   in the file key store, `awaiting_funding`, no on-chain account yet).
4. Owner sets a spending policy (Permissions → `bounded_auto`, per-tx cap,
   daily cap, allowlist).
5. Agent discovers a paid service (Discover → live registry, `GET
   /api/services`).
6. Agent requests the service → HTTP 402 challenge (1 microCCD, payTo
   `3dX7PEbU…`, sponsor = facilitator feePayer `3xRV448Q…`).
7. Agent checks policy + balance, builds the V1 sponsored transfer,
   signs the sender part with its own wallet key (server-side `signDigest`,
   permission-gated), sends the X-PAYMENT envelope.
8. Facilitator verifies + settles on Testnet (sponsor pays the ~635 NRG
   fee; the agent account pays the 1 microCCD amount).
9. Provider verifies the settled transaction on chain and returns the
   resource with a `PAYMENT-RESPONSE` header.
10. Dashboard / Transactions show the payment with on-chain evidence and
    the paying agent (`Agent #1004`, wallet id).

Steps 1–5 and 10 are verified headlessly against the built site (stub
backend, zero page errors). Steps 6–9 need the on-chain account, which is
what the scenario below creates.

## Prerequisites

- This checkout, branch `fix/payment-dashboard-atomic-snapshot`, all
  sprint work uncommitted. `npm ci` done. Root + facilitator `tsc`
  clean. `node web/build.mjs` done (dist = built site, same-origin).
- The pairing server running (staging PID 3469899, `127.0.0.1:4518`) or a
  local launch with the same state dir. The facilitator reachable at
  `AGENTTRUST_FACILITATOR_URL` (REQUIRED, no default — local dev
  `http://127.0.0.1:8787` with `AGENTTRUST_ENV=local`, staging
  `http://127.0.0.1:8788` with `AGENTTRUST_ENV=staging`; see
  `src/x402/facilitatorConfig.ts`).
- The operator's identity object (`IdentityInput` JSON) as a **0o600**
  file, supplied out of band. The deploy script refuses any other mode.
  The identity is the owner's Testnet identity (IP 0, "Concordium
  testnet IP"); it is used ONLY to create the agent's first credential —
  the agent key itself is generated locally and never leaves the key
  store.

## Scenario

### A. Provision the agent wallet (no broadcast, no approval)

On the website (Mises Android, staging URL) or via the API:

```
POST /api/wallet/challenge  → owner signs (Browser Wallet)
POST /api/wallet/provision  → wallet w_<id>, agent 1004, status awaiting_funding
```

Verify: `GET /api/wallets?owner=4dWn8miA…` shows the wallet with
`accountAddress: null` and `fundingStatus: unfunded`. No on-chain
account exists yet — that is expected.

### B. Dry-run the credential deployment (no broadcast, no approval)

```
node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts \
  --wallet <walletId> \
  --identity <identity-file> \
  --crypto-params <crypto-params-file> \
  --credential-index 0 \
  --recovery-key <64-hex owner recovery PUBLIC key> \
  --state-dir <state-dir>
```

The script fetches the chain cryptographic parameters and the next
unused credential index from the Testnet node, builds the unsigned
deployment, and prints the exact deployment (expected account address,
credential ID, size, fee estimate) plus the exact broadcast command.
**It signs nothing and submits nothing.** Exit 0 = the deployment is
buildable. Any validation failure (bad identity, bad crypto params,
index in use, fee over cap) fails closed with a named reason.

The `--crypto-params` file is the chain cryptographic parameters
fetched from the Testnet node (`client.getCryptographicParameters()`);
fetch it fresh at deployment time — do not reuse a stale copy.

**APPROVAL 1 (operator):** review the printed deployment — expected
account address, credential index, fee estimate — then approve the
broadcast. The approval is the operator re-running the command with
`--broadcast` (see C). There is no `--yes` bypass.

### C. Deploy the credential — step 1 (BROADCAST, needs APPROVAL 1)

```
node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts \
  --wallet <walletId> --identity <identity-file> \
  --crypto-params <crypto-params-file> --credential-index 0 \
  --recovery-key <64-hex owner recovery PUBLIC key> \
  --state-dir <state-dir> --broadcast
```

The script is interactive (TTY required): the operator types the
expected account address exactly to confirm. It signs the deployment
digest with the agent key (from the file key store — a key-management
operation, not a payment), submits the credential deployment, polls
finalization (up to 120 s), verifies the account exists on chain, and
records the address on the wallet (`manager.recordFunding(walletId, 0n,
address)`). On a finalization timeout it prints the `--confirm-tx
<hash>` command and exits 2 — re-run that command to confirm without
re-broadcasting.

Verify: `GET /api/wallets?owner=4dWn8miA…` now shows
`accountAddress: <address>` and `fundingStatus: unfunded` (balance 0).

### D. Fund the agent account (needs a funding decision)

The new account holds 0 CCD. It needs enough for the demo payment
(1 microCCD) plus the fee of the step-2 transaction (paid by the
account itself, ~635 NRG ≈ 0.000635 CCD). Fund it one of:

- Testnet faucet: `PUT
  https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address>`
  (one drop per account), or
- Owner transfer from the sender wallet (`4dWn8miA…`) — a normal
  transfer the operator performs in the Browser Wallet.

Verify: `GET /api/wallets?owner=4dWn8miA…` shows
`fundingStatus: funded` once `recordFunding` sees a balance > 0 (the
pairing server records funding on the next balance observation; the
deploy script's step-2 broadcast also checks the on-chain balance
directly).

### E. Deploy the recovery credential — step 2 (BROADCAST, needs APPROVAL 2)

The owner recovery credential CANNOT be in the same transaction as
step 1 — a credential deployment creates exactly ONE credential. Step 2
is an update-credentials transaction on the new (funded) account that
adds the owner-held recovery key as credential 1 (index must be exactly
agent index + 1).

```
node node_modules/tsx/dist/cli.mjs scripts/deploy-agent-credential.mts \
  --wallet <walletId> --identity <identity-file> \
  --crypto-params <crypto-params-file> --credential-index 1 \
  --recovery-key <64-hex owner recovery PUBLIC key> \
  --state-dir <state-dir> --step 2
```

Dry-run first (no `--broadcast`): builds the unsigned recovery
credential and prints it. Then re-run with `--broadcast` after the
operator approves.

**APPROVAL 2 (operator):** review the printed recovery deployment,
then approve the broadcast. The account pays this transaction's fee
itself, so the script refuses to proceed unless the on-chain balance
is > 0 (step D must be done first).

Why this matters: credential index 0 can never be removed, only
key-rotated via `UpdateCredentialKeys`. Without the recovery
credential, the owner could never lock out a compromised agent key.
After step 2, the recovery procedure is: pause the wallet → rotate
the agent key → owner submits `concordium-client account update-keys`
signed by the recovery credential → `confirmKeyRotation()`; the
account address is unchanged.

### F. Grant the spending permission (owner signs, no broadcast)

On the website (Permissions → Save) or via the API:

```
POST /api/permission/challenge → owner signs
POST /api/permission/grant     → bounded_auto, per-tx cap, daily cap, allowlist
```

Verify: `GET /api/permission?wallet=<id>&agent=1004` shows the live
policy with status ACTIVE.

### G. Run the agent payment (needs APPROVAL 3 — one payment attempt)

On the website (Discover → service detail → "Pay with x402") or via
`POST /api/x402/access`. The pre-checks run first: session-active
owner → funded agent wallet with an on-chain address → active
`bounded_auto` permission → per-tx cap (BigInt) → allowlist. Then the
agent builds and signs the sponsored transfer and the facilitator
settles it.

**APPROVAL 3 (operator, per the standing payment rule):** each payment
attempt needs its own authorization naming exactly one invocation; the
operator personally types `APPROVE 1 MICROCCD`. No retry after a
failure or ambiguous outcome.

Success is shown ONLY on HTTP 200 + `reason: 'paid'` + a transaction
hash, with a CCDScan link. Any other outcome is shown verbatim as NOT
PAID; a network failure is OUTCOME UNKNOWN.

### H. Verify the payment (read-only, no approval)

- Transactions page: the row shows `Agent #1004`, the wallet id, the
  tx hash, block, amount, and the settlement receipt (finalized block
  height, sender/sponsor/recipient, fee, energy).
- `GET /api/payments?agent=1004` lists the payment with
  `agentId`/`walletId` (facilitator first-writer-wins attribution).
- `GET /api/payments/<digest>` shows the stored record + live chain
  observation.
- CCDScan: the transaction hash resolves to a finalized sponsored
  transfer on Testnet, sender = the agent account, sponsor = the
  facilitator feePayer, recipient = the service payTo, amount 1
  microCCD.

## Approvals still needed (summary)

| # | What | When | How |
|---|------|------|-----|
| 1 | Broadcast the step-1 credential deployment | After reviewing the dry-run output (B) | Re-run the deploy command with `--broadcast`; type the expected account address at the TTY prompt |
| 2 | Broadcast the step-2 recovery credential | After funding (D) and reviewing the step-2 dry-run | Re-run with `--step 2 --broadcast` |
| 3 | One agent payment attempt (1 microCCD) | After the permission grant (F) | Operator types `APPROVE 1 MICROCCD` for that exact invocation |

Also needed, out of band (never in chat): the operator's identity
file (0o600), the chain cryptographic parameters (fetched fresh at
deployment time), the next unused credential index (fetched from the
chain), and the owner recovery PUBLIC key (64 hex — a public key, not
a secret).

## What is NOT tested by this scenario

- The real IPC signing-service success path (the sandbox runs as root
  and the service refuses uid 0 by design; the full path needs a
  non-root runner — CI maps ipc suites via `sudo -u ubuntu`). The
  pairing server uses the in-process file key store, not the IPC
  service; the IPC service is an available hardening option, not the
  wired path.
- `assembleSignedRecoveryCredential` success path offline (needs a real
  WASM-generated CDI from the owner's identity; the test asserts the
  clean catchable throw + the 128-hex pre-check).
- Mises Android write paths (provision / permission grant / pay click)
  — headless Chromium is supporting evidence only; the write paths
  need a real Concordium Wallet session + pairing on staging.
- The facilitator's `GET /payments` filter on a live facilitator DB
  with real attribution rows (verified at the unit level only).
