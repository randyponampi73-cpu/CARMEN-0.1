import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ACCENT_PRESETS } from './theme';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Rgba extends Rgb {
  a: number;
}

function parseColor(raw: string): Rgba {
  const s = raw.trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 6) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (m) {
    return {
      r: Number(m[1]),
      g: Number(m[2]),
      b: Number(m[3]),
      a: m[4] !== undefined ? Number(m[4]) : 1,
    };
  }
  throw new Error(`Unsupported CSS color format: ${raw}`);
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
  };
}

function relativeLuminance(c: Rgb): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssBlockVars(css: string, selector: ':root' | '.dark'): Record<string, string> {
  const escaped = selector.replace('.', '\\.');
  const re = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const match = css.match(re);
  assert.ok(match, `Could not find ${selector} block in src/index.css`);
  const vars: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const vm = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i);
    if (vm) vars[vm[1]] = vm[2].trim();
  }
  return vars;
}

test('Dark glass, silver glass, and maroon tokens exist with @supports fallback and meet WCAG 2.2 AA contrast ratios', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
  const darkVars = extractCssBlockVars(css, '.dark');
  const lightVars = extractCssBlockVars(css, ':root');

  // Verify glass, silver glass, maroon brand tokens, grain utility & @supports fallback exist
  assert.ok(darkVars['--glass-silver'], 'Expected --glass-silver token in .dark');
  assert.ok(darkVars['--glass-highlight'], 'Expected --glass-highlight token in .dark');
  assert.ok(darkVars['--glass-blur'], 'Expected --glass-blur token in .dark');
  assert.ok(darkVars['--color-maroon'], 'Expected --color-maroon token in .dark');
  assert.ok(darkVars['--color-maroon-dim'], 'Expected --color-maroon-dim token in .dark');
  assert.ok(darkVars['--color-maroon-glow'], 'Expected --color-maroon-glow token in .dark');
  assert.ok(lightVars['--color-maroon'], 'Expected --color-maroon token in :root');
  assert.ok(lightVars['--color-maroon-dim'], 'Expected --color-maroon-dim token in :root');
  assert.ok(lightVars['--color-maroon-glow'], 'Expected --color-maroon-glow token in :root');
  assert.match(css, /\.carmen-grain\b/, 'Expected .carmen-grain background texture utility');
  assert.match(css, /@supports\s+not\s*\(\s*\(?backdrop-filter:/i, 'Expected @supports not backdrop-filter fallback');
  assert.match(darkVars['--surface'], /^rgba\(/i, 'Dark --surface must be semi-transparent glass');
  assert.match(darkVars['--surface-2'], /^rgba\(/i, 'Dark --surface-2 must be semi-transparent silver glass');

  // Verify primary maroon preset matches CSS tokens
  const primaryPreset = ACCENT_PRESETS[0];
  assert.equal(primaryPreset.dark.accent.toLowerCase(), darkVars['--accent'].toLowerCase());
  assert.equal(primaryPreset.dark.accent.toLowerCase(), darkVars['--color-maroon'].toLowerCase());
  assert.equal(primaryPreset.dark.accentText.toLowerCase(), darkVars['--accent-text'].toLowerCase());
  assert.equal(primaryPreset.light.accent.toLowerCase(), lightVars['--accent'].toLowerCase());
  assert.equal(primaryPreset.light.accent.toLowerCase(), lightVars['--color-maroon'].toLowerCase());
  assert.equal(primaryPreset.light.accentText.toLowerCase(), lightVars['--accent-text'].toLowerCase());

  // Compute WCAG AA contrast ratios for Dark Glass theme
  const darkBg = parseColor(darkVars['--bg']);
  const darkSurface = compositeOver(parseColor(darkVars['--surface']), darkBg);
  const darkSilverGlass = compositeOver(parseColor(darkVars['--surface-2']), darkSurface);
  const darkMaroonGlowSurface = compositeOver(parseColor(darkVars['--color-maroon-glow']), darkBg);
  const white: Rgb = { r: 255, g: 255, b: 255 };

  const darkChecks: Array<[string, Rgb, Rgb, number]> = [
    ['dark --text on --bg', parseColor(darkVars['--text']), darkBg, 4.5],
    ['dark --text on --surface (glass)', parseColor(darkVars['--text']), darkSurface, 4.5],
    ['dark --text on --surface-2 (silver glass)', parseColor(darkVars['--text']), darkSilverGlass, 4.5],
    ['dark --text on --color-maroon-glow over --bg', parseColor(darkVars['--text']), darkMaroonGlowSurface, 4.5],
    ['dark --text-muted on --bg', parseColor(darkVars['--text-muted']), darkBg, 4.5],
    ['dark --text-muted on --surface (glass)', parseColor(darkVars['--text-muted']), darkSurface, 4.5],
    ['dark --text-muted on --surface-2 (silver glass)', parseColor(darkVars['--text-muted']), darkSilverGlass, 4.5],
    ['dark white on --color-maroon', white, parseColor(darkVars['--color-maroon']), 4.5],
    ['dark white on --color-maroon-dim', white, parseColor(darkVars['--color-maroon-dim']), 4.5],
    ['dark white on --accent (maroon)', white, parseColor(darkVars['--accent']), 4.5],
    ['dark white on --accent-hover (maroon)', white, parseColor(darkVars['--accent-hover']), 4.5],
    ['dark --accent-text on --surface', parseColor(darkVars['--accent-text']), darkSurface, 4.5],
    ['dark --accent-text on --surface-2', parseColor(darkVars['--accent-text']), darkSilverGlass, 4.5],
    ['dark --success-text on --surface-2', parseColor(darkVars['--success-text']), darkSilverGlass, 4.5],
    ['dark --warning-text on --surface-2', parseColor(darkVars['--warning-text']), darkSilverGlass, 4.5],
    ['dark --error-text on --surface-2', parseColor(darkVars['--error-text']), darkSilverGlass, 4.5],
    ['dark --info-text on --surface-2', parseColor(darkVars['--info-text']), darkSilverGlass, 4.5],
  ];

  for (const [label, fg, bg, minRatio] of darkChecks) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= minRatio, `WCAG AA failed for ${label}: ${ratio.toFixed(2)}:1 < ${minRatio}:1`);
  }

  // Compute WCAG AA contrast ratios for Light theme
  const lightBg = parseColor(lightVars['--bg']);
  const lightSurface = compositeOver(parseColor(lightVars['--surface']), lightBg);
  const lightSilver = compositeOver(parseColor(lightVars['--surface-2']), lightSurface);
  const lightGlassSilver = compositeOver(parseColor(lightVars['--glass-silver']), lightBg);

  const lightChecks: Array<[string, Rgb, Rgb, number]> = [
    ['light --text on --bg', parseColor(lightVars['--text']), lightBg, 4.5],
    ['light --text on --surface', parseColor(lightVars['--text']), lightSurface, 4.5],
    ['light --text on --surface-2', parseColor(lightVars['--text']), lightSilver, 4.5],
    ['light --text-muted on --surface', parseColor(lightVars['--text-muted']), lightSurface, 4.5],
    ['light --text-muted on --surface-2', parseColor(lightVars['--text-muted']), lightSilver, 4.5],
    ['light white on --color-maroon', white, parseColor(lightVars['--color-maroon']), 4.5],
    ['light white on --color-maroon-dim', white, parseColor(lightVars['--color-maroon-dim']), 4.5],
    ['light --color-maroon on --glass-silver', parseColor(lightVars['--color-maroon']), lightGlassSilver, 4.5],
    ['light --color-maroon-dim on --glass-silver', parseColor(lightVars['--color-maroon-dim']), lightGlassSilver, 4.5],
    ['light white on --accent (maroon)', white, parseColor(lightVars['--accent']), 4.5],
    ['light white on --accent-hover (maroon)', white, parseColor(lightVars['--accent-hover']), 4.5],
    ['light --accent-text on --surface', parseColor(lightVars['--accent-text']), lightSurface, 4.5],
    ['light --accent-text on --surface-2', parseColor(lightVars['--accent-text']), lightSilver, 4.5],
  ];

  for (const [label, fg, bg, minRatio] of lightChecks) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= minRatio, `WCAG AA failed for ${label}: ${ratio.toFixed(2)}:1 < ${minRatio}:1`);
  }

  // Verify ALL accent presets (crimson, cobalt, emerald, amber, indigo) meet WCAG AA >= 4.5:1
  for (const preset of ACCENT_PRESETS) {
    const presetChecks: Array<[string, Rgb, Rgb]> = [
      [`dark white on ${preset.id} accent`, white, parseColor(preset.dark.accent)],
      [`dark white on ${preset.id} accentHover`, white, parseColor(preset.dark.accentHover)],
      [`dark ${preset.id} accentText on --surface-2`, parseColor(preset.dark.accentText), darkSilverGlass],
      [`light white on ${preset.id} accent`, white, parseColor(preset.light.accent)],
      [`light white on ${preset.id} accentHover`, white, parseColor(preset.light.accentHover)],
      [`light ${preset.id} accentText on --surface-2`, parseColor(preset.light.accentText), lightSilver],
    ];
    for (const [label, fg, bg] of presetChecks) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `WCAG AA failed for ${label}: ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
});
