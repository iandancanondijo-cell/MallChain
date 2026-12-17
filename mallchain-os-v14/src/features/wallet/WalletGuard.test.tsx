import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WalletGuard from './WalletGuard';
import { store } from '../../store/store';
import { walletGuardrailsApi, type WalletGuardProfile } from '../../services/walletGuardrailsApi';

vi.mock('../../services/walletGuardrailsApi', () => ({
  walletGuardrailsApi: {
    get: vi.fn(),
    updateSplit: vi.fn(),
    updateObligations: vi.fn(),
    freeze: vi.fn(),
    cancelHeld: vi.fn(),
  },
}));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

const PROFILE: WalletGuardProfile = {
  ownerKey: `u:${ADDRESS}`,
  walletAddress: ADDRESS,
  liquidBalanceMlcns: 1000,
  buckets: { essentials: 500, savings: 150, safeToSpend: 350 },
  split: { essentials: 50, savings: 15, safeToSpend: 35 },
  initialized: true,
  obligations: [{ label: 'Rent', amountKes: 15000, dueDay: 5 }],
  panicFreeze: { active: false, until: null, startedAt: null, durationHours: null, reason: null, remainingSeconds: 0 },
  health: {
    score: 72,
    max: 100,
    grade: 'good',
    components: {
      obligationCoverage: { score: 28, max: 40, detail: 'Essentials cover 93% of monthly obligations' },
      savingsConsistency: { score: 15, max: 30, detail: 'Auto-save is 15% of inflow' },
      burnRateDiscipline: { score: 29, max: 30, detail: 'Steady sending pace' },
    },
  },
  metrics: {
    liquidMlcns: 1000,
    liquidKes: 620,
    priceKes: 0.62,
    monthlyObligationsKes: 15000,
    dailyObligationsKes: 500,
    runwayDays: 2,
  },
  heldTransfers: [],
  coolingOffHours: 24,
  freezeChoicesHours: [24, 168, 720],
  enforcement: 'app_api',
  disclosure: 'Guardrails are enforced at the API and app level, not by blockchain consensus.',
  updatedAt: null,
};

describe('WalletGuard', () => {
  beforeEach(() => {
    store.reset();
    sessionStorage.clear();
    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();
    vi.mocked(walletGuardrailsApi.get).mockReset().mockResolvedValue({ ok: true, data: PROFILE });
    vi.mocked(walletGuardrailsApi.updateSplit).mockReset();
    vi.mocked(walletGuardrailsApi.updateObligations).mockReset();
    vi.mocked(walletGuardrailsApi.freeze).mockReset();
    vi.mocked(walletGuardrailsApi.cancelHeld).mockReset();
  });

  test('renders health score, vaults, obligations and disclosure from the live profile', async () => {
    render(<WalletGuard />);
    expect(await screen.findByText('Financial health')).toBeInTheDocument();
    expect(screen.getByText('72')).toBeInTheDocument();
    expect(screen.getByText('Good')).toBeInTheDocument();
    expect(screen.getByText('Essentials Vault')).toBeInTheDocument();
    expect(screen.getByText('Goal Savings Vault')).toBeInTheDocument();
    expect(screen.getAllByText('Safe-to-Spend').length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue('Rent')).toBeInTheDocument();
    expect(screen.getByText(/not by blockchain consensus/i)).toBeInTheDocument();
  });

  test('auto-split must total 100% before saving and rebalances on save', async () => {
    const updated: WalletGuardProfile = {
      ...PROFILE,
      split: { essentials: 60, savings: 10, safeToSpend: 30 },
      buckets: { essentials: 600, savings: 100, safeToSpend: 300 },
    };
    vi.mocked(walletGuardrailsApi.updateSplit).mockResolvedValue({ ok: true, data: updated });
    render(<WalletGuard />);
    await screen.findByText('Financial health');

    const inputs = screen.getAllByRole('spinbutton');
    // First three spinbuttons are the split editor (essentials, savings, safeToSpend).
    fireEvent.change(inputs[0], { target: { value: '60' } });
    const saveBtn = screen.getByRole('button', { name: /Save & rebalance/i });
    expect(saveBtn).toBeDisabled();
    expect(screen.getByText(/must equal 100%/i)).toBeInTheDocument();

    fireEvent.change(inputs[1], { target: { value: '10' } });
    fireEvent.change(inputs[2], { target: { value: '30' } });
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);

    await waitFor(() => expect(walletGuardrailsApi.updateSplit).toHaveBeenCalledWith(ADDRESS, {
      essentials: 60, savings: 10, safeToSpend: 30,
    }));
  });

  test('panic freeze requires explicit confirmation and calls the freeze API', async () => {
    const frozen: WalletGuardProfile = {
      ...PROFILE,
      panicFreeze: {
        active: true,
        until: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        startedAt: new Date().toISOString(),
        durationHours: 24,
        reason: 'taking a break',
        remainingSeconds: 86400,
      },
    };
    vi.mocked(walletGuardrailsApi.freeze).mockResolvedValue({ ok: true, data: frozen });
    render(<WalletGuard />);
    await screen.findByText('Financial health');

    fireEvent.click(screen.getByRole('button', { name: /24 hours/i }));
    expect(walletGuardrailsApi.freeze).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText(/taking a break from spending/i), {
      target: { value: 'taking a break' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Confirm freeze/i }));

    await waitFor(() => expect(walletGuardrailsApi.freeze).toHaveBeenCalledWith(ADDRESS, 24, 'taking a break'));
    expect(await screen.findByText(/Frozen ·/i)).toBeInTheDocument();
  });

  test('cancelling a held transfer calls the cancel API and reloads', async () => {
    const withHeld: WalletGuardProfile = {
      ...PROFILE,
      heldTransfers: [{
        id: 'hold-1',
        walletAddress: ADDRESS,
        to: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
        recipients: [],
        isBatch: false,
        amount: 400,
        status: 'held',
        reasons: ['exceeds_safe_to_spend'],
        heldAt: new Date().toISOString(),
        releaseAt: new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
      }],
    };
    vi.mocked(walletGuardrailsApi.get).mockReset()
      .mockResolvedValueOnce({ ok: true, data: withHeld })
      .mockResolvedValue({ ok: true, data: PROFILE });
    vi.mocked(walletGuardrailsApi.cancelHeld).mockResolvedValue({ ok: true, data: { cancelled: true, id: 'hold-1' } });
    render(<WalletGuard />);
    await screen.findByText(/400 MALL/i);

    fireEvent.click(screen.getByRole('button', { name: /Cancel hold/i }));
    await waitFor(() => expect(walletGuardrailsApi.cancelHeld).toHaveBeenCalledWith(ADDRESS, 'hold-1'));
    await waitFor(() => expect(walletGuardrailsApi.get).toHaveBeenCalledTimes(2));
  });
});
