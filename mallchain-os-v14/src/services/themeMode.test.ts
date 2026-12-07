import { beforeEach, describe, expect, test } from 'vitest';
import indexHtml from '../../index.html?raw';
import {
  DEFAULT_THEME_MODE,
  STORAGE_KEY,
  THEME_COLOR,
  applyThemeMode,
  currentThemeMode,
  nextThemeMode,
  onThemeModeChange,
  setSpreadOrigin,
  storedThemeMode,
  switchThemeMode,
} from './themeMode';

const meta = (name: string) =>
  document.querySelector(`meta[name="${name}"]`)?.getAttribute('content');

const root = () => document.documentElement;

describe('themeMode', () => {
  beforeEach(() => {
    localStorage.clear();
    root().removeAttribute('data-theme');
    applyThemeMode(DEFAULT_THEME_MODE);
  });

  test('the attribute, the two metas and storage all move together', () => {
    applyThemeMode('dark');
    expect(root().dataset.theme).toBe('dark');
    expect(meta('theme-color')).toBe(THEME_COLOR.dark);
    expect(meta('color-scheme')).toBe('dark');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark');
    expect(storedThemeMode()).toBe('dark');
  });

  test('the attribute is what currentThemeMode reports, not storage', () => {
    localStorage.setItem(STORAGE_KEY, 'dark');
    expect(currentThemeMode(), 'a document that never got the attribute').toBe('light');
    root().dataset.theme = 'dark';
    expect(currentThemeMode()).toBe('dark');
  });

  test('junk in storage falls back instead of inventing a third mode', () => {
    for (const junk of ['sepia', '', 'LIGHT', '{}']) {
      localStorage.setItem(STORAGE_KEY, junk);
      expect(storedThemeMode(), junk).toBeNull();
    }
  });

  test('the control always offers the other palette', () => {
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('light');
  });

  test('listeners see every switch and stop seeing them once unsubscribed', () => {
    const seen: string[] = [];
    const off = onThemeModeChange((mode) => seen.push(mode));
    applyThemeMode('dark');
    applyThemeMode('light');
    off();
    applyThemeMode('dark');
    expect(seen).toEqual(['dark', 'light']);
  });

  test('the spread origin lands on the document in whole viewport pixels', () => {
    setSpreadOrigin({ x: 24.6, y: 8.2, radius: 1440.9 });
    expect(root().style.getPropertyValue('--tt-x')).toBe('25px');
    expect(root().style.getPropertyValue('--tt-y')).toBe('8px');
    expect(root().style.getPropertyValue('--tt-r')).toBe('1441px');
  });

  test('switchThemeMode still changes the palette where the API is missing', async () => {
    // jsdom has no startViewTransition, so this is the fallback branch.
    await switchThemeMode('dark', { x: 20, y: 20, radius: 100 });
    expect(currentThemeMode()).toBe('dark');
    document.querySelector('.tt-wash')?.remove();
  });

  /*
   * The pre-paint script in index.html writes the same state from scratch, and
   * nothing at runtime can tell the two apart — so a value that only exists in
   * this module paints one frame of the wrong palette on every load.
   */
  test('index.html pre-paints the same three writes this module makes', () => {
    expect(indexHtml).toContain(STORAGE_KEY);
    expect(indexHtml).toContain("setAttribute('data-theme'");
    expect(indexHtml).toContain(THEME_COLOR.light);
    expect(indexHtml).toContain(THEME_COLOR.dark);
  });
});
