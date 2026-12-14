/**
 * The chokepoint test.
 *
 * Every signing surface in the app asks for the recovery phrase through
 * requestMnemonic(), so the identity rule is enforced here rather than
 * re-remembered per screen: a `transaction` request never reaches the cipher wall
 * on an unverified account, while the non-transaction purposes — linking a
 * wallet, unlocking to look, exporting a backup — keep working, because the
 * server's own wallet-link exceptions exist for accounts that are waiting on a
 * reviewer and must not be locked out of their own funds.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mnemonicRequestBus, requestMnemonic, type MnemonicRequest } from './mnemonicAccess';
import { decideTxGate, notifyTxGateBlock, type TxGate } from './txGate';
import { getColdSessionMnemonic } from './coldSession';
import { toast } from '../components/ui';

vi.mock('./txGate', () => ({ decideTxGate: vi.fn(), notifyTxGateBlock: vi.fn() }));
vi.mock('./coldSession', () => ({ getColdSessionMnemonic: vi.fn(() => null) }));
vi.mock('../components/ui', () => ({ toast: vi.fn() }));

const GATE_REFUSAL: TxGate = {
  state: 'kyc_required',
  allowed: false,
  blocked: true,
  message: 'Verify your identity before transacting.',
  action: { label: 'Verify identity', href: '#/kyc' },
  verdict: 'not_submitted',
};

const ALLOWED: TxGate = {
  ...GATE_REFUSAL, state: 'allowed', allowed: true, blocked: false, message: '', action: null, verdict: 'verified',
};

const decide = vi.mocked(decideTxGate);

/** Collects what the wall is asked to answer, so a test can see whether it opened. */
function watchTheWall() {
  const requests: MnemonicRequest[] = [];
  mnemonicRequestBus.listeners.clear();
  mnemonicRequestBus.listeners.add((req) => requests.push(req));
  return requests;
}

beforeEach(() => {
  decide.mockReset();
  vi.mocked(notifyTxGateBlock).mockReset();
  vi.mocked(toast).mockReset();
  vi.mocked(getColdSessionMnemonic).mockReset().mockReturnValue(null);
});

describe('the phrase request carries a purpose', () => {
  it('refuses a transaction before the wall opens, and explains itself', async () => {
    decide.mockResolvedValue(GATE_REFUSAL);
    const requests = watchTheWall();

    await expect(requestMnemonic()).resolves.toBeNull();

    expect(requests).toHaveLength(0);
    expect(notifyTxGateBlock).toHaveBeenCalledWith(GATE_REFUSAL);
    expect(toast).toHaveBeenCalledWith(GATE_REFUSAL.message, false);
  });

  it('refuses an attached cold wallet too, since a drive moves value the same way', async () => {
    decide.mockResolvedValue(GATE_REFUSAL);
    vi.mocked(getColdSessionMnemonic).mockReturnValue('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    const requests = watchTheWall();

    await expect(requestMnemonic({ purpose: 'transaction' })).resolves.toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('offers the wall once the account is verified', async () => {
    decide.mockResolvedValue(ALLOWED);
    const requests = watchTheWall();

    const granted = requestMnemonic();
    await Promise.resolve();
    expect(requests).toHaveLength(1);
    requests[0].resolve('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    await expect(granted).resolves.toMatch(/abandon/);
  });

  it('never consults the transaction gate to link a wallet or to look', async () => {
    for (const purpose of ['wallet_link', 'view'] as const) {
      const requests = watchTheWall();
      const granted = requestMnemonic({ purpose });
      await Promise.resolve();
      expect(requests).toHaveLength(1, `${purpose} is not a transaction`);
      requests[0].resolve(null);
      await granted;
    }
    expect(decide).not.toHaveBeenCalled();
  });
});
