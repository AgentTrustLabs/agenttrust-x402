/** Owner/provider role labels on the Wallet page must not lie. */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, eq, notOk } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('01. provider account is not labelled owner', () => {
  notOk(html.includes('Reference Owner Account (Token #1004)'), 'stale owner label removed');
  ok(html.includes('id="wallet-provider-account-label"'), 'provider label has live element');
  ok(html.includes('payment recipient — not the owner'), 'role distinction explicit');
});

test('02. My Agents accepts server-confirmed owner without a pairing session', () => {
  ok(html.includes('agentPageAccess'), 'owner-authorized page access helper exists');
  const marker = "const owner || owner.state !== 'session-active'";
  notOk(html.includes(marker), 'old session-only gate removed');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}`); console.error(err); }
}
console.log(`\nagent-a-owner-role-label: ${tests.length - failed}/${tests.length} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
