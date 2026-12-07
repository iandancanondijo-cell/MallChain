import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeToggle } from './ThemeToggle';
import { currentThemeMode, switchThemeMode } from '../services/themeMode';

vi.mock('../services/themeMode', () => ({
  currentThemeMode: vi.fn(() => 'dark'),
  nextThemeMode: vi.fn(() => 'light'),
  onThemeModeChange: vi.fn(() => () => {}),
  switchThemeMode: vi.fn(async () => {}),
}));

describe('ThemeToggle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T12:34:00Z'));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('renders Nairobi time and date beside the theme control', () => {
    render(<ThemeToggle />);
    const clock = screen.getByLabelText(/Nairobi time/i);
    expect(clock.textContent).toContain('15:34');
    expect(clock.textContent).toContain('7 Dec 2026');
    expect(clock.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-07T12:34:00.000Z');
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeTruthy();
  });

  it('keeps the displayed clock current and clears its timer on unmount', () => {
    const { unmount } = render(<ThemeToggle />);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByLabelText(/Nairobi time/i).textContent).toContain('15:35');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the animated theme switch', async () => {
    render(<ThemeToggle />);
    await act(async () => {
      screen.getByRole('button', { name: 'Switch to light theme' }).click();
    });
    expect(currentThemeMode).toHaveBeenCalled();
    expect(switchThemeMode).toHaveBeenCalledWith('light', expect.objectContaining({ radius: expect.any(Number) }));
  });
});
