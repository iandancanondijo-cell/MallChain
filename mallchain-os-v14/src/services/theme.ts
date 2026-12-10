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
 *
 * These three are inline styles on `<html>`, which no stylesheet can beat, so
 * the light/dark switch cannot repaint them from CSS. The chosen accent is
 * remembered here and rewritten when the mode changes instead.
 */
import { currentThemeMode, onThemeModeChange, type ThemeMode } from './themeMode';

export const ACCENTS = ['gold', 'cyan', 'purple', 'emerald'] as const;
export type Accent = (typeof ACCENTS)[number];

/**
 * `[base, deep, tint]` for every accent in both modes.
 *
 * On the light "paper" canvas the base is dark enough to read as link text on
 * cream and to carry white type as a solid fill, with `deep` as the darker
 * gradient partner. On the dark canvas both roles invert: the base is bright
 * enough to read on `#0b0d12` and to carry near-black type as a fill, and the
 * tint — `rgba(var(--accent-rgb), .1)`, how components wash themselves to the
 * theme — has to be a light hue at low alpha to show up at all.
 */
const TRIPLES: Record<ThemeMode, Record<Accent, [string, string, string]>> = {
  light: {
    gold: ['#8a5a06', '#6f4804', '138, 90, 6'],
    cyan: ['#0e7490', '#0b5c72', '14, 116, 144'],
    purple: ['#6b3f8a', '#4a2a63', '107, 63, 138'],
    emerald: ['#0f7a54', '#0b5c40', '15, 122, 84'],
  },
  dark: {
    gold: ['#ffc83d', '#e0a12f', '255, 200, 61'],
    cyan: ['#22d3ee', '#12a5bd', '34, 211, 238'],
    purple: ['#c084fc', '#a464dd', '192, 132, 252'],
    emerald: ['#34d399', '#1fa87c', '52, 211, 153'],
  },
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

let chosenAccent: Accent = 'gold';

function writeAccentVariables(): void {
  const [base, deep, rgb] = TRIPLES[currentThemeMode()][chosenAccent];
  const root = document.documentElement;
  root.style.setProperty('--accent', base);
  root.style.setProperty('--accent-2', deep);
  root.style.setProperty('--accent-rgb', rgb);
}

/** Unknown or missing stored values fall back to the shipped accent, gold. */
export function applyAccent(accent: string | undefined | null): void {
  chosenAccent = resolveAccent(accent);
  writeAccentVariables();
}

// Dark mode moves the accent into a different range entirely, so a switch
// re-issues the three variables for the mode that just took effect.
onThemeModeChange(() => writeAccentVariables());

/**
 * The exact triple `applyAccent` writes for an accent. Components that preview
 * a swatch and tests that assert a write landed both read it here, so the
 * palette lives in one file: hardcoding `#34d399` in a test is how three cases
 * broke the moment the accent values were retuned for the paper canvas.
 *
 * Defaults to the mode the page is in, which is what a swatch preview wants.
 */
export function accentVariables(
  accent: string | undefined | null,
  mode: ThemeMode = currentThemeMode(),
): [string, string, string] {
  return TRIPLES[mode][resolveAccent(accent)];
}
