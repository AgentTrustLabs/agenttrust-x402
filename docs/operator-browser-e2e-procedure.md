# Operator browser E2E procedure (real Concordium Browser Wallet)

This procedure is how the owner authorization flow is checked in a real
browser with the real Concordium Browser Wallet extension, on the operator's
own laptop. It is the only basis for claiming an owner browser E2E pass.
Automated tests and staging automation without an owner session cover the UI
state machine and fail-closed behaviour only; they must never be reported as
real-extension or owner-session evidence.

## Current status

Staging automation (loopback staging, no owner session) and the owner-laptop
browser check are separate results and must be reported separately:

| Check | Result |
|---|---|
| Staging S1 — app load | PASS, 6/6, zero page errors |
| Staging S2 — Agents page | Partial — owner-gated; without an owner session it reports unavailable |
| Staging S3 — A2A receipts | PASS — honest unavailable state, fail-closed without a session |
| Staging S4 — commerce preflight | PASS — fail-closed without an owner session |
| Staging request guard | 84 requests, all GET, zero payment/send/session/vault mutations |
| Owner-laptop E2E with the real extension | PENDING — not yet run to a complete evidence record |
| Eight wallet session scenarios | PENDING — no earlier claim for them is substantiated (0 of 8); none is carried forward as evidence |

Until the procedure below is run on the operator laptop and recorded with the
complete evidence fields listed under "Recording evidence", the owner browser
E2E status is PENDING. A partial record, a screenshot on its own, or staging
automation results do not raise that status.

## Environment required

- A browser (desktop Chrome/Brave/Firefox or the wallet-supported browser)
  with the official Concordium Browser Wallet extension installed.
- The extension unlocked, with the owner account (Agent #1004 owner) selected
  on Concordium Testnet.
- Network access to the staging site. The staging site is loopback-only on
  the VPS; from the operator laptop use an SSH tunnel:

      ssh -i <key> -L 8877:127.0.0.1:8877 <user>@<vps>
      # then open http://127.0.0.1:8877/app.html locally

## Steps

1. Open the app. Confirm the landing page and app shell load with no console
   errors about a missing wallet helper (the page must show the honest
   "no wallet" state until you connect, never a fake connected state).
2. Click **Connect Wallet** in the header.
3. In the extension popup, approve the connection for the Testnet owner
   account. Confirm the site shows that exact account (full address) and
   Agent 1004 after connection.
4. If a re-authentication confirmation appears, read the registered signer
   and challenge expiry on the page, then click **Confirm** on the page and
   approve the signature request in the extension.
5. Confirm the wallet status reaches a validated session state. Confirm the
   header shows the owner account — the owner is the authorization identity,
   never the payment sender.
6. Open Agents. Confirm Agent #1004 is listed from live API data, and that
   the Agent Wallet sender shown (32Vs...) is distinct from the owner.
7. Open the A2A page. Confirm commerce receipts and the preflight panel load
   from the API (live fields; anything unavailable must say so honestly).
   Confirm nothing is labelled SETTLED without transaction + block evidence.
8. Run the commerce preflight panel with the recipient account and a small
   amount. Confirm fee, sender debit, sponsor fee, blockers and policy state
   are shown as a plan (unsigned), never as a sent payment.
9. Click Disconnect. Confirm the local session clears.
10. Reconnect (extension still connected) and confirm a fresh session is
    established through the same challenge flow.
11. Switch the selected account in the extension to a different account.
    Confirm the site does not silently keep trusting the old session for the
    new account (session clears or re-verifies, per the wallet state machine).

## What must never happen

- The site must never ask for a private key, seed phrase, or passphrase.
- The browser must never call a payment/send API during this procedure.
- No transaction is signed or broadcast by this procedure. Owner connection
  and identity proof are the only wallet interactions allowed.

## Recording evidence

A run counts as evidence only when the record contains all of:

- full date and time, with timezone;
- the exact commit/build under test and the staging address used;
- browser name/version and extension name/version;
- agent, network, and the owner account shown (public address only — never a
  seed phrase, private key, or passphrase);
- each step's observed result, in order, including deviations and failures;
- where the supporting artifacts are kept (screenshots or status text, and
  how any server-side correlation was obtained).

If any field is missing, the maximum status for that run is PENDING
(unverified), however the run appeared to go. Report this procedure
separately from automated tests and from staging automation.

## Owner session check

No part of this check is already established, and no step may be skipped on
the basis of an earlier ownership-proof or session claim. Run it in full, in
order, starting from whatever state the browser and extension are actually
in:

1. Open `http://127.0.0.1:8877/app.html` (via the SSH tunnel above) in a
   browser with the official extension installed.
2. If the extension is not already connected to the owner account, connect
   it first. Then click **Connect Wallet**. The app requests a fresh
   re-authentication challenge from the server. Read the registered signer
   and expiry on the page.
3. Click **Confirm** on the page, then approve the signature request in the
   extension. This signs only the app re-authentication message — no payment
   or transaction signing is involved.
4. Confirm the wallet status reaches the validated session-active state and
   the header shows the owner account (`4dWn...`). The owner remains the
   authorization identity; the Agent Wallet sender (`32Vs...`) is unchanged.
5. Record the complete evidence fields listed under "Recording evidence". A
   screenshot of the session-active header state is one artifact within that
   record, not sufficient evidence on its own.
6. Only if the step 5 record shows success: Disconnect (status must clear),
   reconnect (fresh challenge required), then switch the extension account
   to an unrelated account and confirm the site does not keep the old session
   for the new account.

If the extension cannot connect the owner account, or any step fails, stop
and record that as the result. Do not report a session success that was not
observed in this run.

## Evidence record (operator browser, real extension)

No complete, build-bound evidence record is on file yet. Every step below is
PENDING until an owner-laptop run is recorded with all the fields required
above. Earlier observations that lack a full date, browser/extension
versions, the commit/build, or artifact locations are not carried forward as
evidence for the current build.

| Step | Status | Evidence required |
|---|---|---|
| Provider detected (real extension) | PENDING | Recorded run showing the real extension detected, with browser/extension versions |
| Account connected / owner matched | PENDING | Full owner address shown, matching the Agent #1004 owner on Testnet |
| Challenge signed (real wallet) | PENDING | Extension approval of the app challenge, recorded in step order |
| Server signature verification | PENDING | Server-side result for the same run; no secret read or shown |
| App reauthentication / session-active | PENDING | Session-active status with header owner, agent, and network in dated artifacts |
| Server API correlation | PENDING | Read-only correlation tied to the same run, build, and time window |
| Disconnect (server-side revoke) | PENDING | Local session cleared and server-side revoke recorded for the same run |
| Reconnect (new session + new challenge) | PENDING | New challenge and new session after disconnect, in the same run record |
| Account switch to an unrelated account (UI fail-closed) | PENDING | UI fail-closed state for the unrelated account plus server-side state for the same window |

Notes:
- A screenshot is evidence at capture time only, and only within a complete
  record.
- Disconnect and reconnect need the server-side event order for the same run
  (revoke of the prior session, then creation of a new session), not a
  screenshot alone.
- Account switch: temporal correlation between the UI switch and a session
  revoke is not causal proof. Record both the UI state and the server state,
  and label the causal attribution accordingly; if the store records no
  switch-specific event, say so in the record.
