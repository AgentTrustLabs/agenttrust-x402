/**
 * UI polish tokens (2026-12-05) — paint-only visual refinement, light + dark.
 *
 * Static assertions on `web/prototype-v5-6.html` only: the elevation
 * tokens exist in both themes, the light canvas is distinct from card
 * surfaces, hero/KPI numerals use tabular figures, copy buttons share
 * the 150ms ease transition, and the protected layout floors asserted
 * by the older suites (status 57px/95px, hero 1.15em, badge 126px,
 * activity 46px, summary 57px, detail-status 38px) are still present.
 * No browser, no server, no live API. No existing test was changed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'web', 'prototype-v5-6.html'), 'utf8');

function styleBlock(): string {
  const m = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(m, 'page has one <style> block');
  return m[1] as string;
}

function lightRoot(css: string): string {
  const m = css.match(/:root\s*\{([\s\S]*?)\n    \}/);
  assert.ok(m, ':root token block present');
  return m[1] as string;
}

function darkRoot(css: string): string {
  const m = css.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\n    \}/);
  assert.ok(m, '[data-theme="dark"] token block present');
  return m[1] as string;
}

function polishBlock(css: string): string {
  const idx = css.indexOf('UI POLISH 2026-12-05');
  assert.ok(idx >= 0, 'polish block marker present');
  return css.slice(idx);
}

test('01. elevation tokens exist in both themes', () => {
  const css = styleBlock();
  for (const token of ['--shadow-card', '--card-top-highlight', '--hero-glow']) {
    assert.ok(lightRoot(css).includes(token), `light :root defines ${token}`);
    assert.ok(darkRoot(css).includes(token), `dark theme defines ${token}`);
  }
});

test('02. light canvas is distinct from card surface; dark surface is lifted off the base', () => {
  const css = styleBlock();
  const light = lightRoot(css);
  assert.match(light, /--bg-base:\s*#F8FAFC/);
  assert.match(light, /--bg-surface:\s*#FFFFFF/);
  assert.match(light, /--bg-subtle:\s*#F1F5F9/);
  const dark = darkRoot(css);
  assert.match(dark, /--bg-base:\s*#030712/);
  assert.match(dark, /--bg-surface:\s*#0D1C3D/);
  assert.match(dark, /--bg-surface-elevated:\s*#122449/);
});

test('03. hairline borders are semi-transparent in both themes', () => {
  const css = styleBlock();
  assert.match(lightRoot(css), /--border-hairline:\s*rgba\(15,\s*23,\s*42,\s*0\.08\)/);
  assert.match(darkRoot(css), /--border-hairline:\s*rgba\(148,\s*163,\s*184,\s*0\.16\)/);
});

test('04. hero and KPI numerals use tabular figures', () => {
  const css = styleBlock();
  const m = css.match(/\.wallet-hero-balance,[\s\S]*?\{([^}]*)\}/);
  assert.ok(m, 'numeral rule present');
  assert.ok((m[1] as string).includes('font-variant-numeric: tabular-nums'), 'tabular-nums set');
  for (const sel of ['.stat-value', '.at-kpi-strip strong', '.provider-metric-val']) {
    assert.ok((m[0] as string).includes(sel), `numeral rule covers ${sel}`);
  }
});

test('05. copy buttons share the 150ms ease transition and wallet copy has a hover state', () => {
  const css = polishBlock(styleBlock());
  const m = css.match(/\.btn-accent,[\s\S]*?\.at-dropdown-btn\s*\{([^}]*)\}/);
  assert.ok(m, 'shared control transition rule present');
  assert.ok((m[1] as string).includes('150ms ease'), 'transition is 150ms ease');
  assert.ok((m[0] as string).includes('.tx-copy-btn'), 'covers .tx-copy-btn');
  assert.ok((m[0] as string).includes('.wallet-copy-btn'), 'covers .wallet-copy-btn');
  assert.ok(css.includes('.wallet-copy-btn:hover'), '.wallet-copy-btn:hover exists');
});

test('06. protected layout floors are unchanged', () => {
  const css = styleBlock();
  for (const floor of [
    'min-height: 57px',
    'min-height: 95px',
    'min-height: 1.15em',
    'min-width: 126px',
    'min-height: 46px',
    'min-height: 38px',
  ]) {
    assert.ok(css.includes(floor), `protected floor present: ${floor}`);
  }
});

test('07. wallet hero carries the soft glow wash', () => {
  const css = polishBlock(styleBlock());
  const m = css.match(/\.wallet-hero\s*\{([^}]*)\}/);
  assert.ok(m, '.wallet-hero rule present');
  assert.ok((m[1] as string).includes('background-image: var(--hero-glow)'), 'hero glow applied');
});
