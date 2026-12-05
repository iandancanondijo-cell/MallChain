/**
 * The theme accent, written by exactly one function.
 *
 * Three places used to set the accent custom properties themselves, each with a
 * different subset: App's mount effect wrote all three but ran once per page
 * load, Settings wrote only `--accent`, and TopBar wrote `--accent-2` as a flat
 * copy of `--accent` instead of the deeper shade. So picking emerald in Settings
 * recoloured the text but left every glow, ring and section bar gold — 15 CSS
 * rules read `--accent-rgb` — until the next reload, and the same choice looked
 * different depending on which menu you made it from.
 */

export const ACCENTS = ['gold', 'cyan', 'purple', 'emerald'] as const;
export type Accent = (typeof ACCENTS)[number];

/**
 * Accent values are tuned for the light "paper" canvas: each BASE is dark
 * enough to read as link/accent text on cream and to carry white type when
 * used as a solid fill; DEEP is the darker gradient partner.
 */
const BASE: Record<Accent, string> = {
  gold: '#8a5a06',
  cyan: '#0e7490',
  purple: '#6b3f8a',
  emerald: '#0f7a54',
};

const DEEP: Record<Accent, string> = {
  gold: '#6f4804',
  cyan: '#0b5c72',
  purple: '#4a2a63',
  emerald: '#0b5c40',
};

/** `rgba(var(--accent-rgb), .1)` — how components tint themselves to the theme. */
const RGB: Record<Accent, string> = {
  gold: '138, 90, 6',
  cyan: '14, 116, 144',
  purple: '107, 63, 138',
  emerald: '15, 122, 84',
};

/**
 * The stored or typed value is often wider than the union the store keeps
 * (`string` from the settings document, `never` casts from older callers), so
 * the narrowing happens here once instead of at every assignment. Anything
 * unrecognised becomes the shipped accent rather than an unset variable.
 */
export function resolveAccent(accent: string | undefined | null): Accent {
  return ACCENTS.includes(accent as Accent) ? (accent as Accent) : 'gold';
}

/** Unknown or missing stored values fall back to the shipped accent, gold. */
export function applyAccent(accent: string | undefined | null): void {
  const [base, deep, rgb] = accentVariables(accent);
  const root = document.documentElement;
  root.style.setProperty('--accent', base);
  root.style.setProperty('--accent-2', deep);
  root.style.setProperty('--accent-rgb', rgb);
}

/**
 * The exact triple `applyAccent` writes for an accent. Components that preview
 * a swatch and tests that assert a write landed both read it here, so the light
 * palette lives in one file: hardcoding `#34d399` in a test is how three cases
 * broke the moment the accent values were retuned for the paper canvas.
 */
export function accentVariables(accent: string | undefined | null): [string, string, string] {
  const chosen = resolveAccent(accent);
  return [BASE[chosen], DEEP[chosen], RGB[chosen]];
}
