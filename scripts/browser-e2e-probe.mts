/**
 * Browser E2E probe for staged commerce pages.
 *
 * Runs REAL Chromium, loads the staging website, walks the pages the
 * commerce flow uses, and records what the DOM actually shows. It never
 * signs, broadcasts, unlocks, or submits a payment. It reports exactly
 * which steps were possible in this environment; an absent Browser Wallet
 * extension is recorded as absent (a session-dependent step is then
 * BLOCKED, never faked).
 *
 *   node scripts/browser-e2e-probe.mts [--url http://127.0.0.1:8877/]
 */
import { chromium } from 'playwright-core';

const base = process.argv.includes('--url') ? process.argv[process.argv.indexOf('--url') + 1]! : 'http://127.0.0.1:8877/';
const steps: Array<{ step: string; result: string; detail: string }> = [];
const note = (step: string, result: string, detail: string): void => {
  steps.push({ step, result, detail });
  console.log(`${result} ${step} — ${detail}`);
};

const browser = await chromium.launch({ executablePath: '/home/ubuntu/.cache/ms-playwright/chromium-1234/chrome-linux/chrome', args: ['--no-sandbox'] });
const page = await browser.newPage();
const pageErrors: string[] = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(new URL('/', base).href, { waitUntil: 'load', timeout: 30000 });
note('01 website opens', 'PASS', `title="${await page.title()}"`);

const provider = await page.evaluate(async () => {
  const w = window as unknown as Record<string, unknown>;
  return {
    hasConcordium: '__concor' in w || 'concordium' in w,
    hasHelpers: 'concordiumHelpers' in w,
    keys: Object.keys(w).filter((k) => k.toLowerCase().includes('concord')),
  };
});
note('02 Browser Wallet extension', provider.hasConcordium || provider.hasHelpers ? 'PRESENT' : 'ABSENT',
  `concordium=${provider.hasConcordium} helpers=${provider.hasHelpers} keys=${JSON.stringify(provider.keys)}`);

// Agents page (hash route used by the SPA).
await page.goto(new URL('/app.html#/agents', base).href, { waitUntil: 'load', timeout: 30000 }).catch(() => undefined);
await page.waitForTimeout(4000);
const agentsText = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? '');
note('03 Agents page renders', agentsText.length > 50 ? 'PASS' : 'CHECK', `chars=${agentsText.length} has1004=${agentsText.includes('1004')}`);

// A2A page: commerce receipts + preflight panel presence.
await page.goto(new URL('/app.html#/a2a', base).href, { waitUntil: 'load', timeout: 30000 }).catch(() => undefined);
await page.waitForTimeout(5000);
const a2a = await page.evaluate(() => {
  const body = document.getElementById('commerce-receipts-body');
  const pre = document.getElementById('commerce-preflight-result');
  return {
    receiptsPanel: body !== null,
    receiptsText: body?.textContent?.trim().slice(0, 200) ?? null,
    preflightPanel: pre !== null,
    preflightText: pre?.textContent?.trim().slice(0, 200) ?? null,
    settledClaim: (document.body?.innerText ?? '').includes('SETTLED · CHAIN VERIFIED'),
  };
});
note('04 Commerce receipts panel', a2a.receiptsPanel ? 'PASS' : 'FAIL', `text="${a2a.receiptsText}"`);
note('05 Preflight panel', a2a.preflightPanel ? 'PASS' : 'FAIL', `text="${a2a.preflightText}"`);
note('06 No false SETTLED without evidence', a2a.settledClaim ? 'CHECK' : 'PASS', `settledClaimPresent=${a2a.settledClaim}`);

note('07 Owner session + preflight run', provider.hasConcordium ? 'CHECK' : 'BLOCKED',
  provider.hasConcordium
    ? 'extension present (manual session steps still required)'
    : 'no Browser Wallet extension in this browser profile: owner-session steps cannot run');

console.log(JSON.stringify({ steps, pageErrors: pageErrors.slice(0, 5) }, null, 2));
await browser.close();
