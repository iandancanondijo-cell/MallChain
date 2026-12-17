/**
 * Real x/staking delegation controls: delegate to a chosen bonded validator,
 * undelegate (start unbonding), and redelegate to another bonded validator.
 * Separate from the MALL reward-pool staking above it — this is the position
 * that carries governance voting power.
 */
import { useCallback, useEffect, useState } from 'react';
import { useStoreSlice } from '../../store/hooks';
import { Modal, fmtNum, toast } from '../../components/ui';
import { governanceApi, type GovRules, type VotingPower } from '../../services/governanceApi';
import { validatorsApi, isBondedValidator, type ChainValidator } from '../../services/validatorsApi';
import { delegate, undelegate, redelegate, DelegateTxError } from '../../services/stakingDelegateTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useTxGate } from '../../hooks/useTxGate';
import WalletGateNotice from '../wallet/WalletGateNotice';

const STAKE_DECIMALS = 6;
const toDisplay = (base: string) => Number(base) / 10 ** STAKE_DECIMALS;
const toBaseUnits = (display: number) => Math.round(display * 10 ** STAKE_DECIMALS).toString();

function humanDuration(seconds: string | null | undefined): string | null {
  const s = Number(String(seconds ?? '').replace(/s$/, ''));
  if (!Number.isFinite(s) || s <= 0) return null;
  if (s % 86400 === 0) { const d = s / 86400; return `${d} day${d === 1 ? '' : 's'}`; }
  if (s % 3600 === 0) { const h = s / 3600; return `${h} hour${h === 1 ? '' : 's'}`; }
  if (s % 60 === 0) { const m = s / 60; return `${m} minutes`; }
  return `${s} seconds`;
}

type Delegation = VotingPower['delegations'][number];
type ActionState = { kind: 'undelegate' | 'redelegate'; delegation: Delegation };

export default function ValidatorStaking({ onChanged }: { onChanged?: () => void }) {
  const address = useStoreSlice((s) => s.wallet.address);
  const pinEncryptedMnemonic = useStoreSlice((s) => s.wallet.pinEncryptedMnemonic);
  const { gate: txGate, refresh: refreshTxGate } = useTxGate();
  const txGateBlocked = txGate.blocked && txGate.state !== 'checking';

  const [validators, setValidators] = useState<ChainValidator[]>([]);
  const [validatorsError, setValidatorsError] = useState<string | null>(null);
  const [power, setPower] = useState<VotingPower | null>(null);
  const [powerError, setPowerError] = useState<string | null>(null);
  const [rules, setRules] = useState<GovRules | null>(null);
  const [loading, setLoading] = useState(false);

  const [selectedValidator, setSelectedValidator] = useState('');
  const [delegateAmount, setDelegateAmount] = useState('');
  const [delegateBusy, setDelegateBusy] = useState(false);

  const [action, setAction] = useState<ActionState | null>(null);
  const [actionAmount, setActionAmount] = useState('');
  const [actionDest, setActionDest] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    const [vr, pr, rr] = await Promise.all([
      validatorsApi.list(),
      governanceApi.getVotingPower(address),
      governanceApi.getRules(),
    ]);
    if (vr.ok && vr.data) {
      const bonded = vr.data.validators.filter((v) => isBondedValidator(v.status));
      setValidators(bonded);
      setValidatorsError(null);
      setSelectedValidator((cur) =>
        bonded.some((v) => v.operatorAddress === cur) ? cur : (bonded[0]?.operatorAddress ?? '')
      );
    } else {
      setValidatorsError(vr.error || 'Failed to load validators');
    }
    if (pr.ok && pr.data) {
      setPower(pr.data);
      setPowerError(null);
    } else {
      setPowerError(pr.error || 'Failed to load delegations');
    }
    if (rr.ok && rr.data?.rules) setRules(rr.data.rules);
    setLoading(false);
  }, [address]);

  useEffect(() => { load(); }, [load]);

  if (!address) return null;

  const bondDenom = power?.denom ?? rules?.denom ?? 'stake';
  const bondUnit = bondDenom.toUpperCase();
  const liquid = power ? (power.liquidStake == null ? null : toDisplay(power.liquidStake)) : null;
  const unbondingLabel = humanDuration(rules?.unbondingPeriod ?? null);
  const delegations = power?.delegations ?? [];

  const nameFor = (addr: string) => {
    const v = validators.find((x) => x.operatorAddress === addr);
    return v ? v.name : `${addr.slice(0, 16)}…`;
  };

  const doDelegate = async () => {
    if (!pinEncryptedMnemonic) return toast('Wallet not connected', false);
    const target = validators.find((v) => v.operatorAddress === selectedValidator);
    if (!target) return toast('Choose a bonded validator', false);
    const amt = Number(delegateAmount);
    if (!Number.isFinite(amt) || amt <= 0) return toast('Enter a valid amount', false);
    if (liquid !== null && amt > liquid) {
      return toast(`That is more than your ${liquid.toLocaleString()} ${bondUnit} balance`, false);
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setDelegateBusy(true);
    try {
      const result = await delegate({
        mnemonic,
        fromAddress: address,
        validatorAddress: target.operatorAddress,
        amount: toBaseUnits(amt),
        denom: bondDenom,
      });
      toast(`Delegated — tx ${result.txHash.slice(0, 10)}…`);
      setDelegateAmount('');
      await load();
      onChanged?.();
    } catch (e) {
      toast(e instanceof DelegateTxError || e instanceof Error ? e.message : 'Delegation failed', false);
    } finally {
      setDelegateBusy(false);
    }
  };

  const openAction = (kind: ActionState['kind'], delegation: Delegation) => {
    setAction({ kind, delegation });
    setActionAmount(String(toDisplay(delegation.amount)));
    setActionDest(
      validators.find((v) => v.operatorAddress !== delegation.validatorAddress)?.operatorAddress ?? ''
    );
  };

  const doAction = async () => {
    if (!action) return;
    if (!pinEncryptedMnemonic) return toast('Wallet not connected', false);
    const amt = Number(actionAmount);
    if (!Number.isFinite(amt) || amt <= 0) return toast('Enter a valid amount', false);
    const maxDisplay = toDisplay(action.delegation.amount);
    if (amt > maxDisplay + 1e-9) {
      return toast(`That is more than your ${maxDisplay} ${bondUnit} delegation`, false);
    }
    if (action.kind === 'redelegate') {
      if (!actionDest) return toast('Choose a destination validator', false);
      if (actionDest === action.delegation.validatorAddress) {
        return toast('Choose a different destination validator', false);
      }
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setActionBusy(true);
    try {
      const amount = toBaseUnits(amt);
      const denom = action.delegation.denom || bondDenom;
      if (action.kind === 'undelegate') {
        const result = await undelegate({
          mnemonic,
          fromAddress: address,
          validatorAddress: action.delegation.validatorAddress,
          amount,
          denom,
        });
        toast(`Unbonding started — tx ${result.txHash.slice(0, 10)}…`);
      } else {
        const result = await redelegate({
          mnemonic,
          fromAddress: address,
          validatorSrcAddress: action.delegation.validatorAddress,
          validatorDstAddress: actionDest,
          amount,
          denom,
        });
        toast(`Redelegated — tx ${result.txHash.slice(0, 10)}…`);
      }
      setAction(null);
      await load();
      onChanged?.();
    } catch (e) {
      toast(e instanceof DelegateTxError || e instanceof Error ? e.message : 'Transaction failed', false);
    } finally {
      setActionBusy(false);
    }
  };

  const destinations = validators.filter((v) => v.operatorAddress !== action?.delegation.validatorAddress);

  return (
    <div className="grid-2 mt">
      <div className="card card-glow bg-gradient-card">
        <div className="sec-title">
          <h2>Delegate {bondUnit}</h2>
          <button className="sec-link-btn" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
        <div className="tiny muted mb">
          Spendable {bondUnit}:{' '}
          <b>{liquid === null ? 'unknown' : liquid.toLocaleString()}</b> — this is the bank balance of{' '}
          {bondUnit}, separate from your MALL balance.
        </div>
        {validatorsError && (
          <div className="tiny mb" style={{ color: 'var(--red)' }}>
            {validatorsError}
          </div>
        )}
        <div className="field mb">
          <label htmlFor="validator-select">Validator</label>
          <select
            id="validator-select"
            aria-label="Choose validator"
            className="input"
            value={selectedValidator}
            onChange={(e) => setSelectedValidator(e.target.value)}
            disabled={validators.length === 0}
          >
            {validators.length === 0 && <option value="">No bonded validators available</option>}
            {validators.map((v) => (
              <option key={v.operatorAddress} value={v.operatorAddress}>
                {v.name} · {v.operatorAddress.slice(0, 18)}… · {fmtNum(v.totalStaked)} {bondUnit}
              </option>
            ))}
          </select>
        </div>
        <div className="field mb">
          <label>Amount ({bondUnit})</label>
          <input
            className="input"
            type="number"
            min="0"
            step="0.000001"
            aria-label="Delegate amount"
            value={delegateAmount}
            onChange={(e) => setDelegateAmount(e.target.value)}
          />
        </div>
        {liquid === 0 && (
          <div className="tiny mb" style={{ color: 'var(--red)' }}>
            No {bondUnit} to delegate — swap for it or receive some first; MALL cannot be delegated.
          </div>
        )}
        <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />
        <button
          className="btn btn-primary"
          onClick={doDelegate}
          disabled={
            delegateBusy || txGateBlocked || !selectedValidator || validators.length === 0 || liquid === 0
          }
        >
          {delegateBusy && <span className="spin" />} Delegate
        </button>
      </div>

      <div className="card card-glow bg-gradient-card">
        <div className="sec-title">
          <h2>Your delegations</h2>
          <span className="sub">{delegations.length} validator{delegations.length === 1 ? '' : 's'}</span>
        </div>
        {powerError && (
          <div className="tiny mb" style={{ color: 'var(--red)' }}>
            {powerError}
          </div>
        )}
        {!power && !powerError && loading && (
          <div className="wallet-empty-inline">Loading delegations…</div>
        )}
        {power && delegations.length === 0 && (
          <div className="wallet-empty-inline">
            No validator delegations yet — delegate {bondUnit} to gain governance voting power.
          </div>
        )}
        {delegations.map((d) => {
          const display = toDisplay(d.amount);
          return (
            <div
              key={d.validatorAddress}
              className="list-row"
              style={{ display: 'flex', alignItems: 'center', gap: 10 }}
            >
              <div className="grow">
                <div className="t">{nameFor(d.validatorAddress)}</div>
                <div className="m">
                  {fmtNum(display)} {bondUnit} · {d.validatorAddress}
                </div>
              </div>
              <button
                className="btn btn-ghost btn-sm"
                disabled={txGateBlocked}
                onClick={() => openAction('redelegate', d)}
              >
                Redelegate
              </button>
              <button
                className="btn btn-ghost btn-sm"
                disabled={txGateBlocked}
                onClick={() => openAction('undelegate', d)}
              >
                Undelegate
              </button>
            </div>
          );
        })}
        {unbondingLabel && (
          <div className="tiny muted mt">
            Undelegating starts the chain's {unbondingLabel} unbonding period before the {bondUnit} returns to
            your spendable balance.
          </div>
        )}
      </div>

      {action && (
        <Modal
          title={action.kind === 'undelegate' ? 'Undelegate stake' : 'Redelegate stake'}
          onClose={() => setAction(null)}
        >
          <div className="tiny muted mb">
            {action.kind === 'undelegate' ? 'Unbonding from' : 'Moving stake from'}{' '}
            <b>{nameFor(action.delegation.validatorAddress)}</b> ({action.delegation.validatorAddress})
          </div>
          {action.kind === 'redelegate' && (
            <div className="field mb">
              <label>Destination validator</label>
              <select
                className="input"
                aria-label="Destination validator"
                value={actionDest}
                onChange={(e) => setActionDest(e.target.value)}
              >
                {destinations.length === 0 && <option value="">No other bonded validator</option>}
                {destinations.map((v) => (
                  <option key={v.operatorAddress} value={v.operatorAddress}>
                    {v.name} · {v.operatorAddress.slice(0, 18)}…
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field mb">
            <label>
              Amount ({bondUnit}) · available {fmtNum(toDisplay(action.delegation.amount))}
            </label>
            <input
              className="input"
              type="number"
              min="0"
              step="0.000001"
              aria-label={
                action.kind === 'undelegate' ? 'Undelegate amount' : 'Redelegate amount'
              }
              value={actionAmount}
              onChange={(e) => setActionAmount(e.target.value)}
            />
          </div>
          <button
            className="btn btn-primary"
            onClick={doAction}
            disabled={actionBusy || txGateBlocked || (action.kind === 'redelegate' && !actionDest)}
          >
            {actionBusy && <span className="spin" />}{' '}
            {action.kind === 'undelegate' ? 'Confirm undelegate' : 'Confirm redelegate'}
          </button>
        </Modal>
      )}
    </div>
  );
}
