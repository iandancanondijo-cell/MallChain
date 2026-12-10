import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import MobileBottomNav from './MobileBottomNav';
import { triggerHaptic } from '../services/platform';

vi.mock('../services/platform', () => ({ triggerHaptic: vi.fn(async () => {}) }));

describe('MobileBottomNav', () => {
  beforeEach(() => vi.clearAllMocks());

  it('marks only the current primary destination as the page', () => {
    render(<MobileBottomNav path="/wallet/history?filter=received" moreOpen={false} onOpenMore={() => {}} />);

    expect(screen.getByRole('link', { name: 'Wallet' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Market' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Mines' })).not.toHaveAttribute('aria-current');
  });

  it('uses real hash links and exposes the complete drawer through More', () => {
    const onOpenMore = vi.fn();
    render(<MobileBottomNav path="/" moreOpen={false} onOpenMore={onOpenMore} />);

    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '#/');
    expect(screen.getByRole('link', { name: 'Wallet' })).toHaveAttribute('href', '#/wallet');
    expect(screen.getByRole('link', { name: 'Market' })).toHaveAttribute('href', '#/marketplace');
    expect(screen.getByRole('link', { name: 'Mines' })).toHaveAttribute('href', '#/mines');

    const more = screen.getByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-controls', 'mobile-navigation-drawer');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);

    expect(onOpenMore).toHaveBeenCalledOnce();
    expect(triggerHaptic).toHaveBeenCalledWith('light');
  });

  it('reflects an open drawer without claiming a page destination', () => {
    render(<MobileBottomNav path="/settings" moreOpen onOpenMore={() => {}} />);

    const more = screen.getByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(more).toHaveClass('active');
    expect(more).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
  });
});
