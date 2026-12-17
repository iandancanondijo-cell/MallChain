/**
 * Unit tests for mallcoinTx: client-side signing + broadcast of real MALL transfers.
 * Regression coverage for the "sending from genesis wallets doesn't go through"
 * bug — this exercises the signing path directly rather than through the UI.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { api } from './api';
import { sendMallcoinTransfer, sendMallcoinBatch, MallcoinTxError } from './mallcoinTx';

vi.mock('./api', async (importOriginal) => {
  // Only the `api` singleton's methods are stubbed; RateLimitError must stay
  // the REAL class so the instanceof checks in mallcoinTx/txConfirmation keep
  // working when the module graph loads this mock.
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    api: {
      get: vi.fn(),
      post: vi.fn(),
    },
  };
});

// A real, funded genesis wallet mnemonic would sign for a mall1... address that
// doesn't match this arbitrary test mnemonic's derived address — which is exactly
// what we assert against below (the "wrong wallet loaded" case).
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('mallcoinTx.sendMallcoinTransfer', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
  });

  it('rejects when the stored mnemonic does not derive the claimed sender address', async () => {
    await expect(
      sendMallcoinTransfer({
        mnemonic: TEST_MNEMONIC,
        fromAddress: 'mall1thisisnotwhatthatmnemonicactuallyderives0000',
        toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
        amountMlcns: 10,
      })
    ).rejects.toBeInstanceOf(MallcoinTxError);

    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('rejects a self-send before fetching account info or broadcasting', async () => {
    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();

    await expect(
      sendMallcoinTransfer({
        mnemonic: TEST_MNEMONIC,
        fromAddress: account.address,
        toAddress: account.address,
        amountMlcns: 10,
      })
    ).rejects.toThrow(/cannot send to your own wallet address/i);

    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('rejects a batch containing the sender\'s own address before broadcasting', async () => {
    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();

    await expect(
      sendMallcoinBatch({
        mnemonic: TEST_MNEMONIC,
        fromAddress: account.address,
        recipients: [
          { toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6', amountMlcns: 10 },
          { toAddress: account.address, amountMlcns: 5 },
        ],
      })
    ).rejects.toThrow(/cannot send to your own wallet address/i);

    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('surfaces a friendly error when the account has no on-chain history', async () => {
    vi.mocked(api.get).mockResolvedValue({ ok: true, data: { success: true, notFound: true, accountNumber: 0, sequence: 0 } });

    // Derive the real address for TEST_MNEMONIC so we get past the address check.
    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();

    await expect(
      sendMallcoinTransfer({
        mnemonic: TEST_MNEMONIC,
        fromAddress: account.address,
        toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
        amountMlcns: 10,
      })
    ).rejects.toThrow(/no on-chain history/);

    expect(api.post).not.toHaveBeenCalled();
  });

  it('signs and broadcasts a well-formed transfer, converting MALL to 6-decimal base units', async () => {
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path.startsWith('/api/send/account/')) {
        return Promise.resolve({ ok: true, data: { success: true, notFound: false, accountNumber: 3, sequence: 7 } });
      }
      if (path.startsWith('/api/send/status/')) {
        return Promise.resolve({
          ok: true,
          data: { success: true, status: 'confirmed', code: 0, events: [] },
        });
      }
      return Promise.resolve({ ok: false, error: 'unexpected path: ' + path });
    });
    vi.mocked(api.post).mockResolvedValue({ ok: true, data: { success: true, txHash: 'ABCDEF1234' } });

    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();

    const result = await sendMallcoinTransfer({
      mnemonic: TEST_MNEMONIC,
      fromAddress: account.address,
      toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
      amountMlcns: 12.5,
    });

    expect(result.txHash).toBe('ABCDEF1234');
    expect(api.get).toHaveBeenCalledWith(`/api/send/account/${account.address}`);

    expect(api.post).toHaveBeenCalledTimes(2);
    const [simulatePath, simulateBody] = vi.mocked(api.post).mock.calls[0] as [string, { txBytes: string }];
    expect(simulatePath).toBe('/api/send/simulate');
    expect(typeof simulateBody.txBytes).toBe('string');

    const [path, body] = vi.mocked(api.post).mock.calls[1] as [string, { from: string; to: string; amount: number; txBytes: string }];
    expect(path).toBe('/api/send/mallcoins');
    expect(body.from).toBe(account.address);
    expect(body.to).toBe('mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6');
    expect(body.amount).toBe(12.5);
    // txBytes must be non-empty base64 — the actual signed TxRaw bytes.
    expect(typeof body.txBytes).toBe('string');
    expect(body.txBytes.length).toBeGreaterThan(0);
  });

  it('signs and broadcasts one batch transaction with a recipients payload', async () => {
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path.startsWith('/api/send/account/')) {
        return Promise.resolve({ ok: true, data: { success: true, notFound: false, accountNumber: 3, sequence: 7 } });
      }
      if (path.startsWith('/api/send/status/')) {
        return Promise.resolve({ ok: true, data: { success: true, status: 'confirmed', code: 0, events: [] } });
      }
      return Promise.resolve({ ok: false, error: 'unexpected path: ' + path });
    });
    vi.mocked(api.post).mockResolvedValue({ ok: true, data: { success: true, txHash: 'BATCHTX1' } });

    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();
    const recipients = [
      { toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6', amountMlcns: 10 },
      { toAddress: 'mall1jdyn489vs8mff54plehasy25vl4xxw2tkvn5ts', amountMlcns: 20 },
    ];

    const result = await sendMallcoinBatch({
      mnemonic: TEST_MNEMONIC,
      fromAddress: account.address,
      recipients,
    });

    expect(result.txHash).toBe('BATCHTX1');
    expect(result.amount).toBe(30);
    expect(result.recipients).toEqual([
      { to: recipients[0].toAddress, amount: 10 },
      { to: recipients[1].toAddress, amount: 20 },
    ]);
    expect(api.post).toHaveBeenCalledTimes(2);
    const [path, body] = vi.mocked(api.post).mock.calls[1] as [string, {
      from: string;
      recipients: { to: string; amount: number }[];
      txBytes: string;
    }];
    expect(path).toBe('/api/send/mallcoins');
    expect(body.from).toBe(account.address);
    expect(body.recipients).toEqual([
      { to: recipients[0].toAddress, amount: 10 },
      { to: recipients[1].toAddress, amount: 20 },
    ]);
    expect(typeof body.txBytes).toBe('string');
    expect(body.txBytes.length).toBeGreaterThan(0);
  });

  it('sets the feegrant sponsor as the AuthInfo fee granter when feeGranter is passed', async () => {
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path.startsWith('/api/send/account/')) {
        return Promise.resolve({ ok: true, data: { success: true, notFound: false, accountNumber: 3, sequence: 7 } });
      }
      if (path.startsWith('/api/send/status/')) {
        return Promise.resolve({ ok: true, data: { success: true, status: 'confirmed', code: 0, events: [] } });
      }
      return Promise.resolve({ ok: false, error: 'unexpected path: ' + path });
    });
    vi.mocked(api.post).mockResolvedValue({ ok: true, data: { success: true, txHash: 'GRANTFEE1' } });

    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();
    const sponsor = 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw';

    await sendMallcoinTransfer({
      mnemonic: TEST_MNEMONIC,
      fromAddress: account.address,
      toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
      amountMlcns: 1,
      feeGranter: sponsor,
    });

    const [, body] = vi.mocked(api.post).mock.calls[1] as [string, { txBytes: string }];
    const { fromBase64 } = await import('@cosmjs/encoding');
    const { TxRaw, AuthInfo } = await import('cosmjs-types/cosmos/tx/v1beta1/tx');
    const txRaw = TxRaw.decode(fromBase64(body.txBytes));
    const authInfo = AuthInfo.decode(txRaw.authInfoBytes);
    expect(authInfo.fee?.granter).toBe(sponsor);
    expect(authInfo.fee?.payer).toBe('');
  });

  it('surfaces the backend error when broadcast fails', async () => {
    vi.mocked(api.get).mockResolvedValue({ ok: true, data: { success: true, notFound: false, accountNumber: 3, sequence: 7 } });
    vi.mocked(api.post).mockResolvedValue({ ok: false, code: 400, error: 'insufficient funds' });

    const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
    const [account] = await wallet.getAccounts();

    await expect(
      sendMallcoinTransfer({
        mnemonic: TEST_MNEMONIC,
        fromAddress: account.address,
        toAddress: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
        amountMlcns: 1,
      })
    ).rejects.toThrow(/insufficient funds/);
  });
});
