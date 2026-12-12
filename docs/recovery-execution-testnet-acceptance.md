# Recovery Execution — Testnet Acceptance

Status: **procedure only — no broadcast has been performed, and acceptance
remains pending**: no dedicated acceptance account is available yet. This
document specifies how to verify the chain-backed recovery execution layer
(`src/pairing/recoveryExecution.ts`) against a live Concordium Testnet node.
Every step below requires its own explicit operator authorization naming
exactly one invocation; a broadcast attempted here without that authorization
is out of scope. Nothing in this procedure touches Mainnet, a production
wallet, a production database, or any deployed service.

**Recovery limitation (read first).** The selected model is threshold 1 with
two credentials (agent index 0, owner recovery index 1), and its guarantee
is `race_based_best_effort` — never guaranteed owner recovery. Concordium
accounts have a single account-wide credential threshold with no
per-credential privilege, so at threshold 1 a compromised agent key can
authorize a Transfer or an UpdateCredentials transaction alone, including
removing the recovery credential or draining the balance, before the owner
contains the account. The off-chain pause stops AgentTrust-mediated signing;
it does not lock the key out on chain. Acceptance below therefore proves the
containment mechanics when the owner wins the race — it must never be
presented as proof that recovery always succeeds. Keeping agent wallet
balances small, detecting compromise quickly, pausing off-chain immediately,
and executing owner-authorized recovery as fast as possible are part of the
model, not optional extras.

## What is being accepted

The execution layer connects the recovery state machine to real
Concordium operations. It is accepted when, on Testnet, each of these
holds by an independent chain read — not by the executor's own report:

1. **Planned rotation**: an UpdateCredentialKeys transaction signed by the
   rotated credential's own key finalizes, and the credential carries the
   new key on chain afterwards. A rotation signed by the recovery
   credential is rejected on chain (`CredentialHolderDidNotSign`).
2. **Drain**: a Transfer signed by the recovery credential moves the
   account balance to the owner-controlled safe address, and the account
   balance reads 0 afterwards — via the exact-fee sweep (see §3).
3. **Containment**: one UpdateCredentials transaction signed by the
   recovery credential adds the new credential and raises the threshold
   to 2, verified from `getAccountInfo` afterwards.
4. **Reconciliation**: a submission whose reply is lost is reconciled
   from the chain before any fresh transaction is built, and an identical
   resubmission does not create a duplicate.

Mock results (`test/recovery-execution.test.mts`) prove the logic
against a deterministic fake node. They are **not** chain-acceptance
evidence and must never be presented as such. A passing acceptance run also
does not remove the race-based limitation above: drain and containment are
accepted only as best-effort containment executed before a compromised key
removes the recovery credential or drains first.

## 1. Prerequisites

- A Testnet account with two credentials (agent index 0, recovery index
  1), threshold 1, funded with enough CCD to cover the fees below plus
  the drain amount. Use a **dedicated acceptance account**, never Agent A
  or Agent B.
- The agent private key (index 0) and the recovery private key (index 1)
  available to the operator's signing boundary. The executor never holds
  keys: the acceptance driver supplies a `RecoverySigner` per operation.
- A signed CDI for the new recovery credential (index 2), built with
  `buildRecoveryCredentialDeployment` + `buildSignedCredentialForExistingAccount`
  from the owner's identity. The mock suite uses a hand-built CDI fixture
  matching the builder's validated shape; a real CDI is a Testnet
  acceptance item.
- The owner-controlled safe address that receives the drain.
- Access to a Testnet node (gRPC) and to CCDExplorer Testnet for
  independent confirmation of every hash.
- A checkout of the current main build, with dependencies installed.

## 2. Procedure

Each step is one authorized invocation. Record the transaction hash, the
CCDExplorer link, and the observed chain state in the results table (§5)
before moving on. If any step reports `unknown`, **stop and reconcile**
(`executor.reconcile` / `resumeFromLastStep` with the last recorded
txHash and nonce) — never rebuild blindly.

### Step A — planned rotation

1. Read the account (`getAccountInfo`): record nonce, balance, threshold,
   credential 0's key.
2. Generate a fresh agent keypair (index 0's replacement). The new key
   must differ from the current agent key and from the recovery key.
3. Run `executor.executeRotation` with the old agent key as signer.
   Expected: `status: 'verified'`, evidence carries the new key and the
   txHash.
4. Independently confirm: `getAccountInfo` shows credential 0 carrying
   the new key; CCDExplorer shows the transaction finalized with kind
   `updateCredentialKeys`.
5. Negative check (separate authorization, on the same acceptance
   account after re-funding if needed): build the same rotation and sign
   it with the recovery key. Expected: the executor refuses before
   signing (`wrong_signer_credential`); if submitted by hand, the node
   finalizes it as rejected with `CredentialHolderDidNotSign` and the
   on-chain key is unchanged.

### Step B — drain

1. Read the account: record balance `B` and nonce.
2. Run `executor.executeDrain` with the recovery key as signer, recipient
   the safe address. Expected: `status: 'verified'`, evidence
   `balanceMicroCcd: '0'`, and **two** transactions on chain — the first
   transfer plus the exact-fee sweep (see §3).
3. Independently confirm: `getAccountInfo` shows balance 0; the safe
   address received `B` minus two transfer fees; CCDExplorer shows both
   transfers finalized with kind `transfer`.

### Step C — containment

1. **Top up the drained account first.** After Step B the balance is 0
   and the containment transaction is paid by the account itself
   (~55,368 NRG, ≈ 443 CCD at the 8000 microCCD/NRG estimate). The
   executor refuses to sign when the balance cannot cover the estimated
   fee (`insufficient_balance_for_fee`). Fund the account from the owner
   address with at least 500 CCD and record the funding hash.
2. Run `executor.executeContainment` with the recovery key as signer,
   the signed CDI for index 2, `newThreshold: 2`. Expected:
   `status: 'verified'`, evidence `threshold: '2'`,
   `credentialCount: '3'`.
3. Independently confirm: `getAccountInfo` shows threshold 2, three
   credentials (0, 1, 2), recovery credential 1 still present;
   CCDExplorer shows the transaction finalized with kind
   `updateCredentials`.
4. After containment, abandon the acceptance wallet and re-provision a
   fresh account per the state machine rules (`abandoned` requires the
   wallet revoked; re-provision only after abandonment). Do not reuse the
   contained account.

### Step D — reconciliation

1. Submit a drain transfer, then drop the submission reply (kill the
   driver between submit and poll, or point it at a black-holed node for
   the reply). The executor reports `unknown`.
2. Run `executor.resumeFromLastStep` with the last recorded txHash and
   nonce. Expected: `finalized` (the transaction went through) or
   `pending` (still live) — never a fresh build while the outcome is
   unknown.
3. Resubmit the identical signed transaction (`resubmitIdentical`).
   Expected: the same hash, no second nonce consumption, no second
   balance movement — the node deduplicates by hash.

## 3. The drain fee finding (read before Step B)

A self-paid transfer deducts `amount + fee` from the sender, and the fee
is `totalEnergy × rate` with a rate the SDK cannot read (EUR-denominated,
drifting; the executor estimates 8000 microCCD/NRG). A fixed fee reserve
can therefore never drain to exactly zero: it always leaves
`reserve − actualFee` behind.

The executor handles this by learning the exact fee from the first
observed transfer (`actualFee = balanceBefore − amount − balanceAfter`)
and sweeping the remainder with an exact second transfer. The first
transfer reserves **3×** the estimated fee, so the remainder (about two
fees) exceeds the one fee the sweep costs; a 2× reserve would leave about
one fee, and sweeping exactly one fee moves zero. If a remainder ever ends
up ≤ one fee it cannot be moved at all and the executor reports
`insufficient_balance_for_fee` honestly instead of claiming success.

Consequences for acceptance:

- Expect **two** drain transactions, not one. The state machine's
  `drain_verified` step is recorded once, after the sweep, with the
  sweep's txHash.
- The total drain cost is two transfer fees (~501 NRG each).
- If the live rate at broadcast time differs from the estimate by more
  than ~3×, the first transfer is rejected and the executor doubles the
  reserve and retries — record that if it happens.

## 4. Energy and fee expectations (estimates, not guarantees)

| Operation | Total energy (NRG) | Estimated fee @ 8000 µCCD/NRG |
| --- | --- | --- |
| Transfer (drain, each) | ~501 | ~4,008,000 µCCD (~4.01 CCD) |
| UpdateCredentialKeys (rotation) | measured at runtime | totalEnergy × 8000 µCCD |
| UpdateCredentials (containment) | ~55,368 | ~442,944,000 µCCD (~443 CCD) |

Record the actual energy and fee observed per transaction; a large
deviation from the estimate is a finding, not a failure, unless the
executor mis-reports it.

## 5. Results table (fill in during acceptance)

| Step | Tx hash | CCDExplorer link | Observed chain state | Executor result | Pass? |
| --- | --- | --- | --- | --- | --- |
| A rotation | | | cred 0 key = new key | verified | |
| A negative | | | key unchanged, rejected CredentialHolderDidNotSign | refused / failed | |
| B drain (tx 1) | | | balance after tx 1 | — | |
| B drain (sweep) | | | balance 0; safe received B − 2 fees | verified | |
| C top-up | | | balance ≥ 500 CCD | — | |
| C containment | | | threshold 2, 3 credentials | verified | |
| D reconcile | | | finalized/pending, no duplicate | — | |

## 6. Open questions the acceptance must answer

1. **Node kind strings**: the verifier maps `updateCredentialKeys` /
   `updateCredentials` / `transfer` from the node's `transactionType`
   field, following the reading in `confirmStep1Attempt`. Confirm the live
   strings match; an unrecognized kind must stay `unknown`, never success.
2. **Reject reason shapes**: confirm the live `rejectReason` object shape
   for `InsufficientFunds` / `CredentialHolderDidNotSign` /
   `NonSequenceNumber` matches the `{ tag }` reading.
3. **Real CDI**: the containment step needs a real signed CDI from the
   owner's identity; the mock fixture only proves the builder path.
4. **Fee rate at broadcast time**: record the actual rate implied by the
   observed fees; update the estimate if it has drifted.
5. **Energy totals**: record the actual total energy of the rotation and
   containment transactions.

## 7. What was NOT done

- No Testnet broadcast has been performed for this acceptance. No
  transaction hash in this repo is a live acceptance hash, and acceptance
  stays pending until a dedicated acceptance account is provisioned and each
  step is separately authorized.
- No production deployment, restart, wallet mutation, or credential change.
- No Mainnet anything.
