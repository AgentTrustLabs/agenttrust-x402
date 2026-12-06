/**
 * Receive QR tests (`web/qrcode.js`, `web/build.mjs`,
 * `web/prototype-v5-6.html` — `loadQrCodeLib` / `renderReceiveQrCode`).
 *
 * The QR library is the vendored davidshimjs qrcodejs (MIT, zero
 * dependencies), copied to dist by the build. The page loads it lazily
 * on the first Receive open; the render is exercised in a
 * capability-free vm with a fake QRCode constructor (happy path) and
 * with a failing script load (fallback text, never a broken code).
 * No network, no chain, no broadcast.
 *
 * Run: node node_modules/tsx/dist/cli.mjs test/receive-qr.test.mts
 */

import { eq, ok, notOk } from './helpers.mjs';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CapabilityFreeSession } from './vm-sandbox.mjs';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const html = readFileSync(join(process.cwd(), 'web/prototype-v5-6.html'), 'utf8');
const buildSrc = readFileSync(join(process.cwd(), 'web/build.mjs'), 'utf8');
const qrSrc = readFileSync(join(process.cwd(), 'web/qrcode.js'), 'utf8');

function extractFrom(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let j = source.indexOf('{', start); j < source.length; j++) {
    if (source[j] === '{') depth++;
    else if (source[j] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const ADDR = '32VsMpTYVive9NbxYWdZw8AE5YYxNbkxmXfqocvUJaU7XdDU2E';

function makeQrSession(happy: boolean) {
  const preamble = happy
    ? `
function FakeQRCode(el, opts) { el.qrOpts = opts; }
FakeQRCode.CorrectLevel = { M: 1 };
const window = { QRCode: FakeQRCode };
const document = {
  createElement: function (tag) { return { tagName: tag, setAttribute: function () {}, appendChild: function () {} }; },
  head: { appendChild: function () {} },
};
`
    : `
const window = {};
const document = {
  createElement: function (tag) { return { tagName: tag, src: '', onload: null, onerror: null, setAttribute: function () {}, appendChild: function () {} }; },
  head: { appendChild: function (el) { if (typeof el.onerror === 'function') el.onerror(); } },
};
`;
  const driver = happy
    ? `async function __qrProbe() {
      const mount = { dataset: {}, innerHTML: '', textContent: '', appendChild: function (c) { this.child = c; } };
      const panel = { querySelector: function () { return mount; } };
      renderReceiveQrCode(panel, '${ADDR}');
      await Promise.resolve();
      await Promise.resolve();
      return { renderedFor: mount.dataset.qrRenderedFor || null, qrText: mount.qrOpts ? mount.qrOpts.text : null, qrWidth: mount.qrOpts ? mount.qrOpts.width : null, fallback: mount.textContent };
    }`
    : `async function __qrProbe() {
      const mount = { dataset: {}, innerHTML: '', textContent: '', appendChild: function (c) { this.child = c; } };
      const panel = { querySelector: function () { return mount; } };
      renderReceiveQrCode(panel, '${ADDR}');
      await Promise.resolve();
      await Promise.resolve();
      return { renderedFor: mount.dataset.qrRenderedFor || null, fallback: mount.textContent };
    }`;
  const session = new CapabilityFreeSession({
    sources: [preamble, 'let qrCodeLibPromise = null;', extractFrom(html, 'loadQrCodeLib'), extractFrom(html, 'renderReceiveQrCode'), driver],
    exports: ['__qrProbe'],
    data: {},
    free: ['document', 'window', 'qrCodeLibPromise', 'loadQrCodeLib', 'renderReceiveQrCode'],
  });
  return {
    probe: async () => (await session.callAsync('__qrProbe', [])).value as Record<string, unknown>,
  };
}

test('01. vendored QR library is the MIT qrcodejs, copied to dist by the build', () => {
  ok(existsSync(join(process.cwd(), 'web/qrcode.js')), 'web/qrcode.js exists');
  ok(statSync(join(process.cwd(), 'web/qrcode.js')).size > 30000, 'vendored file is the full library, not a stub');
  ok(qrSrc.includes('Licensed under the MIT license'), 'MIT license header intact');
  ok(qrSrc.includes('QRCode.CorrectLevel'), 'constructor API present');
  ok(buildSrc.includes("copyFileSync(join(root, 'qrcode.js'), join(root, 'dist', 'qrcode.js'))"), 'build copies qrcode.js to dist');
  ok(buildSrc.includes('davidshimjs qrcodejs, MIT'), 'build log names the vendored library');
});

test('02. Receive open renders a 180px QR of the full address', async () => {
  const r = await makeQrSession(true).probe();
  eq(r.renderedFor, ADDR, 'mount marked rendered for this address');
  eq(r.qrText, ADDR, 'QR encodes the full confirmed address');
  eq(r.qrWidth, 180, 'QR renders at 180px');
  eq(r.fallback, '', 'no fallback text on success');
});

test('03. a failed library load falls back to text, never a broken code', async () => {
  const r = await makeQrSession(false).probe();
  eq(r.renderedFor, null, 'nothing marked rendered when the lib fails');
  eq(r.fallback, 'QR code unavailable — use the address above.', 'fallback text names the address above');
});

test('04. page wires the QR lazily and caps it at the card width', () => {
  const cardSrc = extractFrom(html, 'agentWalletCardHtml');
  ok(cardSrc.includes('data-wallet-qr-for'), 'card renders a QR mount in the receive panel');
  ok(cardSrc.includes('data-qr-address'), 'mount carries the address for the lazy render');
  const bindSrc = extractFrom(html, 'bindWalletCardActions');
  ok(bindSrc.includes('renderReceiveQrCode(panel,'), 'Receive open renders the QR');
  ok(bindSrc.includes('if (!panel.hidden)'), 'QR renders only when the panel opens');
  const loadSrc = extractFrom(html, 'loadQrCodeLib');
  ok(loadSrc.includes("s.src = 'qrcode.js'"), 'lib loads from the vendored file');
  ok(loadSrc.includes('qrCodeLibPromise'), 'lib load is cached across opens');
  ok(html.includes('[data-wallet-qr-for] canvas,'), 'CSS caps the rendered canvas');
  ok(html.includes('max-width: 100%'), 'rendered QR can never exceed its mount');
});

// ── runner ──────────────────────────────────────────────────────────────

let failed = 0;
let n = 0;
for (const [name, fn] of tests) {
  n++;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String((e as Error)?.message ?? e).replace(/\n/g, '\n       ')}`);
  }
}
console.log(`\nreceive-qr: ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
