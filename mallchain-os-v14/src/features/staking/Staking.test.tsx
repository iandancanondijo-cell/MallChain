/**
 * Component-level test for Staking — a real MsgStake/MsgUnstake flow
 * (stakingTx.ts). Drives the actual stake/unstake interaction to lock in
 * that the component calls the real signing service with the right
 * arguments, rather than only testing stakingTx.ts in isolation.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Staking from './Staking';
import { store } from '../../store/store';
import { stakingApi, type StakingSummary } from '../../services/stakingApi';
import { governanceApi } from '../../services/governanceApi';
import { getBlockchainStats } from '../../services/explorerApi';
import { stakeMlcns, unstake } from '../../services/stakingTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { validatorsApi } from '../../services/validatorsApi';

vi.mock('../../services/stakingApi', () => ({
  stakingApi: { getSummary: vi.fn() },
}));

vi.mock('../../services/governanceApi', () => ({
  governanceApi: { getVotingPower: vi.fn(), listProposals: vi.fn(), getRules: vi.fn() },
}));

vi.mock('../../services/validatorsApi', () => ({
  validatorsApi: { list: vi.fn() },
  isBondedValidator: (status: string) => {
    const s = String(status ?? '').toUpperCase();
    return s.includes('BONDED') && !s.includes('NOT_BONDED') && !s.includes('UNBOND');
  },
}));

vi.mock('../../services/stakingDelegateTx', () => ({
  delegate: vi.fn(),
  undelegate: vi.fn(),
  redelegate: vi.fn(),
  DelegateTxError: class DelegateTxError extends Error {},
}));

// The page reads the chain height to turn unlock heights into time left. Letting
// that hit the network in jsdom would both spam errors and make the lock maths
// non-deterministic.
vi.mock('../../services/explorerApi', () => ({
  getBlockchainStats: vi.fn(),
}));

vi.mock('../../services/stakingTx', () => ({
  stakeMlcns: vi.fn(),
  unstake: vi.fn(),
  StakingTxError: class StakingTxError extends Error {},
}));

vi.mock('../../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
}));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const MNEMONIC = Array(12).fill('abandon').join(' ');

function emptySummary(overrides: Partial<StakingSummary> = {}): StakingSummary {
  return {
    address: ADDRESS,
    displayDenom: 'MLCNS',
    totalStaked: 0,
    totalRewardsClaimed: 0,
    active: [],
    history: [],
    ...overrides,
  };
}

describe('Staking', () => {
  beforeEach(() => {
    store.reset();
    vi.mocked(stakingApi.getSummary).mockReset();
    vi.mocked(stakeMlcns).mockReset();
    vi.mocked(unstake).mockReset();
    vi.mocked(requestMnemonic).mockReset();
    vi.mocked(requestMnemonic).mockResolvedValue(MNEMONIC);
    vi.mocked(stakingApi.getSummary).mockResolvedValue({ ok: true, data: { summary: emptySummary() } });

    vi.mocked(governanceApi.getVotingPower).mockReset().mockResolvedValue({
      ok: true,
      data: { address: ADDRESS, totalStaked: '0', denom: 'stake', delegations: [] },
    });
    vi.mocked(governanceApi.listProposals).mockReset().mockResolvedValue({
      ok: true,
      data: { proposals: [], stats: { total: 0, active: 0 } },
    });
    vi.mocked(governanceApi.getRules).mockReset().mockResolvedValue({
      ok: true,
      data: { rules: { available: true, denom: 'stake', minDeposit: null, maxDepositPeriod: null, votingPeriod: null, expeditedVotingPeriod: null, expeditedMinDeposit: null, quorum: null, threshold: null, vetoThreshold: null, burnVoteVeto: null, unbondingPeriod: '1814400s', bondedStake: null, quorumStake: null } },
    });
    vi.mocked(validatorsApi.list).mockReset().mockResolvedValue({
      ok: true,
      data: { validators: [] },
    });
    vi.mocked(getBlockchainStats).mockReset().mockResolvedValue({ height: 1_700_000_050, averageBlockTime: 6 } as never);

    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.balances.MALL = 500;
    // Staking moves value, so the page refuses to offer the cipher wall on an
    // unverified identity (services/txGate.ts). These cases are about the signing
    // call, so the fixture starts as the account that is allowed to sign:
    // kycLevel 2 is what decideTxGate short-circuits on, so no status read.
    store.state.user.authed = true;
    store.state.user.id = 'staking-test-user';
    store.state.user.kycLevel = 2;
    store.commit();
  });

  test('staking an amount calls the real signing service and refreshes the summary', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({ ok: true, data: { summary: emptySummary() } });
    vi.mocked(stakeMlcns).mockResolvedValue({ txHash: 'STAKETXHASH', stakeId: 's1' } as never);

    render(<Staking />);
    await waitFor(() => expect(stakingApi.getSummary).toHaveBeenCalledWith(ADDRESS));

    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '50' } });
    fireEvent.click(screen.getByText('Stake'));

    await waitFor(() => expect(stakeMlcns).toHaveBeenCalledWith({ mnemonic: MNEMONIC, fromAddress: ADDRESS, amountMlcns: 50 }));
    // load() is called again after a successful stake to refresh the summary.
    await waitFor(() => expect(stakingApi.getSummary).toHaveBeenCalledTimes(2));
  });

  test('unstaking an active stake calls the real signing service with its stakeId', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({
      ok: true,
      data: {
        summary: emptySummary({
          active: [{ stakeId: 'stake-42', stakedAmount: 100, stakeDate: 1700000000, rewardsEarned: 5, isActive: true, unlockHeight: 0 }],
        }),
      },
    });
    vi.mocked(unstake).mockResolvedValue({ txHash: 'UNSTAKETXHASH' } as never);

    render(<Staking />);
    await waitFor(() => expect(screen.getByText('Unstake')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Unstake'));

    await waitFor(() =>
      expect(unstake).toHaveBeenCalledWith({ mnemonic: MNEMONIC, fromAddress: ADDRESS, stakeId: 'stake-42' })
    );
  });

  test('the ledger row a stake writes moves the chain coin, not Mallpoints', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({ ok: true, data: { summary: emptySummary() } });
    vi.mocked(stakeMlcns).mockResolvedValue({ txHash: 'STAKETXHASH', stakeId: 's1' } as never);

    store.state.balances.MLPTS = 100;
    store.commit();

    render(<Staking />);
    await waitFor(() => expect(stakingApi.getSummary).toHaveBeenCalledWith(ADDRESS));

    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '50' } });
    fireEvent.click(screen.getByText('Stake'));
    await waitFor(() => expect(stakeMlcns).toHaveBeenCalled());

    // It used to record asset 'MLPTS', which took 50 points out of a balance
    // the user never spent and labelled the row with the wrong token.
    expect(store.state.balances.MLPTS).toBe(100);
    expect(store.state.balances.MALL).toBe(450);

    const row = store.state.txs.find((t) => t.type === 'stake');
    expect(row?.asset).toBe('MALL');
    expect(row?.note).toContain('MALL');
  });

  test('does not call stakeMlcns for an amount exceeding the wallet balance', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({ ok: true, data: { summary: emptySummary() } });

    render(<Staking />);
    await waitFor(() => expect(stakingApi.getSummary).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '999999' } });
    fireEvent.click(screen.getByText('Stake'));

    expect(stakeMlcns).not.toHaveBeenCalled();
  });

  test('a stake still inside its unlock window is locked, not offered for unstaking', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({
      ok: true,
      data: {
        summary: emptySummary({
          active: [{ stakeId: 'stake-7', stakedAmount: 40, stakeDate: 1_690_000_000, rewardsEarned: 0, isActive: true, unlockHeight: 1_750_000_000 }],
        }),
      },
    });

    render(<Staking />);
    const locked = await screen.findByText('Locked');
    expect(locked.closest('button')).toBeDisabled();

    fireEvent.click(locked);
    expect(unstake).not.toHaveBeenCalled();
    // Blocks come from the chain's own measured average, so the wait the row
    // names is checkable rather than an invented date. The line is split across
    // <b> tags to survive narrow screens, so read the container's text.
    const lock = screen.getByText((_, el) =>
      !!el?.classList.contains('lbl') && /locked for ~3472d 5h/.test(el.textContent ?? ''));
    expect(lock).toBeInTheDocument();
    expect(locked.closest('button')?.getAttribute('title')).toMatch(
      /Locked until block 1[ ,\u00a0]?750[ ,\u00a0]?000[ ,\u00a0]?000/);
  });

  test('says plainly that a protocol stake buys no governance vote and shows the real one', async () => {
    render(<Staking />);

    expect(await screen.findByText('Voting power')).toBeInTheDocument();
    // getVotingPower resolves to 0 bonded stake in beforeEach, so the page has
    // to warn rather than let the user believe their MALL stake is a vote.
    expect(screen.getByText(/votes are recorded but count for nothing/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Delegate and vote' })).toHaveAttribute('href', '#/governance');
  });

  test('says so when the chain genuinely has no proposals', async () => {
    render(<Staking />);
    expect(await screen.findByText('No proposals on chain right now')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Governance' })).toHaveAttribute('href', '#/governance');
  });

  test('lists open proposals with their tally instead of hiding governance', async () => {
    vi.mocked(governanceApi.listProposals).mockResolvedValue({
      ok: true,
      data: {
        proposals: [{
          id: '9',
          status: 'active',
          statusRaw: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Raise the reviewer reward',
          summary: '',
          totalDeposit: [],
          tally: { yes: '10', no: '0', abstain: '0', veto: '0', total: '10', yesPct: 100, noPct: 0, abstainPct: 0, vetoPct: 0 },
        }],
        stats: { total: 1, active: 1 },
      },
    });

    render(<Staking />);
    expect(await screen.findByText('Raise the reviewer reward')).toBeInTheDocument();
    expect(screen.getByText('voting open')).toBeInTheDocument();
    expect(screen.getByText('#9')).toBeInTheDocument();
  });

  test('no longer claims the stake has no unbonding period', async () => {
    vi.mocked(stakingApi.getSummary).mockResolvedValue({
      ok: true,
      data: {
        summary: emptySummary({
          active: [{ stakeId: 'stake-8', stakedAmount: 10, stakeDate: 1_000_000, rewardsEarned: 0, isActive: true, unlockHeight: 2_555_200 }],
        }),
      },
    });

    render(<Staking />);
    await waitFor(() => expect(stakingApi.getSummary).toHaveBeenCalledWith(ADDRESS));
    expect(screen.queryByText('No unbonding period')).not.toBeInTheDocument();
    // 1555200 blocks is the record's own unlockHeight − stakeDate, read back from
    // the chain rather than hardcoded, so the copy cannot drift from the parameter.
    expect(screen.getByText(/1[ ,\u00a0]?555[ ,\u00a0]?200 blocks per stake/)).toBeInTheDocument();
  });
});
