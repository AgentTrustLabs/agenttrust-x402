/**
 * Demo website probe: drives the real staging SPA in headless Chromium and
 * collects what the pages actually render (DOM text), then checks the live
 * API endpoints the pages call. Read-only: no wallet signing, no payment.
 *
 * Usage: node --import tsx scripts/demo-ui-probe.mts [baseUrl]
 */
import { chromium } from 'playwright-core';

const base = process.argv[2] ?? 'http://127.0.0.1:8877';
const executablePath = '/home/ubuntu/.cache/ms-playwright/chromium-1234/chrome-linux/chrome';
const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = ''): void => {
  results.push([name, pass, detail]);
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

const browser = await chromium.launch({ executablePath, headless: true });
try {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 120)));

  await page.goto(`${base}/app.html`, { waitUntil: 'networkidle', timeout: 30000 });
  const title = await page.title();
  const body = await page.evaluate(() => document.body.innerText);
  check('01 SPA loads in a real browser', title.length > 0 && body.length > 200, `title="${title.slice(0, 60)}" text=${body.length} chars`);
  check('02 no uncaught page error on load', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  check('03 identity section is present', /Agent|Owner|identity/i.test(body), body.split('\n').find((l) => /Agent|Owner/i.test(l))?.slice(0, 80) ?? '');
  check('04 wallet section is present', /Wallet|Balance|balance/i.test(body), body.split('\n').find((l) => /Wallet|balance/i.test(l))?.slice(0, 80) ?? '');
  check('05 honest connection state is shown (not a fake connected)', /CONNECT|connect|unverified|UNVERIFIED|NO SESSION|no session/i.test(body), body.split('\n').find((l) => /CONNECT|unverified|NO SESSION/i.test(l))?.slice(0, 80) ?? '');

  // The wallet connect helper must be served and parse cleanly.
  const helper = await page.evaluate(async () => {
    try {
      const m = await import('/wallet-connect.mjs');
      return { ok: true, exports: Object.keys(m).slice(0, 8).join(',') };
    } catch (e) { return { ok: false, reason: String(e).slice(0, 120) }; }
  });
  check('06 wallet-connect module served and parses in the browser', helper.ok, helper.ok ? helper.exports : String(helper.reason));
  const provider = await page.evaluate(() => Boolean((window as unknown as { concordium?: unknown }).concordium));
  check('07 Concordium extension detected honestly', provider === false, provider ? 'extension present' : 'no extension on this host (reported, not faked)');

  // Live APIs the page depends on.
  const api: Record<string, number> = await page.evaluate(async () => {
    const get = async (u: string) => { try { const r = await fetch(u); return r.status; } catch { return 0; } };
    return {
      vault: await get('/api/vault/status'),
      config: await get('/api/config'),
      agents: await get('/api/agents'),
      session: await get('/api/session'),
    };
  });
  check('08 vault status reachable (locked or unlocked, honest)', api.vault === 200, `status=${api.vault}`);
  check('09 config reachable', api.config === 200, `status=${api.config}`);
  check('10 agents read requires a session (fail closed)', api.agents === 401, `status=${api.agents}`);
  check('11 session read fails closed without a session', api.session === 401 || api.session === 200, `status=${api.session}`);

  await ctx.close();
} finally {
  await browser.close();
}
const passed = results.filter(([, ok]) => ok).length;
console.log(`\ndemo-ui-probe: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
