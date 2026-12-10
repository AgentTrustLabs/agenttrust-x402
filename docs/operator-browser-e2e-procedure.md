# Operator browser E2E procedure (real Concordium Browser Wallet)

This procedure proves the owner authorization flow in a real browser with the
real Concordium Browser Wallet extension. It is the only valid way to claim
"Browser E2E PASS". The automated mock-extension test
(`test/browser-extension-mock.test.mts`) covers the UI state machine only and
must never be reported as real-extension evidence.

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

Record: browser + extension version, date/time, each step's observed result
(screenshot or status text), and any deviation. Report this procedure
separately from the mock-extension automated test.

## Session continuation (do not repeat the ownership proof)

Provider detection, account matching, challenge signing, and server-side
signature verification for the ownership-proof flow are already proven
(evidence reconciliation). The only remaining gap is the application session
on `app.html`. Starting point: the same browser, extension still connected
to the owner account. Do NOT redo the ownership-proof page.

Minimum operator actions, in order:

1. Open `http://127.0.0.1:8877/app.html` (via the SSH tunnel above) in the
   browser that already has the extension connected to the owner account.
2. Click **Connect Wallet**. The app requests a fresh re-authentication
   challenge from the server (this is the app's own challenge, not the
   ownership proof). Read the registered signer and expiry on the page.
3. Click **Confirm** on the page, then approve the signature request in the
   extension. This signs only the app re-authentication message — no payment
   or transaction signing is involved.
4. Confirm the wallet status reaches the validated session-active state and
   the header shows the owner account (`4dWn...`). The owner remains the
   authorization identity; the Agent Wallet sender (`32Vs...`) is unchanged.
5. Report back: the wallet status text after approval, and whether the
   header account matches the owner. A screenshot of the session-active
   header state is sufficient evidence for this step.
6. Only if step 5 succeeds: Disconnect (status must clear), reconnect
   (fresh challenge required), then switch the extension account to an
   unrelated account and confirm the site does not keep the old session for
   the new account.

If the extension session from the earlier proof is no longer connected, just
connect the owner account in the extension first (normal extension connect;
no ownership-proof page needed), then continue at step 2.

## Evidence record (operator browser, real extension)

Recorded from operator-provided evidence and read-only server correlation:

| Step | Status | Basis |
|---|---|---|
| Provider detected (real extension) | VERIFIED | Operator browser run; ownership-proof flow completed |
| Account connected / OWNER_MATCHED (address) | VERIFIED | `MATCH expected owner` from the registration-signing page |
| Challenge signed (real wallet) | VERIFIED | Ownership-proof flow; nonce consumed in the local ledger only after a valid signature |
| Server signature verified | VERIFIED | Official `verifyMessageSignature` against on-chain credentials (ownership-proof flow) |
| App reauthentication / session-active | VERIFIED BY OPERATOR SCREENSHOT | Screenshot shows session-active, remaining 3600s, owner 4dWn..., agent 1004, Testnet, owner+delegate AUTHORIZED |
| Server API correlation | VERIFIED | Read-only session store: latest session for 4dWn.../1004/Testnet active, TTL 3600s, pairing matches the #1004 pairing; no secret read or shown |
| Disconnect (server-side revoke) | VERIFIED | Session store: prior session revoked at the disconnect second; event `revoked` recorded |
| Reconnect (new session + new challenge) | VERIFIED | New session id issued seconds later with a fresh 3600s TTL; screenshot expiry advanced accordingly (09:00:41 -> 09:04:31 UTC) |
| Account switch to an unrelated account (UI fail-closed) | VERIFIED BY OPERATOR SCREENSHOT | Screenshot at 15:14 local: connected account 3o2gp4jw..., registry owner stays 4dWn..., wrong_signer, CONNECTED (UNVERIFIED), SESSION: NO SESSION, signing disabled. Server correlation: the owner's prior session was revoked 32s after creation in the same window, and no active session for agent 1004 exists for the other wallet. Temporal correlation only: the store has no switch-specific event, so the revoke's cause (switch vs manual disconnect in the same window) is not causally proven |

Notes:
- The screenshot is operator evidence at capture time. Server correlation was
  checked read-only afterwards (remaining time decreases thereafter).
- Disconnect and reconnect are verified by the server-side event order
  (revoke of the prior session, then creation of a new session id seconds
  later), not by the screenshot alone.
- Account switch: the UI behavior (wrong_signer, NO SESSION, signing
  disabled for the unrelated account) is verified by the operator screenshot.
  Server-side causal attribution remains PARTIAL: the owner's session was
  revoked in the same time window, but the store records no switch-specific
  event, so temporal correlation is not causal proof.
