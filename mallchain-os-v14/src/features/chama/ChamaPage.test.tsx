import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ChamaPage from './ChamaPage';
import { store } from '../../store/store';
import { chamaApi, type ChamaCircle, type ChamaPreview } from '../../services/chamaApi';

vi.mock('../../services/chamaApi', () => ({
  chamaApi: {
    mine: vi.fn(),
    create: vi.fn(),
    join: vi.fn(),
    preview: vi.fn(),
    get: vi.fn(),
    start: vi.fn(),
    contribute: vi.fn(),
    cancel: vi.fn(),
    leave: vi.fn(),
  },
}));

const ADDR_A = 'mall1' + 'a'.repeat(40);
const ADDR_B = 'mall1' + 'b'.repeat(40);
const TX_HASH = 'b'.repeat(64);

const BASE: ChamaCircle = {
  id: 'circle-1',
  name: 'Umoja Savings',
  description: 'Monthly school fees',
  contributionMlcns: 10,
  memberCap: 3,
  cycleIntervalDays: 30,
  status: 'open',
  inviteCode: 'inviteCode123',
  memberCount: 2,
  members: [
    { address: ADDR_A, name: 'Alice', isCreator: true, isMe: false },
    { address: ADDR_B, name: 'Bob', isCreator: false, isMe: true },
  ],
  currentCycle: 0,
  totalCycles: 2,
  currentRecipientAddress: null,
  cycleStartedAt: null,
  cycleContributions: [],
  paidCount: 0,
  requiredCount: 0,
};

const ACTIVE: ChamaCircle = {
  ...BASE,
  status: 'active',
  currentCycle: 1,
  currentRecipientAddress: ADDR_A,
  cycleStartedAt: '2026-12-01T00:00:00.000Z',
  cycleContributions: [],
  paidCount: 0,
  requiredCount: 1,
};

const PREVIEW: ChamaPreview = {
  name: 'Umoja Savings',
  description: 'Monthly school fees',
  contributionMlcns: 10,
  memberCap: 3,
  memberCount: 1,
  cycleIntervalDays: 30,
  status: 'open',
  creatorName: 'Alice',
};

beforeEach(() => {
  store.reset();
  store.state.user.authed = true;
  store.state.user.id = 'user-b';
  store.state.wallet.address = ADDR_B;
  store.commit();
  vi.mocked(chamaApi.mine).mockReset();
  vi.mocked(chamaApi.create).mockReset();
  vi.mocked(chamaApi.join).mockReset();
  vi.mocked(chamaApi.preview).mockReset();
  vi.mocked(chamaApi.get).mockReset();
  vi.mocked(chamaApi.start).mockReset();
  vi.mocked(chamaApi.contribute).mockReset();
  vi.mocked(chamaApi.cancel).mockReset();
  vi.mocked(chamaApi.leave).mockReset();
});

describe('ChamaPage', () => {
  test('an active member pays the cycle recipient and submits the tx hash for chain verification', async () => {
    vi.mocked(chamaApi.mine).mockResolvedValue({ ok: true, data: { circles: [ACTIVE] } });
    vi.mocked(chamaApi.contribute).mockResolvedValue({
      ok: true,
      data: {
        success: true,
        cycleComplete: true,
        chama: { ...ACTIVE, currentCycle: 2, currentRecipientAddress: ADDR_B, requiredCount: 1, paidCount: 0, cycleContributions: [] },
      },
    });
    const navigate = vi.fn();
    render(<ChamaPage navigate={navigate} />);

    const payBtn = await screen.findByRole('button', { name: /Pay 10 MALL to/i });
    fireEvent.click(payBtn);
    expect(navigate).toHaveBeenCalledWith(
      `/wallet/send?to=${ADDR_A}&amount=10&memo=Chama%3A+Umoja+Savings`,
    );

    fireEvent.change(screen.getByLabelText(/Transaction hash/i), { target: { value: TX_HASH } });
    fireEvent.click(screen.getByRole('button', { name: /Verify & submit/i }));

    await waitFor(() =>
      expect(chamaApi.contribute).toHaveBeenCalledWith('circle-1', {
        fromAddress: ADDR_B,
        txHash: TX_HASH,
      }),
    );
    expect(await screen.findByText(/Cycle 2 of 2/i)).toBeInTheDocument();
    expect(screen.getByText('receiving now')).toBeInTheDocument();
  });

  test('an open circle lets the creator start it and shows the invite code', async () => {
    const openAsCreator: ChamaCircle = {
      ...BASE,
      members: [
        { address: ADDR_A, name: 'Alice', isCreator: true, isMe: true },
        { address: ADDR_B, name: 'Bob', isCreator: false, isMe: false },
      ],
    };
    store.state.wallet.address = ADDR_A;
    store.commit();
    vi.mocked(chamaApi.mine).mockResolvedValue({ ok: true, data: { circles: [openAsCreator] } });
    vi.mocked(chamaApi.start).mockResolvedValue({ ok: true, data: { success: true, chama: ACTIVE } });
    render(<ChamaPage navigate={vi.fn()} />);

    expect(await screen.findByText('inviteCode123')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start circle/i }));
    await waitFor(() => expect(chamaApi.start).toHaveBeenCalledWith('circle-1'));
    expect(await screen.findByText(/Cycle 1 of 2/i)).toBeInTheDocument();
  });

  test('previews a public invite and joins with the connected wallet address', async () => {
    vi.mocked(chamaApi.mine).mockResolvedValue({ ok: true, data: { circles: [] } });
    vi.mocked(chamaApi.preview).mockResolvedValue({ ok: true, data: { circle: PREVIEW } });
    vi.mocked(chamaApi.join).mockResolvedValue({ ok: true, data: { success: true, chama: BASE } });
    render(<ChamaPage navigate={vi.fn()} />);

    await screen.findByText(/not in a savings circle yet/i);
    fireEvent.change(screen.getByLabelText(/Invite code/i), { target: { value: 'inviteCode123' } });
    fireEvent.click(screen.getByRole('button', { name: /Preview/i }));
    expect(await screen.findByText(/by Alice/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Join this circle/i }));
    await waitFor(() =>
      expect(chamaApi.join).toHaveBeenCalledWith({ inviteCode: 'inviteCode123', walletAddress: ADDR_B }),
    );
    expect(await screen.findByRole('heading', { name: 'Umoja Savings' })).toBeInTheDocument();
  });

  test('creates a new circle with the configured terms and connected wallet', async () => {
    vi.mocked(chamaApi.mine).mockResolvedValue({ ok: true, data: { circles: [] } });
    const created: ChamaCircle = {
      ...BASE,
      id: 'circle-new',
      name: 'Jaribu',
      contributionMlcns: 25,
      members: [{ address: ADDR_B, name: 'Bob', isCreator: true, isMe: true }],
      memberCount: 1,
    };
    vi.mocked(chamaApi.create).mockResolvedValue({ ok: true, data: { success: true, chama: created } });
    render(<ChamaPage navigate={vi.fn()} />);

    await screen.findByText(/not in a savings circle yet/i);
    fireEvent.click(screen.getByRole('button', { name: /New circle/i }));
    fireEvent.change(screen.getByLabelText(/Circle name/i), { target: { value: 'Jaribu' } });
    fireEvent.change(screen.getByLabelText(/Contribution \(MALL\)/i), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: /Create circle/i }));

    await waitFor(() =>
      expect(chamaApi.create).toHaveBeenCalledWith({
        name: 'Jaribu',
        description: '',
        contributionMlcns: 25,
        memberCap: 6,
        cycleIntervalDays: 30,
        walletAddress: ADDR_B,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Jaribu' })).toBeInTheDocument();
  });
});
