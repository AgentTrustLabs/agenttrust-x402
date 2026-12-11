/**
 * Commerce receipts and preflight rendering for the A2A page.
 *
 * Everything shown comes from the API response; a task without settled
 * chain evidence is rendered as pending, never as paid. The preflight panel
 * is a PLAN (unsigned): it shows blockers, never a "sent" state.
 */

/**
 * @param {{
 *   taskId: string, skillId: string, providerAgentId: string,
 *   callerAgentId: string, paymentStatus: string, settled: boolean,
 *   chainVerified: boolean, txHash: string | null,
 *   amountMicroCcd: string | null, payTo: string | null,
 *   sender: string | null, network: string | null, taskState: string,
 * }} r
 * @returns {string}
 */
export function receiptRow(r) {
  const state = r.settled
    ? '<span class="badge badge-ok">SETTLED · CHAIN VERIFIED</span>'
    : r.chainVerified
      ? '<span class="badge badge-warn">CHAIN EVIDENCE · NOT SETTLED</span>'
      : `<span class="badge badge-warn">${escapeHtml(r.paymentStatus.toUpperCase())}</span>`;
  const tx = r.txHash
    ? `<a href="https://testnet.ccdscan.io/transactions/${encodeURIComponent(r.txHash)}" target="_blank" rel="noopener noreferrer">${escapeHtml(shorten(r.txHash))}</a>`
    : '—';
  return `<tr>
    <td>${escapeHtml(shorten(r.taskId))}</td>
    <td>${escapeHtml(r.skillId)}</td>
    <td>${escapeHtml(r.providerAgentId)}</td>
    <td>${escapeHtml(r.callerAgentId)}</td>
    <td>${escapeHtml(r.amountMicroCcd ?? '—')}</td>
    <td>${tx}</td>
    <td>${escapeHtml(r.sender ? shorten(r.sender) : '—')}</td>
    <td>${escapeHtml(r.network ?? '—')}</td>
    <td>${state}</td>
    <td>${escapeHtml(r.taskState)}</td>
  </tr>`;
}

/**
 * @param {{
 *   verdict: string, blockers: string[], notes: string[],
 *   amountMicroCcd: string, estimatedFeeMicroCcd: string,
 *   totalDebitMicroCcd: string, balanceAfterMicroCcd: string | null,
 *   sender: string | null, recipient: string,
 * } | null} plan
 * @param {{
 *   unsigned: boolean, signed: boolean, broadcast: boolean, settled: boolean,
 * } | null} extra
 * @returns {string}
 */
export function preflightPanel(plan, extra) {
  if (!plan) return '<p style="color:var(--text-secondary)">No preflight yet.</p>';
  const badge = plan.verdict === 'READY'
    ? '<span class="badge badge-ok">READY</span>'
    : '<span class="badge badge-err">BLOCKED</span>';
  const gate = extra
    ? `<div style="font-size:12px;color:var(--text-secondary)">unsigned=${extra.unsigned} · signed=${extra.signed} · broadcast=${extra.broadcast} · settled=${extra.settled}</div>`
    : '';
  const blockers = plan.blockers.length
    ? `<ul style="margin:6px 0 0 16px;font-size:12.5px">${plan.blockers.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`
    : '';
  const notes = plan.notes.length
    ? `<ul style="margin:6px 0 0 16px;font-size:12.5px;color:var(--text-secondary)">${plan.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
    : '';
  return `${badge}
    <div style="margin-top:8px;font-size:12.5px;line-height:1.7">
      sender ${escapeHtml(plan.sender ?? 'unknown')} → ${escapeHtml(plan.recipient)}<br>
      amount ${escapeHtml(plan.amountMicroCcd)} µCCD · sender debit ${escapeHtml(plan.senderDebitMicroCcd ?? plan.totalDebitMicroCcd)} µCCD · sponsor fee ${escapeHtml(plan.sponsorFeeMicroCcd ?? plan.estimatedFeeMicroCcd)} µCCD<br>
      balance after: ${escapeHtml(plan.balanceAfterMicroCcd ?? 'unknown')} µCCD
    </div>${gate}${blockers}${notes}`;
}

/** @param {string} v @returns {string} */
function shorten(v) {
  return v.length > 18 ? `${v.slice(0, 8)}…${v.slice(-6)}` : v;
}

/** @param {string} v @returns {string} */
function escapeHtml(v) {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
