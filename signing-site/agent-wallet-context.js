/**
 * Agent Wallet Approval page — iframe side of the embedded wallet bridge.
 *
 * This page is the approval UI for agent-wallet signing requests. It is a
 * distinct page from the owner registration page (index.html, CIS-8004
 * registration via the Browser Wallet extension) and from the pairing page
 * (pair.html): those serve the owner; this page serves one agent wallet's
 * signing requests from an embedding parent page.
 *
 * Flow:
 *   1. The parent posts a signing request to this frame. The origin is
 *      checked against ALLOWED_ORIGINS before anything else.
 *   2. The request is forwarded same-origin to the pairing server
 *      (`POST /api/agent-wallet/request`), which validates it and mints a
 *      single-use approval token. The token stays in this page's memory;
 *      it is never posted to the parent, so the parent cannot approve its
 *      own request.
 *   3. The transaction summary is rendered. Nothing is signed until the
 *      user clicks Approve.
 *   4. Approve / Reject posts the decision same-origin to
 *      `POST /api/agent-wallet/decision`. On approval the server signs
 *      the digest next to the encrypted vault and returns the signed
 *      transaction; this page posts that response back to the parent
 *      origin and nothing else.
 *
 * No key material ever passes through this page: only the (public)
 * transaction JSON in, and the signed transaction JSON out. No private
 * key, seed, or recovery phrase is displayed, logged, or sent anywhere.
 */

'use strict';

// Origins allowed to embed this page and ask it to sign. Exact strings,
// no wildcard. Deployment sets this list to the origins that host the
// parent page; loopback entries cover local development, and the
// production dashboard origin is the site linked from the dashboard
// itself ("Production site"). The pairing server enforces the same list
// server-side (AGENTTRUST_AGENT_WALLET_ALLOWED_ORIGINS) — both lists
// must name a parent origin before it can sign.
const ALLOWED_ORIGINS = [
  'http://127.0.0.1:4518',
  'http://localhost:4518',
  'http://127.0.0.1:4517',
  'http://localhost:4517',
  'https://wallet.sabokun.my.id',
];

const statusEl = document.getElementById('status');
const detailsEl = document.getElementById('details');
const approveBtn = document.getElementById('approve');
const rejectBtn = document.getElementById('reject');

let current = null; // { requestId, sessionId, nonce, parentOrigin, approvalToken }

function setStatus(text) {
  statusEl.textContent = text;
}

// Estimated sponsor fee for the unsigned transaction, in CCD. The
// Estimated sponsor fee in CCD, computed server-side from live chain
// exchange parameters and carried on summary.feeEstimateMicroCcd.
// No live figure arrived -> Unavailable, never a guessed rate. The
// cell is labelled an estimate; it is never the charged fee.
function formatFeeEstimateCcd(summary) {
  const raw = summary && typeof summary === 'object' ? summary.feeEstimateMicroCcd : null;
  const n = Number(raw);
  if (raw === null || raw === undefined || !Number.isFinite(n) || n < 0) return 'Unavailable — live fee data missing';
  return '~' + (n / 1000000).toFixed(2) + ' CCD (estimate, live chain parameters)';
}

// Transaction expiry is a unix timestamp in seconds; show it as a
// human date and time. The raw seconds stay in the title attribute.
function formatExpiry(expiry) {
  const s = Number(expiry);
  if (!Number.isFinite(s) || s <= 0) return 'Not available';
  return new Date(s * 1000).toLocaleString();
}

function showSummary(summary, requestId) {
  document.getElementById('f-sender').textContent = summary.sender;
  document.getElementById('f-recipient').textContent = summary.recipient;
  document.getElementById('f-amount').textContent = summary.amountMicroCcd + ' microCCD';
  document.getElementById('f-sponsor').textContent = summary.sponsor;
  const expiryEl = document.getElementById('f-expiry');
  expiryEl.textContent = formatExpiry(summary.expiry);
  expiryEl.title = String(summary.expiry);
  document.getElementById('f-energy').textContent = String(summary.energy);
  document.getElementById('f-fee').textContent = formatFeeEstimateCcd(summary);
  document.getElementById('f-request').textContent = requestId;
  detailsEl.hidden = false;
}

function postToParent(message) {
  if (!current) return;
  window.parent.postMessage(message, current.parentOrigin);
}

async function decide(decision) {
  if (!current) return;
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  setStatus(decision === 'approve' ? 'Signing…' : 'Rejecting…');
  try {
    const res = await fetch('/api/agent-wallet/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvalToken: current.approvalToken, decision }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      setStatus('Decision failed: ' + (body.error || res.status));
      postToParent({
        type: 'embedded-wallet/sign-transaction/response',
        requestId: current.requestId,
        sessionId: current.sessionId,
        nonce: current.nonce,
        approved: false,
        reason: body.error || 'decision_failed',
      });
      return;
    }
    setStatus(decision === 'approve' ? 'Signed. Answer sent to the parent page.' : 'Rejected. Answer sent to the parent page.');
    detailsEl.hidden = true;
    postToParent(body.response);
  } catch (e) {
    setStatus('Decision failed: ' + e.message);
  } finally {
    current = null;
  }
}

approveBtn.addEventListener('click', () => decide('approve'));
rejectBtn.addEventListener('click', () => decide('reject'));

window.addEventListener('message', async (event) => {
  // Origin validation first: ignore everything from other origins.
  if (!ALLOWED_ORIGINS.includes(event.origin)) return;
  const data = event.data;
  if (!data || data.type !== 'embedded-wallet/sign-transaction/request') return;
  if (current) {
    // One request at a time: refuse a second request while one is pending.
    window.parent.postMessage({
      type: 'embedded-wallet/sign-transaction/response',
      requestId: data.requestId,
      sessionId: data.sessionId,
      nonce: data.nonce,
      approved: false,
      reason: 'request_already_pending',
    }, event.origin);
    return;
  }
  setStatus('Checking the signing request…');
  try {
    const res = await fetch('/api/agent-wallet/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        origin: event.origin,
        requestId: data.requestId,
        sessionId: data.sessionId,
        nonce: data.nonce,
        txJson: data.txJson,
      }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      setStatus('Request refused: ' + (body.error || res.status));
      window.parent.postMessage({
        type: 'embedded-wallet/sign-transaction/response',
        requestId: data.requestId,
        sessionId: data.sessionId,
        nonce: data.nonce,
        approved: false,
        reason: body.error || 'request_refused',
      }, event.origin);
      return;
    }
    current = {
      requestId: body.requestId,
      sessionId: body.sessionId,
      nonce: body.nonce,
      parentOrigin: event.origin,
      approvalToken: body.approvalToken,
    };
    setStatus('Review the transaction, then approve or reject it.');
    showSummary(body.summary, body.requestId);
  } catch (e) {
    setStatus('Request failed: ' + e.message);
  }
});
