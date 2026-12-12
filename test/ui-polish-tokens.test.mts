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
 * Numbered section markers (.at-sec-num) were removed per the
 * operator-approved numbering fix: Test 09 no longer pins their size
 * and Test 10 asserts none remain while the protocol eyebrows stay.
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

test('08. nav icons are prominent: 22px, opacity .92, stroke-width 2', () => {
  const css = polishBlock(styleBlock());
  const m = css.match(/\.nav-icon\s*\{([^}]*)\}/);
  assert.ok(m, '.nav-icon rule present in the polish block');
  assert.ok((m[1] as string).includes('width: 22px'), 'nav icon is 22px');
  assert.ok((m[1] as string).includes('opacity: 0.92'), 'nav icon opacity is .92');
  assert.ok((m[1] as string).includes('stroke-width: 2'), 'nav icon stroke is 2');
  assert.ok(!html.includes('stroke-width="1.75"'), 'no 1.75 icon stroke remains');
  const icons = html.match(/class="nav-icon"[^>]*stroke-width="2"/g) ?? [];
  assert.equal(icons.length, 16, 'all 16 nav icons (11 rail + 4 mobile + 1 operator) use stroke-width 2');
});

test('09. icon classes exist at the mandated sizes and the emblem uses the hero glow', () => {
  const css = polishBlock(styleBlock());
  for (const [sel, size] of [
    ['.at-sec-icon', '22px'],
    ['.at-kpi-icon', '20px'],
    ['.at-btn-icon', '16px'],
    ['.at-empty-icon', '40px'],
    ['.at-status-ic', '14px'],
  ] as const) {
    const m = css.match(new RegExp(sel.replace('.', '\\.') + '\\s*\\{([^}]*)\\}'));
    assert.ok(m, `${sel} rule present`);
    assert.ok((m[1] as string).includes(`width: ${size}`), `${sel} is ${size}`);
  }
  const emblem = css.match(/\.at-emblem\s*\{([^}]*)\}/);
  assert.ok(emblem, '.at-emblem rule present');
  assert.ok((emblem[1] as string).includes('background-image: var(--hero-glow)'), 'emblem uses the hero glow token');
});

test('10. no numbered section marker remains; the protocol eyebrows are kept', () => {
  assert.ok(!html.includes('at-sec-num'), 'no .at-sec-num reference remains in the page');
  for (const n of ['02', '03', '04', '04b', '05', '06', '07', '08', '09', '10']) {
    assert.ok(html.includes(`<span class="eyebrow-label">${n} //`), `protocol eyebrow ${n} kept`);
  }
});

test('11. icon svgs share one vocabulary: 24x24, no fill, currentColor, stroke 2', () => {
  const svgs = html.match(/<svg class="at-(?:sec|kpi|btn|empty|status)-[^"]*"[^>]*>/g) ?? [];
  assert.ok(svgs.length > 100, `icon svgs present (found ${svgs.length})`);
  for (const tag of svgs) {
    for (const attr of ['viewBox="0 0 24 24"', 'fill="none"', 'stroke="currentColor"', 'stroke-width="2"']) {
      assert.ok(tag.includes(attr), `icon svg carries ${attr}: ${tag.slice(0, 80)}`);
    }
  }
});

test('12. primary buttons and copy buttons carry an icon', () => {
  assert.ok(html.includes('</svg>Refresh balance</button>'), 'Refresh balance has an icon');
  assert.ok(html.includes('</svg>Prepare &amp; Send</button>'), 'Prepare & Send has an icon');
  assert.ok(html.includes('</svg>Pay with x402</button>'), 'Pay with x402 has an icon');
  const copyWithIcon = (html.match(/<\/svg>Copy<\/button>/g) ?? []).length;
  const copyTotal = (html.match(/>Copy<\/button>/g) ?? []).length;
  assert.equal(copyTotal, 9, 'nine Copy buttons');
  assert.equal(copyWithIcon, copyTotal, 'every Copy button carries an icon');
  assert.ok(html.includes('class="brand-logo at-emblem"'), 'brand carries the shield emblem');
  assert.ok(html.includes('class="at-emblem" viewBox="0 0 320 240"'), 'hero shield carries the emblem');
});

test('13. status badges carry a status icon', () => {
  for (const cls of ['badge-live', 'badge-pending', 'badge-failed', 'badge-inconclusive', 'badge-demo']) {
    assert.ok(html.includes(`<span class="${cls}"><svg class="at-status-ic"`), `${cls} badges carry a status icon`);
  }
});

test('14. pending and failed badges follow theme tokens, not hardcoded light colors', () => {
  const css = styleBlock();
  const pending = css.match(/\.badge-pending\s*\{([^}]*)\}/);
  const failed = css.match(/\.badge-failed\s*\{([^}]*)\}/);
  assert.ok(pending, '.badge-pending rule present');
  assert.ok(failed, '.badge-failed rule present');
  assert.ok((pending[1] as string).includes('background: var(--warning-bg)'), 'pending background follows the theme token');
  assert.ok((pending[1] as string).includes('color: var(--warning)'), 'pending text follows the theme token');
  assert.ok((failed[1] as string).includes('background: var(--danger-bg)'), 'failed background follows the theme token');
  assert.ok((failed[1] as string).includes('color: var(--danger)'), 'failed text follows the theme token');
  assert.ok(!(pending[1] as string).includes('#FEF3C7'), 'pending has no hardcoded light background');
  assert.ok(!(failed[1] as string).includes('#FEE2E2'), 'failed has no hardcoded light background');
  const dark = darkRoot(css);
  for (const token of ['--warning: #FDE68A', '--warning-bg: #451A03', '--danger: #FECACA', '--danger-bg: #450A0A']) {
    assert.ok(dark.includes(token), `dark theme defines ${token}`);
  }
});

test('15. no hex literal inside any badge rule; placeholder and verified border are themed tokens', () => {
  const css = styleBlock();
  const hex = /#[0-9A-Fa-f]{3,8}\b/;
  // The whole badge section: base rule, each variant, each ::before dot.
  const section = css.slice(css.indexOf('Unified Status & Provenance Badges'), css.indexOf('AgentTrust Global White Top Bar'));
  assert.ok(section.length > 0, 'badge section present');
  assert.ok(!hex.test(section), 'no hex literal anywhere in the badge rules');
  // The live-table badge glow lives outside the badge section.
  const glow = css.match(/#live-tx-table-mount \.badge-live,\s*#live-tx-table-mount \.badge-verified\s*\{([^}]*)\}/);
  assert.ok(glow, 'live-table badge glow rule present');
  assert.ok((glow[1] as string).includes('box-shadow: var(--badge-table-glow)'), 'glow follows the token');
  assert.ok(!hex.test(glow[1] as string), 'no hex literal in the glow rule');
  // Placeholder + verified border tokens exist in both themes.
  const light = lightRoot(css);
  const dark = darkRoot(css);
  for (const token of ['--badge-placeholder-bg: #F3E8FF', '--badge-placeholder-text: #6B21A8', '--badge-placeholder-border: #D8B4FE', '--badge-verified-border: #BFDBFE']) {
    assert.ok(light.includes(token), `light :root defines ${token}`);
  }
  for (const token of ['--badge-placeholder-bg: #3B0764', '--badge-placeholder-text: #E9D5FF', '--badge-placeholder-border: #A855F7', '--badge-verified-border: #1D4ED8']) {
    assert.ok(dark.includes(token), `dark theme defines ${token}`);
  }
  // The rules use the tokens, and the inconclusive dot follows --text-muted.
  // (.badge-placeholder / .badge-verified also appear in the grouped base
  // selector, so take the standalone rule body — the one that sets a
  // background — not the shared display rule.)
  const ruleBody = (sel: string) => {
    const bodies = [...css.matchAll(new RegExp(`\\${sel}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1] as string);
    return bodies.find((b) => b.includes('background:')) ?? '';
  };
  const placeholder = ruleBody('.badge-placeholder');
  assert.ok(placeholder.includes('background: var(--badge-placeholder-bg)'), 'placeholder background follows its token');
  assert.ok(placeholder.includes('color: var(--badge-placeholder-text)'), 'placeholder text follows its token');
  assert.ok(placeholder.includes('border: 1px solid var(--badge-placeholder-border)'), 'placeholder border follows its token');
  const verified = ruleBody('.badge-verified');
  assert.ok(verified.includes('border: 1px solid var(--badge-verified-border)'), 'verified border follows its token');
  const inconclusiveDot = css.match(/\.badge-inconclusive::before\s*\{([^}]*)\}/);
  assert.ok((inconclusiveDot?.[1] as string).includes('background: var(--text-muted)'), 'inconclusive dot follows --text-muted');
});

function mediaBlock(css: string, query: string): string {
  const start = css.indexOf(query);
  assert.ok(start >= 0, `${query} block present`);
  let depth = 0;
  for (let j = css.indexOf('{', start); j < css.length; j++) {
    if (css[j] === '{') depth++;
    else if (css[j] === '}') {
      depth--;
      if (depth === 0) return css.slice(start, j + 1);
    }
  }
  throw new Error(`unbalanced block ${query}`);
}

test('16. Send form stacks full-width at 390px instead of squeezing beside the amount', () => {
  const css = styleBlock();
  const block = mediaBlock(css, '@media (max-width: 390px)');
  for (const sel of ['.agent-send-recipient', '.agent-send-amount']) {
    assert.ok(block.includes(sel), `${sel} has a 390px rule`);
  }
  assert.ok(block.includes('flex: 1 1 100% !important'), 'fields stack full-width');
  assert.ok(block.includes('min-width: 0 !important'), 'inline min-width is overridden');
  assert.ok(block.includes('.agent-send-submit'), 'submit button has a 390px rule');
  assert.ok(block.includes('width: 100%'), 'submit button goes full-width');
  // The form carries the class hooks (ids alone cannot be targeted:
  // the widths are inline styles, so the rules need classes).
  assert.ok(html.includes('class="agent-send-form-row"'), 'send row has its class hook');
  assert.ok(html.includes('class="agent-send-recipient"'), 'recipient label has its class hook');
  assert.ok(html.includes('class="agent-send-amount"'), 'amount label has its class hook');
  assert.ok(html.includes('agent-send-submit'), 'submit button has its class hook');
  assert.ok(html.includes('id="agent-send-recipient"'), 'recipient id stays');
  assert.ok(html.includes('id="agent-send-amount"'), 'amount id stays');
});

test('17. below 348px no send-form child can force horizontal overflow; bell sheet offset stands', () => {
  const css = styleBlock();
  const block = mediaBlock(css, '@media (max-width: 348px)');
  assert.ok(block.includes('.agent-send-form-row'), 'row has a 348px rule');
  assert.ok(block.includes('.agent-send-form-row > *'), 'row children drop their min-width');
  assert.ok(block.includes('.agent-send-form-row input'), 'inputs have a 348px rule');
  assert.ok(block.includes('min-width: 0'), 'min-width is zeroed');
  assert.ok(block.includes('width: 100%'), 'inputs stay full-width');
  // The bell sheet offset is the measured value (testnet-banner bottom
  // 223px at 390px + 8px gap); its measurement comment and the banner
  // rule it depends on are unchanged, so the offset stands.
  assert.ok(css.includes('top: 231px'), 'bell sheet stays at top 231px');
  assert.ok(html.includes('measured testnet-banner bottom (223px at'), 'measurement comment intact');
  assert.ok(css.includes('.notify-popover'), 'bell sheet rule present');
});
