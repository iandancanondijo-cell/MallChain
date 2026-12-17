/**
 * Component-level test for WalletSend — the flow behind commit a81288e
 * ("Send never worked for real (mall1...) addresses, including genesis
 * wallets"). Unlike mallcoinTx.test.ts (which exercises the signing service
 * directly), this drives the actual component through user interaction —
 * address entry, review, and the PIN-gated authorize step — the layer
 * where all three original bugs (address validation, hardcoded word list,
 * local-only simulation) actually lived.
 *
 * The authorize step now calls services/mnemonicAccess.ts's requestMnemonic()
 * (shows a PIN challenge modal, <PinChallengeHost/>, that isn't rendered by
 * this component-level test) instead of reading st.wallet.mnemonic directly
 * — mocked here to resolve/reject exactly like a real PIN entry would.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WalletSend from './WalletSend';
import { store } from '../../store/store';
import { sendMallcoinTransfer, sendMallcoinBatch, MallcoinTxError, TransferHeldError } from '../../services/mallcoinTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { receiveApi } from '../../services/receiveApi';
import { authService } from '../../services/auth';
import { gasSponsorApi } from '../../services/gasSponsorApi';
import { walletGuardrailsApi } from '../../services/walletGuardrailsApi';
import { RateLimitError } from '../../services/api';

/**
 * The live-value box under the amount field is driven entirely by these two
 * hooks, so the tests control them directly: `price` is whatever the oracle
 * poll last returned, and `toDisplay` is the identity function (KES shown in
 * KES) because the FX layer has its own tests in services/currency.
 */
const PRICE_LOADING = { midKes: null, loading: true, error: false };
const PRICE_READY = { midKes: 0.62, loading: false, error: false };
const PRICE_FAILED = { midKes: null, loading: false, error: true };
let price: { midKes: number | null; loading: boolean; error: boolean } = PRICE_LOADING;

vi.mock('../../hooks/useLivePrice', () => ({
  useLivePrice: () => price,
}));

vi.mock('../../services/currency', () => ({
  useCurrencyConverter: () => (amount: number | null) =>
    price.midKes === null || amount === null ? null : amount,
}));

vi.mock('../../services/mallcoinTx', () => ({
  sendMallcoinTransfer: vi.fn(),
  sendMallcoinBatch: vi.fn(),
  MallcoinTxError: class MallcoinTxError extends Error {
    code?: string;
    constructor(message: string, code?: string) {
      super(message);
      this.code = code;
    }
  },
  TransferHeldError: class TransferHeldError extends Error {
    held = true as const;
    holdId: string;
    heldUntil: string;
    amount: number;
    reasons: string[];
    coolingOffHours: number;
    constructor(info: { holdId?: string; heldUntil?: string; amount?: number; reasons?: string[]; coolingOffHours?: number; message?: string }) {
      super(info.message || 'held');
      this.holdId = info.holdId || '';
      this.heldUntil = info.heldUntil || '';
      this.amount = info.amount || 0;
      this.reasons = info.reasons || [];
      this.coolingOffHours = info.coolingOffHours || 24;
    }
  },
}));

vi.mock('../../services/walletGuardrailsApi', () => ({
  walletGuardrailsApi: {
    impact: vi.fn(),
    freeze: vi.fn(),
    cancelHeld: vi.fn(),
  },
}));

const ALLOWED_IMPACT = {
  allowed: true,
  frozen: false,
  frozenUntil: null,
  requiresCoolingOff: false,
  coolingOffHours: 24,
  amount: 10,
  buckets: { essentials: 50, savings: 15, safeToSpend: 35 },
  liquidBalanceMlcns: 100,
  safeToSpendMlcns: 35,
  percentOfSafeToSpend: 28.6,
  percentOfBalance: 10,
  reasons: [],
  warnings: [],
  insufficient: false,
  message: 'Within your Money Guard rails.',
  enforcement: 'app_api',
};

vi.mock('../../services/faucetApi', () => ({
  faucetApi: { fundGas: vi.fn() },
}));

vi.mock('../../services/gasSponsorApi', () => ({
  gasSponsorApi: { status: vi.fn(), grant: vi.fn() },
}));

vi.mock('../../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
}));

/**
 * The send page checks the recipient's stated-amount intent on every valid
 * address and claims one-time receive codes; both hit the network. Defaults
 * (no active intent, spendable code) are re-applied in beforeEach.
 */
vi.mock('../../services/receiveApi', () => ({
  // WalletSend catches this class by instanceof after a rejected broadcast —
  // mocking the module removes the real export, so the shape must be stubbed
  // here or every broadcast-failure test crashes inside its own catch block.
  ReceiveAmountMismatchError: class ReceiveAmountMismatchError extends Error {
    readonly kind = 'receive_amount_mismatch' as const;
    expectedAmountMlcns = 0;
    attemptedAmountMlcns = 0;
  },
  receiveApi: {
    getActive: vi.fn(),
    claimCode: vi.fn(),
  },
}));

vi.mock('../../hooks/useAddressBook', () => ({
  useAddressBook: () => ({ contacts: [{ id: '1', label: 'Alice', address: RECIPIENT_ADDRESS, network: 'mainnet', createdAt: 1 }], loading: false, error: '', reload: vi.fn() }),
}));

/**
 * The real scanner needs a camera, so the component tests stand in for a
 * completed decode. What they pin is the hand-off: a scan must land in exactly
 * the same two fields a typed address and amount would, no further down the
 * flow than that.
 */
vi.mock('../../components/AddressScanner', () => ({
  default: ({ onScanned }: { onScanned: (wallet: { address: string; amount: string | null; scanToken: string | null }) => void }) => (
    <button type="button" data-testid="scanner" onClick={() => onScanned(scanned)} />
  ),
}));

const SENDER_ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const RECIPIENT_ADDRESS = 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6';
const UNIFORM_MNEMONIC = Array(12).fill('abandon').join(' ');
const scanned: { address: string; amount: string | null; scanToken: string | null } =
  { address: RECIPIENT_ADDRESS, amount: '12.5', scanToken: null };

describe('WalletSend', () => {
  beforeEach(() => {
    store.reset();
    sessionStorage.clear();
    price = PRICE_LOADING;
    scanned.amount = '12.5';
    scanned.scanToken = null;
    vi.mocked(receiveApi.getActive).mockReset().mockResolvedValue({ ok: true, data: { success: true, active: null } });
    vi.mocked(receiveApi.claimCode).mockReset().mockResolvedValue({
      ok: true,
      data: { success: true, replay: false, walletAddress: RECIPIENT_ADDRESS, amountMlcns: null },
    });
    vi.mocked(sendMallcoinTransfer).mockReset();
    vi.mocked(sendMallcoinBatch).mockReset();
    vi.mocked(gasSponsorApi.status).mockReset().mockResolvedValue({
      ok: true,
      data: {
        success: true,
        configured: false,
        keyCustody: 'none',
        sponsorAddress: null,
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        spendLimitStake: 0.05,
        allowanceTtlSeconds: 86400,
        gasPrice: '0.01stake',
        reason: 'This server has no gas sponsor wallet configured.',
        allowance: null,
      },
    });
    vi.mocked(gasSponsorApi.grant).mockReset();
    vi.mocked(requestMnemonic).mockReset();
    vi.mocked(requestMnemonic).mockResolvedValue(UNIFORM_MNEMONIC);
    vi.mocked(walletGuardrailsApi.impact).mockReset().mockResolvedValue({ ok: true, data: ALLOWED_IMPACT });
    vi.mocked(walletGuardrailsApi.freeze).mockReset();
    vi.mocked(walletGuardrailsApi.cancelHeld).mockReset();

    // WalletSend now verifies the server-side wallet link (the 403
    // wallet_not_linked gate on POST /api/send/mallcoins) before broadcasting.
    // Default: the server already has this exact address linked, so the
    // signing flow proceeds; individual tests override these as needed.
    vi.spyOn(authService, 'getServerWalletLink').mockReset().mockResolvedValue({ ok: true, address: SENDER_ADDRESS });
    vi.spyOn(authService, 'linkWallet').mockReset().mockResolvedValue({ ok: true });

    store.state.wallet.address = SENDER_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.balances.MALL = 100;
    store.commit();
  });

  test('happy path: fills recipient/amount, reviews, authorizes, and broadcasts a real signed transfer', async () => {
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'REALTXHASH123',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
    });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });

    fireEvent.click(screen.getByText(/Review transaction/i));
    expect(screen.getByText('Review')).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Continue to sign/i));
    expect(screen.getByText(/Authorize transaction/i)).toBeInTheDocument();

    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));

    // The core regression: a real signed-transfer call, not a local
    // store.applyTx simulation, with the exact address/amount the user
    // entered — matching what the fixed WalletSend actually does.
    expect(sendMallcoinTransfer).toHaveBeenCalledWith({
      mnemonic: UNIFORM_MNEMONIC,
      fromAddress: SENDER_ADDRESS,
      toAddress: RECIPIENT_ADDRESS,
      amountMlcns: 10,
    });

    await waitFor(() => expect(screen.getByText('REALTXHASH123')).toBeInTheDocument());
    expect(screen.getByText('Sent 10 MALL')).toBeInTheDocument();
  });

  test('stable-value mode: exact KES input derives the MALL amount at the live oracle rate', async () => {
    price = PRICE_READY;
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'KESMODE1',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 50,
    });

    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.click(screen.getByRole('button', { name: /Send exact KES/i }));
    fireEvent.change(screen.getByLabelText('Amount in KES'), { target: { value: '31' } });

    // 31 KES / 0.62 KES per MALL = 50 MALL
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));
    expect(sendMallcoinTransfer).toHaveBeenCalledWith({
      mnemonic: UNIFORM_MNEMONIC,
      fromAddress: SENDER_ADDRESS,
      toAddress: RECIPIENT_ADDRESS,
      amountMlcns: 50,
    });
    await waitFor(() => expect(screen.getByText('KESMODE1')).toBeInTheDocument());
  });

  test('stable-value mode refuses to review when the live oracle price is unavailable', () => {
    price = PRICE_FAILED;
    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.click(screen.getByRole('button', { name: /Send exact KES/i }));
    fireEvent.change(screen.getByLabelText('Amount in KES'), { target: { value: '100' } });
    fireEvent.click(screen.getByText(/Review transaction/i));

    expect(screen.getByText(/switch to MALL/i)).toBeInTheDocument();
    expect(screen.queryByText('Transaction Summary')).not.toBeInTheDocument();
  });

  test('batch mode signs one transaction for multiple recipients', async () => {
    const SECOND_ADDRESS = 'mall1jdyn489vs8mff54plehasy25vl4xxw2tkvn5ts';
    vi.mocked(sendMallcoinBatch).mockResolvedValue({
      txHash: 'BATCHTX123',
      from: SENDER_ADDRESS,
      amount: 30,
      recipients: [
        { to: RECIPIENT_ADDRESS, amount: 10 },
        { to: SECOND_ADDRESS, amount: 20 },
      ],
    });

    render(<WalletSend />);
    fireEvent.click(screen.getByRole('button', { name: /Send to multiple recipients/i }));
    fireEvent.change(screen.getByLabelText(/Batch recipients/i), {
      target: { value: `${RECIPIENT_ADDRESS}, 10\n${SECOND_ADDRESS}, 20` },
    });

    fireEvent.click(screen.getByText(/Review transaction/i));
    expect(screen.getByText(/2 addresses/i)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(sendMallcoinBatch).toHaveBeenCalledTimes(1));
    expect(sendMallcoinBatch).toHaveBeenCalledWith({
      mnemonic: UNIFORM_MNEMONIC,
      fromAddress: SENDER_ADDRESS,
      recipients: [
        { toAddress: RECIPIENT_ADDRESS, amountMlcns: 10 },
        { toAddress: SECOND_ADDRESS, amountMlcns: 20 },
      ],
    });
    expect(sendMallcoinTransfer).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('BATCHTX123')).toBeInTheDocument());
  });

  test('sponsored gas: toggling pay-with-MLPTS grants an allowance and signs with feeGranter', async () => {
    const SPONSOR = 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw';
    vi.mocked(gasSponsorApi.status).mockResolvedValue({
      ok: true,
      data: {
        success: true,
        configured: true,
        keyCustody: 'env',
        sponsorAddress: SPONSOR,
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        spendLimitStake: 0.05,
        allowanceTtlSeconds: 86400,
        gasPrice: '0.01stake',
        reason: null,
        allowance: null,
      },
    });
    vi.mocked(gasSponsorApi.grant).mockResolvedValue({
      ok: true,
      data: {
        success: true,
        sponsored: true,
        reused: false,
        granter: SPONSOR,
        txHash: 'GRANTTX1',
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        expiration: '2030-01-01T00:00:00.000Z',
      },
    });
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'SPONTX1',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
    });
    store.state.user.authed = true;
    store.state.user.id = 'test-user';
    store.state.user.kycLevel = 2;

    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(await screen.findByLabelText(/Pay network fee with MLPTS/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));
    expect(gasSponsorApi.grant).toHaveBeenCalledWith(SENDER_ADDRESS);
    expect(sendMallcoinTransfer).toHaveBeenCalledWith({
      mnemonic: UNIFORM_MNEMONIC,
      fromAddress: SENDER_ADDRESS,
      toAddress: RECIPIENT_ADDRESS,
      amountMlcns: 10,
      feeGranter: SPONSOR,
    });
    await waitFor(() => expect(screen.getByText('SPONTX1')).toBeInTheDocument());
  });

  test('sponsored gas: a failed grant aborts the send and shows the reason', async () => {
    vi.mocked(gasSponsorApi.status).mockResolvedValue({
      ok: true,
      data: {
        success: true,
        configured: true,
        keyCustody: 'env',
        sponsorAddress: 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw',
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        spendLimitStake: 0.05,
        allowanceTtlSeconds: 86400,
        gasPrice: '0.01stake',
        reason: null,
        allowance: null,
      },
    });
    vi.mocked(gasSponsorApi.grant).mockResolvedValue({
      ok: false,
      error: 'insufficient_mlpts',
      serverMessage: "You need 1 MLPTS to sponsor this send's network fee.",
    });
    store.state.user.authed = true;
    store.state.user.id = 'test-user';
    store.state.user.kycLevel = 2;

    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(await screen.findByLabelText(/Pay network fee with MLPTS/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() =>
      expect(screen.getAllByText(/You need 1 MLPTS/i).length).toBeGreaterThan(0)
    );
    expect(gasSponsorApi.grant).toHaveBeenCalledWith(SENDER_ADDRESS);
    expect(sendMallcoinTransfer).not.toHaveBeenCalled();
  });

  test('sponsored gas: shows the server reason when no sponsor wallet is configured', async () => {
    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));

    expect(
      await screen.findByText('This server has no gas sponsor wallet configured.')
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/Pay network fee with MLPTS/i)).not.toBeInTheDocument();
  });

  test('choosing a contact fills the full recipient address', async () => {
    render(<WalletSend />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose contact' }));
    fireEvent.click(screen.getByRole('button', { name: /Alice/ }));
    expect(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i)).toHaveValue(RECIPIENT_ADDRESS);
  });

  test('cancelling the PIN challenge never calls sendMallcoinTransfer', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(null);
    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(requestMnemonic).toHaveBeenCalledTimes(1));
    expect(sendMallcoinTransfer).not.toHaveBeenCalled();
  });

  test('an invalid (non-bech32) recipient address is rejected before reaching review', async () => {
    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: '0x1234567890abcdef1234567890abcdef12345678' },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));

    await waitFor(() => expect(screen.getByText(/Invalid address — expected/i)).toBeInTheDocument());
    expect(screen.queryByText('Transaction Summary')).not.toBeInTheDocument();
  });

  test('sending to the connected wallet\'s own address is rejected before review', async () => {
    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: SENDER_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));

    await waitFor(() => expect(screen.getByText(/cannot send to your own wallet address/i)).toBeInTheDocument());
    expect(screen.queryByText('Transaction Summary')).not.toBeInTheDocument();
    expect(sendMallcoinTransfer).not.toHaveBeenCalled();
  });

  test('batch mode rejects a recipient that is the sender\'s own address', async () => {
    render(<WalletSend />);
    fireEvent.click(screen.getByRole('button', { name: /Send to multiple recipients/i }));
    fireEvent.change(screen.getByLabelText(/Batch recipients/i), {
      target: { value: `${RECIPIENT_ADDRESS}, 10\n${SENDER_ADDRESS}, 5` },
    });
    fireEvent.click(screen.getByText(/Review transaction/i));

    await waitFor(() => expect(screen.getByText(/cannot send to your own wallet address/i)).toBeInTheDocument());
    expect(screen.queryByText(/2 addresses/i)).not.toBeInTheDocument();
    expect(sendMallcoinBatch).not.toHaveBeenCalled();
  });

  test('surfaces the no-on-chain-history error with a way to get gas, instead of a raw error', async () => {
    vi.mocked(sendMallcoinTransfer).mockRejectedValue(
      new MallcoinTxError('needs a small stake balance for gas', 'NO_ON_CHAIN_HISTORY')
    );

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    expect(await screen.findByText(/Get fee tokens/i)).toBeInTheDocument();
  });

  test('an unlinked wallet is explicitly linked before broadcasting — the send still goes through', async () => {
    // Server says no link at all; WalletSend must run the PIN-verified
    // link-wallet flow itself instead of firing blind into the 403.
    vi.mocked(authService.getServerWalletLink).mockResolvedValue({ ok: true, address: null });
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'LINKEDTX456',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
    });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(authService.linkWallet).toHaveBeenCalledWith(SENDER_ADDRESS, { mnemonic: UNIFORM_MNEMONIC }));
    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('LINKEDTX456')).toBeInTheDocument();
  });

  test('a 403 wallet_not_linked from the broadcast triggers exactly one link-and-retry', async () => {
    // Pre-check passes (stale confirmation), but the relay still rejects —
    // the component must force one explicit re-link and rebroadcast once.
    vi.mocked(sendMallcoinTransfer)
      .mockRejectedValueOnce(new MallcoinTxError('wallet_not_linked'))
      .mockResolvedValueOnce({
        txHash: 'RETRYTX789',
        from: SENDER_ADDRESS,
        to: RECIPIENT_ADDRESS,
        amount: 10,
      });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(2));
    expect(authService.linkWallet).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('RETRYTX789')).toBeInTheDocument();
  });

  test('a failed best-effort link no longer blocks the send — txBytes signature is the authorization', async () => {
    // Multi-wallet: the server has no link and the explicit link attempt
    // fails, but the broadcast is still attempted and succeeds — the
    // backend relays any tx signed by the sender's own key.
    vi.mocked(authService.getServerWalletLink).mockResolvedValue({ ok: true, address: null });
    vi.mocked(authService.linkWallet).mockResolvedValue({ ok: false, reason: 'link_rejected_by_server' });
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'UNLINKEDTX55',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
    });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    await waitFor(() => expect(authService.linkWallet).toHaveBeenCalledWith(SENDER_ADDRESS, { mnemonic: UNIFORM_MNEMONIC }));
    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('UNLINKEDTX55')).toBeInTheDocument();
    expect(screen.queryByText(/Link wallet now/i)).not.toBeInTheDocument();
  });

  test('a persistent wallet_not_linked from the broadcast surfaces a clear error after exactly one retry', async () => {
    vi.mocked(sendMallcoinTransfer).mockRejectedValue(new MallcoinTxError('wallet_not_linked'));
    vi.mocked(authService.linkWallet).mockResolvedValue({ ok: false, reason: 'link_rejected_by_server' });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    expect(await screen.findByText(/didn't accept your wallet's signature/i)).toBeInTheDocument();
    // no endless retries: broadcast attempted once, auto-link once
    await waitFor(() => expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1));
    expect(authService.linkWallet).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Link wallet now/i)).not.toBeInTheDocument();
  });

  test('the amount field shows a live-value box with the typed amount priced in fiat', async () => {
    price = PRICE_READY;
    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });

    const box = document.querySelector('.wo-value-box') as HTMLElement;
    expect(box).toBeTruthy();
    expect(box.dataset.state).toBe('ready');
    // 10 MALL × 0.62 = 6.20 shown as the headline figure, plus the rate and
    // the amount+fee total (10.05 MALL) the send will actually debit.
    await waitFor(() => expect(box.textContent).toMatch(/6\.2/));
    expect(box.textContent).toContain('1 MALL ≈');
    expect(box.textContent).toContain('10.05 MALL');
    expect((box.querySelector('.wo-value-figure') as HTMLElement).textContent).not.toBe('—');
    expect((box.querySelector('.wo-value-state') as HTMLElement).textContent).toContain('on-chain buy/sell prices');
  });

  test('the live-value box stays on screen and says so when the price feed fails', async () => {
    price = PRICE_FAILED;
    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });

    const box = document.querySelector('.wo-value-box') as HTMLElement;
    expect(box.dataset.state).toBe('unavailable');
    expect((box.querySelector('.wo-value-figure') as HTMLElement).textContent).toBe('—');
    expect(box.textContent).toContain('Live price unavailable');
    // No invented number anywhere in the box while the feed is down.
    expect(box.textContent).not.toMatch(/1 MALL ≈ [^n]/);
  });

  test('the live-value box distinguishes "still loading" from "no rate"', () => {
    render(<WalletSend />);
    const box = document.querySelector('.wo-value-box') as HTMLElement;
    expect(box.dataset.state).toBe('loading');
    expect(box.textContent).toContain('Loading the live MALL price');
  });

  test('Sent step tells the truth: renders the confirmed block height from the confirmation result', async () => {
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'HEIGHTTX88',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
      confirmed: true,
      height: '589',
      timestamp: '2026-11-01T12:00:05Z',
    });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    // The old residual bug: static "pending confirmation on-chain" forever.
    // After confirmation resolves, the Sent step must state the height.
    expect(await screen.findByText(/confirmed on-chain at height 589/i)).toBeInTheDocument();
    expect(screen.getByText('Sent 10 MALL')).toBeInTheDocument();
    expect(screen.getByText('HEIGHTTX88')).toBeInTheDocument();
    expect(screen.queryByText(/awaiting confirmation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/pending confirmation on-chain/i)).not.toBeInTheDocument();
  });

  test('a 429 with Retry-After disables the Authorize button with a countdown and the PIN modal never re-opens', async () => {
    vi.mocked(sendMallcoinTransfer).mockRejectedValue(
      new RateLimitError('Too many financial operations. Please try again later.', 120)
    );

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    // First attempt goes through the PIN (once), then the 429 surfaces.
    await waitFor(() => expect(requestMnemonic).toHaveBeenCalledTimes(1));

    const authButton = screen.getByRole('button', { name: /Authorize & broadcast/i });
    expect(await screen.findByText(/Too many sends — try again in \d{1,2}:\d{2}/i)).toBeInTheDocument();
    expect(authButton).toBeDisabled();

    // While limited the PIN UI must not accept input: clicking again must NOT
    // re-prompt the mnemonic/PIN nor re-hit the broadcast endpoint.
    fireEvent.click(authButton);
    await new Promise((r) => setTimeout(r, 0));
    expect(requestMnemonic).toHaveBeenCalledTimes(1);
    expect(sendMallcoinTransfer).toHaveBeenCalledTimes(1);
  });

  test('a confirmation timeout after a successful broadcast shows an honest pending warning, not a failure', async () => {
    // Broadcast settled; confirmation polling timed out. The coins may well
    // have arrived — the Sent step must say so instead of implying failure.
    vi.mocked(sendMallcoinTransfer).mockResolvedValue({
      txHash: 'PENDINGTX7',
      from: SENDER_ADDRESS,
      to: RECIPIENT_ADDRESS,
      amount: 10,
      confirmed: false,
    });

    render(<WalletSend />);

    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    expect(
      await screen.findByText(/Broadcast succeeded — confirmation still pending; funds may already have arrived\. Check Transactions\./i)
    ).toBeInTheDocument();
    expect(screen.getByText('Sent 10 MALL')).toBeInTheDocument();
    expect(screen.getByText('PENDINGTX7')).toBeInTheDocument();
    expect(screen.queryByText(/Timed out/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed/i)).not.toBeInTheDocument();
  });

  test('scanning a wallet code loads the recipient and its stated amount into the same fields', () => {
    scanned.amount = '12.5';
    render(<WalletSend />);

    // Nothing opens until it is asked for — the camera must not start on page load.
    expect(screen.queryByTestId('scanner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Scan a wallet/i }));
    expect(screen.getByTestId('scanner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scanner'));
    expect(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i).value).toBe(RECIPIENT_ADDRESS);
    expect(screen.getByPlaceholderText('0.00').value).toBe('12.5');
    // The modal closes on a good decode, so the form is usable again immediately.
    expect(screen.queryByTestId('scanner')).not.toBeInTheDocument();
  });

  test('a scan with no stated amount fills only the recipient and leaves the amount to the sender', () => {
    scanned.amount = null;
    render(<WalletSend />);

    fireEvent.click(screen.getByRole('button', { name: /Scan a wallet/i }));
    fireEvent.click(screen.getByTestId('scanner'));

    expect(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i).value).toBe(RECIPIENT_ADDRESS);
    expect(screen.getByPlaceholderText('0.00').value).toBe('');
  });

  test('a one-time receive code is claimed before it pre-fills', async () => {
    scanned.amount = null;
    scanned.scanToken = '000000000000000000000001';
    render(<WalletSend />);

    fireEvent.click(screen.getByRole('button', { name: /Scan a wallet/i }));
    fireEvent.click(screen.getByTestId('scanner'));

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i).value).toBe(RECIPIENT_ADDRESS);
    });
    // The claim is the gate, not a side effect: nothing lands in the form
    // before the server says this account may spend the code.
    expect(vi.mocked(receiveApi.claimCode)).toHaveBeenCalledWith('000000000000000000000001');
  });

  test('a spent one-time code refuses the pre-fill and says so', async () => {
    scanned.amount = null;
    scanned.scanToken = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    // The backend answers 410 with a machine code in `error` and the display
    // prose in `serverMessage` — the banner must show the prose, not the code.
    vi.mocked(receiveApi.claimCode).mockResolvedValueOnce({
      ok: false,
      code: 410,
      error: 'scan_code_spent',
      serverMessage: 'This payment code has already been used. Ask the receiver to generate a new one, or type their wallet address.',
    });
    render(<WalletSend />);

    fireEvent.click(screen.getByRole('button', { name: /Scan a wallet/i }));
    fireEvent.click(screen.getByTestId('scanner'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/already been used/i);
    // The refused link must not smuggle the recipient into the form — the
    // address stays typeable, the code is not usable.
    expect(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i).value).toBe('');
    expect(screen.getByPlaceholderText('0.00').value).toBe('');
  });

  test('review warns when Money Guard will hold the transfer for cooling-off', async () => {
    vi.mocked(walletGuardrailsApi.impact).mockResolvedValue({
      ok: true,
      data: {
        ...ALLOWED_IMPACT,
        requiresCoolingOff: true,
        reasons: ['exceeds_safe_to_spend'],
        percentOfSafeToSpend: 28.6,
        message: 'Cooling-off hold applied',
      },
    });
    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));

    expect(await screen.findByText(/held for 24h cooling-off/i)).toBeInTheDocument();
    expect(screen.getByText(/Uses more than your Safe-to-Spend balance/i)).toBeInTheDocument();
    // A hold is not a block — the user can still proceed to sign.
    expect(screen.getByRole('button', { name: /Continue to sign/i })).not.toBeDisabled();
  });

  test('a held broadcast shows the cooling-off screen instead of a fake confirmation', async () => {
    vi.mocked(walletGuardrailsApi.impact).mockResolvedValue({
      ok: true,
      data: { ...ALLOWED_IMPACT, requiresCoolingOff: true, reasons: ['large_share_of_balance'] },
    });
    vi.mocked(sendMallcoinTransfer).mockRejectedValue(
      new TransferHeldError({
        holdId: 'hold-1',
        heldUntil: '2026-12-16T12:00:00.000Z',
        amount: 10,
        reasons: ['large_share_of_balance'],
        coolingOffHours: 24,
        message: 'Held for your protection.',
      }),
    );
    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));
    fireEvent.click(screen.getByText(/Continue to sign/i));
    fireEvent.click(screen.getByText('Authorize & broadcast'));

    expect(await screen.findByText(/Transfer held for cooling-off/i)).toBeInTheDocument();
    expect(screen.getByText(/10 MALL on hold/i)).toBeInTheDocument();
    expect(screen.getByText(/A large share of your liquid balance/i)).toBeInTheDocument();
    expect(screen.queryByText(/Sent 10 MALL/i)).not.toBeInTheDocument();
  });

  test('frozen wallet blocks review continuation and shows the freeze notice', async () => {
    vi.mocked(walletGuardrailsApi.impact).mockResolvedValue({
      ok: true,
      data: {
        ...ALLOWED_IMPACT,
        allowed: false,
        frozen: true,
        frozenUntil: '2026-12-16T12:00:00.000Z',
        message: 'Your wallet is frozen until the freeze expires.',
      },
    });
    render(<WalletSend />);
    fireEvent.change(screen.getByPlaceholderText(/mall1… \(bech32 address\)/i), {
      target: { value: RECIPIENT_ADDRESS },
    });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '10' } });
    fireEvent.click(screen.getByText(/Review transaction/i));

    expect(await screen.findByText(/Wallet frozen/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue to sign/i })).toBeDisabled();
  });
});
