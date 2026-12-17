/**
 * Governance — the page used to assert rules it had never read ("vote won't
 * count", a hardcoded STAKE minimum) and to render a node outage as an empty
 * ledger. These tests pin the opposite: every number on screen comes from
 * /api/governance/params, an unreachable node says so, and a delegation or
 * deposit the chain would reject is stopped before the wallet signs it.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Governance from './Governance';
import { store } from '../../store/store';
import { governanceApi, type GovRules } from '../../services/governanceApi';
import { validatorsApi, type ChainValidator } from '../../services/validatorsApi';
import { delegate } from '../../services/stakingDelegateTx';
import { castVote, castWeightedVote, submitProposal } from '../../services/governanceTx';
import { requestMnemonic } from '../../services/mnemonicAccess';

vi.mock('../../services/governanceApi', () => ({
  governanceApi: {
    listProposals: vi.fn(),
    getVotingPower: vi.fn(),
    getRules: vi.fn(),
    getUserVote: vi.fn(),
    getReviewerCapacity: vi.fn(),
    voteReviewerCapacity: vi.fn(),
  },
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
  DelegateTxError: class DelegateTxError extends Error {},
}));

vi.mock('../../services/governanceTx', () => ({
  castVote: vi.fn(),
  castWeightedVote: vi.fn(),
  submitProposal: vi.fn(),
  GovernanceTxError: class GovernanceTxError extends Error {},
}));

vi.mock('../../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
}));

const ADDRESS = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const MNEMONIC = Array(12).fill('abandon').join(' ');

/** The values this chain actually answers with (cosmos gov/staking params). */
const RULES: GovRules = {
  available: true,
  denom: 'stake',
  minDeposit: '10000000',
  maxDepositPeriod: '172800s',
  votingPeriod: '172800s',
  expeditedVotingPeriod: '86400s',
  expeditedMinDeposit: '50000000',
  quorum: '0.334000000000000000',
  threshold: '0.500000000000000000',
  vetoThreshold: '0.334000000000000000',
  burnVoteVeto: true,
  unbondingPeriod: '1814400s',
  bondedStake: '1000000000',
  quorumStake: '334000000',
};

function validator(overrides: Partial<ChainValidator> = {}): ChainValidator {
  return {
    id: 'mallvaloper130ec9f903l5ylmztxzwzawpywy2s43xr5j6h0s',
    operatorAddress: 'mallvaloper130ec9f903l5ylmztxzwzawpywy2s43xr5j6h0s',
    name: 'validator1',
    description: '',
    commission: 10,
    apr: 77.51,
    totalStaked: 1000,
    uptime: 100,
    logo: '🛡️',
    status: 'BOND_STATUS_BONDED',
    ...overrides,
  };
}

function emptyList(source: 'v1' | 'v1beta1' | 'unavailable') {
  return {
    ok: true,
    data: { proposals: [], stats: { total: 0, active: 0 }, source },
  } as never;
}

function votingPower(totalStaked: string, liquidStake: string | null) {
  return { ok: true, data: { address: ADDRESS, totalStaked, liquidStake, denom: 'stake', delegations: [] } } as never;
}

/**
 * The reviewer-capacity card with no ballot on the table. These tests are about the
 * on-chain half; the off-chain card must not put a second pair of Yes/No buttons on
 * the page while the proposal modal is open.
 */
function idleCapacity() {
  return {
    ok: true,
    data: {
      snapshot: {
        measured_at: '2026-12-07T12:00:00.000Z',
        reviewers_per_task: 6,
        ceiling: 12,
        staked_reviewers: 3,
        eligible_reviewers: 3,
        open_submissions: 1,
        open_vote_slots: 4,
        unassigned_submissions: 0,
        projected_vote_slots: 4,
        votes_per_reviewer: 2,
        minutes_per_vote: 2.5,
        minutes_to_clear: 5,
        band_minutes: 3,
        trigger_votes: 5,
        pending_applicants: 0,
        approvable_accounts: [],
        allow_list_readable: true,
        overloaded: false,
      },
      blocker: 'not_overloaded',
      bonus_reviewers: 0,
      next_poll_at: null,
      open_poll: null,
      can_vote: false,
      recent: [],
    },
  } as never;
}

describe('Governance', () => {
  beforeEach(() => {
    store.reset();
    // governanceApi is a class instance: its methods live on the prototype, so
    // Object.values(governanceApi) is empty and a bulk reset silently skips it.
    vi.mocked(governanceApi.listProposals).mockReset();
    vi.mocked(governanceApi.getVotingPower).mockReset();
    vi.mocked(governanceApi.getRules).mockReset();
    vi.mocked(governanceApi.getUserVote).mockReset();
    vi.mocked(governanceApi.getReviewerCapacity).mockReset();
    vi.mocked(governanceApi.listProposals).mockResolvedValue(emptyList('v1'));
    vi.mocked(governanceApi.getVotingPower).mockResolvedValue(votingPower('0', '99990381'));
    vi.mocked(governanceApi.getRules).mockResolvedValue({ ok: true, data: { rules: RULES } });
    vi.mocked(governanceApi.getUserVote).mockResolvedValue({ ok: true, data: { userVote: { voted: false } } });
    vi.mocked(governanceApi.getReviewerCapacity).mockResolvedValue(idleCapacity());
    vi.mocked(validatorsApi.list).mockReset().mockResolvedValue({ ok: true, data: { validators: [validator()] } } as never);
    vi.mocked(delegate).mockReset().mockResolvedValue({ txHash: 'DELEGATETXHASH' } as never);
    vi.mocked(submitProposal).mockReset().mockResolvedValue({ txHash: 'PROPOSETXHASH' } as never);
    vi.mocked(castVote).mockReset().mockResolvedValue({ txHash: 'VOTETXHASH' } as never);
    vi.mocked(castWeightedVote).mockReset().mockResolvedValue({ txHash: 'WEIGHTEDTXHASH' } as never);
    vi.mocked(requestMnemonic).mockReset().mockResolvedValue(MNEMONIC);

    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();
  });

  test("shows the chain's own quorum, deposit and unbonding rather than guesses", async () => {
    render(<Governance />);
    await waitFor(() => expect(governanceApi.getRules).toHaveBeenCalled());

    expect(await screen.findByText('How this chain decides')).toBeInTheDocument();
    expect(screen.getByText('33.4%')).toBeInTheDocument();
    // 0.334 × the 1,000 STAKE bonded, computed by the backend from live params.
    expect(screen.getByText(/334 STAKE of the 1,000 STAKE bonded must vote/)).toBeInTheDocument();
    expect(screen.getByText('50.0%')).toBeInTheDocument();
    expect(screen.getByText('2 days')).toBeInTheDocument();
    expect(screen.getByText('21 days')).toBeInTheDocument();
    expect(screen.getByText(/a vetoed deposit is burned/)).toBeInTheDocument();
  });

  test("names the denom the chain reports, not a hardcoded STAKE", async () => {
    vi.mocked(governanceApi.getRules).mockResolvedValue({ ok: true, data: { rules: { ...RULES, denom: 'photon' } } });

    render(<Governance />);
    expect(await screen.findByText(/Delegate some PHOTON to gain real voting weight/)).toBeInTheDocument();
    expect(screen.queryByText(/Delegate some STAKE/)).not.toBeInTheDocument();
  });

  test('says data is unavailable when the node did not answer, instead of "no proposals"', async () => {
    vi.mocked(governanceApi.listProposals).mockResolvedValue(emptyList('unavailable'));

    render(<Governance />);
    expect(await screen.findByText('Proposal data unavailable')).toBeInTheDocument();
    expect(screen.queryByText('No proposals on this chain yet')).not.toBeInTheDocument();
  });

  test('offers the first proposal when the chain answered with an empty ledger', async () => {
    render(<Governance />);
    expect(await screen.findByText('No proposals on this chain yet')).toBeInTheDocument();
    expect(screen.getByText('Submit the first proposal')).toBeInTheDocument();
    expect(screen.queryByText('Proposal data unavailable')).not.toBeInTheDocument();
  });

  test('delegates to a bonded validator and sends base units of the chain denom', async () => {
    // NOT_BONDED contains "BONDED": a substring match would pick the operator
    // that cannot take the delegation.
    vi.mocked(validatorsApi.list).mockResolvedValue({
      ok: true,
      data: { validators: [validator({ operatorAddress: 'mallvaloper1notbonded', name: 'Jailed', status: 'BOND_STATUS_NOT_BONDED' }), validator()] },
    } as never);

    render(<Governance />);
    await waitFor(() => expect(validatorsApi.list).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Delegate stake'));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }));

    await waitFor(() =>
      expect(delegate).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        validatorAddress: 'mallvaloper130ec9f903l5ylmztxzwzawpywy2s43xr5j6h0s',
        amount: '5000000',
        denom: 'stake',
      })
    );
  });

  test('lets the user pick which bonded validator receives the delegation', async () => {
    const second = 'mallvaloper1secondbondedvalidatorxxxxxxxxxxxx';
    vi.mocked(validatorsApi.list).mockResolvedValue({
      ok: true,
      data: { validators: [validator(), validator({ operatorAddress: second, name: 'validator2' })] },
    } as never);

    render(<Governance />);
    await waitFor(() => expect(validatorsApi.list).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Delegate stake'));
    fireEvent.change(screen.getByLabelText('Choose validator'), { target: { value: second } });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }));

    await waitFor(() =>
      expect(delegate).toHaveBeenCalledWith(expect.objectContaining({ validatorAddress: second }))
    );
  });

  test('refuses a delegation above the spendable balance before signing anything', async () => {
    render(<Governance />);
    await waitFor(() => expect(governanceApi.getVotingPower).toHaveBeenCalledWith(ADDRESS));

    fireEvent.click(screen.getByText('Delegate stake'));
    // 99.99 STAKE spendable; the wallet would pay gas for a MsgDelegate the
    // bank module then rejects.
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }));

    await waitFor(() => expect(delegate).not.toHaveBeenCalled());
    expect(requestMnemonic).not.toHaveBeenCalled();
  });

  test('disables delegating when the wallet holds no bond denom, and says why', async () => {
    vi.mocked(governanceApi.getVotingPower).mockResolvedValue(votingPower('0', '0'));

    render(<Governance />);
    await waitFor(() => expect(governanceApi.getVotingPower).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Delegate stake'));
    expect(screen.getByText(/No STAKE to delegate/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delegate' })).toBeDisabled();
  });

  test("shows an unreadable spendable balance as unknown, not as zero", async () => {
    // The backend answers null when the bank module could not be asked. A zero
    // here would disable the Delegate button and tell the user they own nothing.
    vi.mocked(governanceApi.getVotingPower).mockResolvedValue(votingPower('0', null));

    render(<Governance />);
    await waitFor(() => expect(governanceApi.getVotingPower).toHaveBeenCalled());

    fireEvent.click(screen.getByText('Delegate stake'));
    expect(screen.getByText(/Spendable STAKE:/)).toHaveTextContent('unknown');
    expect(screen.getByRole('button', { name: 'Delegate' })).toBeEnabled();
    expect(screen.queryByText(/No STAKE to delegate/)).not.toBeInTheDocument();
  });

  test('prefills the proposal deposit with the chain minimum and submits it as base units', async () => {    render(<Governance />);
    await waitFor(() => expect(governanceApi.getRules).toHaveBeenCalled());

    fireEvent.click(screen.getByText('+ New proposal'));
    // min_deposit 10000000 / 1e6: the field arrives prefilled with the chain's
    // own floor instead of an empty box the user guesses at.
    await screen.findByDisplayValue('10');

    fireEvent.change(screen.getByPlaceholderText('Proposal title'), { target: { value: 'Fund the reviewer pool' } });
    fireEvent.change(screen.getByPlaceholderText('What is this proposal about?'), { target: { value: 'Allocate 2% of emissions.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit proposal/ }));

    await waitFor(() =>
      expect(submitProposal).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        title: 'Fund the reviewer pool',
        summary: 'Allocate 2% of emissions.',
        initialDepositAmount: '10000000',
        denom: 'stake',
        module: 'cosmos',
      })
    );
  });

  test('stops a deposit above the spendable balance and warns when it cannot activate a proposal', async () => {
    vi.mocked(governanceApi.getVotingPower).mockResolvedValue(votingPower('0', '1000000'));

    render(<Governance />);
    await waitFor(() => expect(governanceApi.getVotingPower).toHaveBeenCalled());

    fireEvent.click(screen.getByText('+ New proposal'));
    expect(await screen.findByText(/not enough to activate a proposal on your own/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Proposal title'), { target: { value: 'Anything' } });
    fireEvent.change(screen.getByPlaceholderText('What is this proposal about?'), { target: { value: 'Anything at all' } });
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit proposal/ }));

    await waitFor(() => expect(submitProposal).not.toHaveBeenCalled());
  });

  test('votes with the weight the chain reports and records the tally-affecting tx', async () => {
    vi.mocked(governanceApi.getVotingPower).mockResolvedValue(votingPower('25000000', '99990381'));
    vi.mocked(governanceApi.listProposals).mockResolvedValue({
      ok: true,
      data: {
        proposals: [{
          id: '3',
          status: 'active',
          statusRaw: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Raise the reviewer reward',
          summary: 'KSh 0.49 per valid vote.',
          totalDeposit: [],
          tally: { yes: '10', no: '0', abstain: '0', total: '10', yesPct: 100, noPct: 0, abstainPct: 0, vetoPct: 0 },
        }],
        stats: { total: 1, active: 1 },
        source: 'v1',
      },
    } as never);

    render(<Governance />);
    fireEvent.click(await screen.findByText('Raise the reviewer reward'));

    expect(await screen.findByText(/Voting with weight: 25 STAKE/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    await waitFor(() =>
      expect(castVote).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        proposalId: '3',
        option: 'VOTE_OPTION_YES',
        module: 'cosmos',
      })
    );
  });

  test('votes through the in-house x/governance module when the chain reports it', async () => {
    vi.mocked(governanceApi.listProposals).mockResolvedValue({
      ok: true,
      data: {
        proposals: [{
          id: '0',
          module: 'custom',
          status: 'active',
          statusRaw: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Set badge_issuer and points_issuer',
          summary: 'Rotated issuer addresses.',
          messages: ['/marketplace.badge.v1.MsgUpdateParams'],
          totalDeposit: [{ denom: 'stake', amount: '2000' }],
          tally: { yes: '1000', no: '0', abstain: '0', veto: '0', total: '1000', yesPct: 100, noPct: 0, abstainPct: 0, vetoPct: 0 },
        }],
        stats: { total: 1, active: 1 },
        source: 'custom',
      },
    } as never);

    render(<Governance />);
    expect(await screen.findByText('x/governance')).toBeInTheDocument();
    fireEvent.click(await screen.findByText('Set badge_issuer and points_issuer'));

    expect(await screen.findByText(/Executable messages: \/marketplace.badge.v1.MsgUpdateParams/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    await waitFor(() =>
      expect(castVote).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        proposalId: '0',
        option: 'VOTE_OPTION_YES',
        module: 'custom',
      })
    );
  });

  test('casts a weighted split vote with exact decimal weights', async () => {
    vi.mocked(governanceApi.listProposals).mockResolvedValue({
      ok: true,
      data: {
        proposals: [{
          id: '0',
          module: 'custom',
          status: 'active',
          statusRaw: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Weighted vote proposal',
          summary: 'Split test.',
          totalDeposit: [],
          tally: { yes: '0', no: '0', abstain: '0', veto: '0', total: '0', yesPct: 0, noPct: 0, abstainPct: 0, vetoPct: 0 },
        }],
        stats: { total: 1, active: 1 },
        source: 'custom',
      },
    } as never);

    render(<Governance />);
    fireEvent.click(await screen.findByText('Weighted vote proposal'));

    fireEvent.click(await screen.findByRole('button', { name: 'Split vote' }));
    fireEvent.change(screen.getByLabelText('Yes percent'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('No percent'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: /Cast split vote/ }));

    await waitFor(() =>
      expect(castWeightedVote).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        proposalId: '0',
        module: 'custom',
        options: [
          { option: 'VOTE_OPTION_YES', weight: '0.600000000000000000' },
          { option: 'VOTE_OPTION_NO', weight: '0.400000000000000000' },
        ],
      })
    );
  });

  test('refuses to cast a weighted vote whose percentages do not add up to 100', async () => {
    vi.mocked(governanceApi.listProposals).mockResolvedValue({
      ok: true,
      data: {
        proposals: [{
          id: '4',
          module: 'custom',
          status: 'active',
          statusRaw: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Split validation',
          summary: 'x',
          totalDeposit: [],
          tally: { yes: '0', no: '0', abstain: '0', veto: '0', total: '0', yesPct: 0, noPct: 0, abstainPct: 0, vetoPct: 0 },
        }],
        stats: { total: 1, active: 1 },
        source: 'custom',
      },
    } as never);

    render(<Governance />);
    fireEvent.click(await screen.findByText('Split validation'));
    fireEvent.click(await screen.findByRole('button', { name: 'Split vote' }));
    fireEvent.change(screen.getByLabelText('Yes percent'), { target: { value: '60' } });

    expect(screen.getByRole('button', { name: /Cast split vote/ })).toBeDisabled();
    expect(castWeightedVote).not.toHaveBeenCalled();
  });
});
