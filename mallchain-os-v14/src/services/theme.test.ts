import { describe, expect, test, beforeEach } from 'vitest';
import { ACCENTS, accentVariables, applyAccent, resolveAccent } from './theme';
import { applyThemeMode } from './themeMode';

const vars = () => ['--accent', '--accent-2', '--accent-rgb'].map((k) => document.documentElement.style.getPropertyValue(k));

/** WCAG relative luminance, so "bright enough" is a number and not an opinion. */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const s = parseInt(hex.slice(i, i + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const CANVAS = { light: '#f6f3ec', dark: '#0b0d12' } as const;

describe('applyAccent', () => {
  beforeEach(() => applyThemeMode('light'));

  test('every accent sets all three variables, not a subset', () => {
    for (const a of ACCENTS) {
      applyAccent(a);
      const [base, deep, rgb] = vars();
      expect(base, a).not.toBe('');
      expect(deep, a).not.toBe('');
      expect(rgb, a).not.toBe('');
    }
  });

  test('the deeper shade and the rgb tint follow the chosen accent', () => {
    applyAccent('emerald');
    expect(vars()).toEqual(['#0f7a54', '#0b5c40', '15, 122, 84']);
    applyAccent('cyan');
    expect(vars()).toEqual(['#0e7490', '#0b5c72', '14, 116, 144']);
  });

  test('no two accents leave the theme looking the same', () => {
    const seen = new Set<string>();
    for (const a of ACCENTS) {
      applyAccent(a);
      seen.add(vars().join('|'));
    }
    expect(seen.size).toBe(ACCENTS.length);
  });

  test('an unrecognised stored value falls back to gold instead of unsetting the theme', () => {
    applyAccent('cyan');
    for (const bad of ['neon', '', undefined, null]) applyAccent(bad as never);
    expect(vars()[0]).toBe('#8a5a06');
    expect(vars()[2]).toBe('138, 90, 6');
  });

  test('resolveAccent narrows to the union the store keeps', () => {
    expect(resolveAccent('purple')).toBe('purple');
    expect(resolveAccent('rose')).toBe('gold');
    expect(resolveAccent(undefined)).toBe('gold');
  });
});

describe('accent across themes', () => {
  test('switching the mode re-issues the variables for the new canvas', () => {
    applyThemeMode('light');
    applyAccent('emerald');
    expect(vars()).toEqual(accentVariables('emerald', 'light'));

    applyThemeMode('dark');
    expect(vars(), 'dark').toEqual(accentVariables('emerald', 'dark'));

    applyThemeMode('light');
    expect(vars(), 'back to light').toEqual(accentVariables('emerald', 'light'));
  });

  test('the dark set is a different range, not the light hues left in place', () => {
    for (const a of ACCENTS) {
      expect(accentVariables(a, 'dark')[0], a).not.toBe(accentVariables(a, 'light')[0]);
      expect(accentVariables(a, 'dark')[2], a).not.toBe(accentVariables(a, 'light')[2]);
    }
  });

  test('every accent is readable as text on the canvas it ships with', () => {
    for (const mode of ['light', 'dark'] as const) {
      for (const a of ACCENTS) {
        const [base] = accentVariables(a, mode);
        expect(contrast(base, CANVAS[mode]), `${a} on ${mode}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test('the rgb tint is the same colour as the base it ships with', () => {
    for (const mode of ['light', 'dark'] as const) {
      for (const a of ACCENTS) {
        const [base, , rgb] = accentVariables(a, mode);
        const expected = [1, 3, 5]
          .map((i) => parseInt(base.slice(i, i + 2), 16))
          .join(', ');
        expect(rgb, `${a} on ${mode}`).toBe(expected);
      }
    }
  });
});
