import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ACCENT_VARIANTS, accentConfig, accentCss } from "../src/lib/theme/accent";

/** WCAG relative luminance and contrast ratio. */
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("orange is the active accent", () => {
  assert.equal(accentConfig.variant, "orange");
  assert.equal(accentCss(), ":root{--xi-accent:#FF632B;--xi-accent-foreground:#0A0A0A}");
});

test("every variant is a valid colour with readable text on it", () => {
  assert.deepEqual(Object.keys(ACCENT_VARIANTS), ["acid-green", "orange", "electric-blue", "purple", "yellow", "pink"]);
  for (const [name, { accent, foreground }] of Object.entries(ACCENT_VARIANTS)) {
    assert.match(accent, /^#[0-9A-F]{6}$/, name);
    assert.match(foreground, /^#[0-9A-F]{6}$/, name);
    assert.ok(contrast(accent, foreground) >= 4.5, `${name}: ${contrast(accent, foreground).toFixed(2)}:1`);
    assert.match(accentCss(name as keyof typeof ACCENT_VARIANTS), new RegExp(`--xi-accent:${accent};--xi-accent-foreground:${foreground}`));
  }
});

test("monochrome sets no accent: the semantic tokens fall back to the theme", () => {
  assert.equal(accentCss("monochrome"), "");
  const css = readFileSync("src/app/globals.css", "utf8");
  assert.match(css, /--color-mascot: var\(--xi-accent, var\(--foreground\)\);/);
  assert.match(css, /--color-highlight: var\(--xi-accent, transparent\);/);
  assert.match(css, /--color-highlight-foreground: var\(--xi-accent-foreground, var\(--foreground\)\);/);
});

test("no accent colour is written anywhere but the config file", () => {
  const hexes = Object.values(ACCENT_VARIANTS).map(v => v.accent.toLowerCase());
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]);
  const offenders = walk("src").filter(file => /\.(tsx?|css)$/.test(file) && file !== join("src", "lib", "theme", "accent.ts"))
    .filter(file => { const text = readFileSync(file, "utf8").toLowerCase(); return hexes.some(hex => text.includes(hex)); });
  assert.deepEqual(offenders, []);
});
