/**
 * Validator staking UX — delegate to a chosen bonded validator, undelegate
 * (unbond) from a position, and redelegate between bonded validators. All three
 * must reach the real signing builders with base-unit amounts.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ValidatorStaking from './ValidatorStaking';
import { store } from '../../store/store';
import { governanceApi } from '../../services/governanceApi';
import { validatorsApi, type ChainValidator } from '../../services/validatorsApi';
import { delegate, undelegate, redelegate } from '../../services/stakingDelegateTx';
import { requestMnemonic } from '../../services/mnemonicAccess';

vi.mock('../../services/governanceApi', () => ({
  governanceApi: { getVotingPower: vi.fn(), getRules: vi.fn() },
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

vi.mock('../../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
}));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const MNEMONIC = Array(12).fill('abandon').join(' ');
const V1 = 'mallvaloper130ec9f903l5ylmztxzwzawpywy2s43xr5j6h0s';
const V2 = 'mallvaloper1qvdrzjzlw6x6fw7jayqpwtj9t3ec4gdchnnmtc';

function validator(overrides: Partial<ChainValidator> = {}): ChainValidator {
  return {
    id: V1,
    operatorAddress: V1,
    name: 'alpha',
    description: '',
    commission: 10,
    apr: 20,
    totalStaked: 1000,
    uptime: 100,
    logo: '🛡️',
    status: 'BOND_STATUS_BONDED',
    ...overrides,
  };
}

describe('ValidatorStaking', () => {
  const onChanged = vi.fn();

  beforeEach(() => {
    store.reset();
    onChanged.mockReset();
    vi.mocked(delegate).mockReset().mockResolvedValue({ txHash: 'DELEGATETX' } as never);
    vi.mocked(undelegate).mockReset().mockResolvedValue({ txHash: 'UNDELTX' } as never);
    vi.mocked(redelegate).mockReset().mockResolvedValue({ txHash: 'REDELTX' } as never);
    vi.mocked(requestMnemonic).mockReset().mockResolvedValue(MNEMONIC);

    vi.mocked(validatorsApi.list).mockReset().mockResolvedValue({
      ok: true,
      data: {
        validators: [
          validator(),
          validator({ operatorAddress: V2, name: 'beta' }),
          validator({ operatorAddress: 'mallvaloper1notbonded', name: 'Jailed', status: 'BOND_STATUS_NOT_BONDED' }),
        ],
      },
    } as never);
    vi.mocked(governanceApi.getVotingPower).mockReset().mockResolvedValue({
      ok: true,
      data: {
        address: ADDRESS,
        totalStaked: '20000000',
        liquidStake: '500000000',
        denom: 'stake',
        delegations: [{ validatorAddress: V1, amount: '20000000', denom: 'stake' }],
      },
    } as never);
    vi.mocked(governanceApi.getRules).mockReset().mockResolvedValue({
      ok: true,
      data: {
        rules: {
          available: true,
          denom: 'stake',
          minDeposit: null,
          maxDepositPeriod: null,
          votingPeriod: null,
          expeditedVotingPeriod: null,
          expeditedMinDeposit: null,
          quorum: null,
          threshold: null,
          vetoThreshold: null,
          burnVoteVeto: null,
          unbondingPeriod: '1814400s',
          bondedStake: null,
          quorumStake: null,
        },
      },
    } as never);

    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.user.authed = true;
    store.state.user.id = 'validator-staking-test';
    store.state.user.kycLevel = 2;
    store.commit();
  });

  test('offers only bonded validators and delegates to the chosen one in base units', async () => {
    render(<ValidatorStaking onChanged={onChanged} />);
    const select = (await screen.findByLabelText('Choose validator')) as HTMLSelectElement;
    await waitFor(() => expect(select).toHaveValue(V1));
    expect(screen.queryByRole('option', { name: /Jailed/ })).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: V2 } });
    fireEvent.change(screen.getByLabelText('Delegate amount'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }));

    await waitFor(() =>
      expect(delegate).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        validatorAddress: V2,
        amount: '25000000',
        denom: 'stake',
      })
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  test('does not sign a delegation larger than the spendable balance', async () => {
    render(<ValidatorStaking onChanged={onChanged} />);
    const select = (await screen.findByLabelText('Choose validator')) as HTMLSelectElement;
    await waitFor(() => expect(select).toHaveValue(V1));

    fireEvent.change(screen.getByLabelText('Delegate amount'), { target: { value: '501' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delegate' }));

    await waitFor(() => expect(delegate).not.toHaveBeenCalled());
    expect(requestMnemonic).not.toHaveBeenCalled();
  });

  test('undelegates an existing position in base units', async () => {
    render(<ValidatorStaking onChanged={onChanged} />);
    expect(await screen.findByText('alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Undelegate' }));
    const amount = await screen.findByLabelText('Undelegate amount');
    expect(amount).toHaveValue(20);

    fireEvent.change(amount, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm undelegate' }));

    await waitFor(() =>
      expect(undelegate).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        validatorAddress: V1,
        amount: '5000000',
        denom: 'stake',
      })
    );
  });

  test('refuses to undelegate more than the delegation holds', async () => {
    render(<ValidatorStaking onChanged={onChanged} />);
    expect(await screen.findByText('alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Undelegate' }));
    fireEvent.change(await screen.findByLabelText('Undelegate amount'), { target: { value: '21' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm undelegate' }));

    await waitFor(() => expect(undelegate).not.toHaveBeenCalled());
    expect(requestMnemonic).not.toHaveBeenCalled();
  });

  test('redelegates to a second bonded validator', async () => {
    render(<ValidatorStaking onChanged={onChanged} />);
    expect(await screen.findByText('alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Redelegate' }));
    const dest = (await screen.findByLabelText('Destination validator')) as HTMLSelectElement;
    // The source validator is excluded from the destination list.
    expect(Array.from(dest.options).map((o) => o.value)).toEqual([V2]);

    fireEvent.change(screen.getByLabelText('Redelegate amount'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm redelegate' }));

    await waitFor(() =>
      expect(redelegate).toHaveBeenCalledWith({
        mnemonic: MNEMONIC,
        fromAddress: ADDRESS,
        validatorSrcAddress: V1,
        validatorDstAddress: V2,
        amount: '10000000',
        denom: 'stake',
      })
    );
  });

  test('reports a validator list failure and disables delegating', async () => {
    vi.mocked(validatorsApi.list).mockResolvedValue({
      ok: false,
      error: 'The validator list could not be read from the chain. Please retry.',
    } as never);

    render(<ValidatorStaking onChanged={onChanged} />);
    expect(
      await screen.findByText('The validator list could not be read from the chain. Please retry.')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delegate' })).toBeDisabled();
  });
});
