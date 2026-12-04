/**
 * Xi's accent colour: the one place where it is chosen.
 *
 * Change `accentConfig.variant` to recolour Xi. To add a variant, add an entry to
 * `ACCENT_VARIANTS` (tests check its foreground contrast). Components never name a colour:
 * they use the semantic Tailwind tokens defined in `src/app/globals.css` —
 * `mascot` (the living Bloub), `highlight` / `highlight-foreground` (highlighted words) —
 * which fall back to the monochrome theme when no accent is set.
 */

type Hex = `#${string}`;
/** `accent` sits on both light and dark backgrounds; `foreground` is text drawn on the accent. */
export type Accent = { label: string; accent: Hex; foreground: Hex };

export const ACCENT_VARIANTS = {
  "acid-green": { label: "Acid green", accent: "#C5F82A", foreground: "#0A0A0A" },
  orange: { label: "Orange", accent: "#FF632B", foreground: "#0A0A0A" },
  "electric-blue": { label: "Electric blue", accent: "#5378FF", foreground: "#0A0A0A" },
  purple: { label: "Purple", accent: "#B39AFF", foreground: "#0A0A0A" },
  yellow: { label: "Yellow", accent: "#FFDB36", foreground: "#0A0A0A" },
  pink: { label: "Pink", accent: "#FF76AC", foreground: "#0A0A0A" },
} as const satisfies Record<string, Accent>;

/** `monochrome` draws without an accent: the theme's foreground and background only. */
export type AccentVariant = keyof typeof ACCENT_VARIANTS | "monochrome";

export const accentConfig: { variant: AccentVariant } = {
  variant: "orange",
};

/** The CSS variables behind the semantic tokens; empty for `monochrome` (the tokens fall back). */
export function accentCss(variant: AccentVariant = accentConfig.variant) {
  if (variant === "monochrome") return "";
  const { accent, foreground } = ACCENT_VARIANTS[variant];
  return `:root{--xi-accent:${accent};--xi-accent-foreground:${foreground}}`;
}
