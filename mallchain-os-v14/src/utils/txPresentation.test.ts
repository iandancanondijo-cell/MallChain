/**
 * txPresentation — the one place a transaction row's words, icon and time are
 * decided for the four surfaces that list transactions.
 *
 * The rule being protected: direction and category are different axes. Colour
 * and counterparty follow which side this wallet was on; the icon and the
 * words follow what the on-chain message did. And a timestamp the node never
 * reported (0) is rendered as those words, not as 1 January 1970 — the same
 * honesty applies to a balance the node has no record of, which is worded as
 * that rather than printed as 0.
 */
import { describe, it, expect } from 'vitest';
import { fmtBalance, txAmountColor, txBalanceText, txIcon, txTimeText, txTitle } from './txPresentation';
import type { Transaction } from '../services/walletApi';

const row = (overrides: Partial<Transaction>): Transaction => ({
  id: 'x',
  type: 'send',
  txType: 'send',
  txTypeLabel: 'Sent',
  amount: 1,
  asset: 'MALL',
  status: 'confirmed',
  ts: Date.parse('2026-11-03T10:00:00Z'),
  ...overrides,
});

describe('txTitle', () => {
  it('uses the server’s own label when it already carries the direction', () => {
    expect(txTitle(row({ txTypeLabel: 'Sent' }))).toBe('Sent');
    expect(txTitle(row({ type: 'receive', txType: 'receive', txTypeLabel: 'Received' }))).toBe('Received');
  });

  it('adds the direction when the category does not state it', () => {
    // A stake signed by this wallet and a purchase credited to it are both
    // 'Staked'/'Mallcoin purchase' — the reader still needs to know which way
    // the value moved.
    expect(txTitle(row({ txType: 'stake', txTypeLabel: 'Staked' }))).toBe('Staked · sent');
    expect(txTitle(row({ type: 'receive', txType: 'purchase', txTypeLabel: 'Mallcoin purchase' }))).toBe('Mallcoin purchase · received');
  });

  it('falls back to the direction when a server has no label for the row', () => {
    expect(txTitle(row({ txTypeLabel: '' })).toLowerCase()).toContain('sent');
    expect(txTitle(row({ type: 'receive', txTypeLabel: '' })).toLowerCase()).toContain('received');
  });
});

describe('txIcon', () => {
  it('follows the category, not the direction', () => {
    // Both of these are 'send' as a direction; they are not the same activity
    // and must not draw the same arrow.
    expect(txIcon(row({ type: 'send', txType: 'send' }))).not.toBe(txIcon(row({ type: 'send', txType: 'stake' })));
    expect(txIcon(row({ type: 'send', txType: 'stake' }))).toBe('📌');
  });

  it('still draws something for a category it has never heard of', () => {
    expect(txIcon(row({ txType: 'whatever_comes_next' }))).toBe('➤');
    expect(txIcon(row({ type: 'receive', txType: 'whatever_comes_next' }))).toBe('⬇');
  });
});

describe('txAmountColor', () => {
  it('follows the direction only', () => {
    expect(txAmountColor(row({ type: 'send', txType: 'stake' }))).toBe('var(--red-2)');
    expect(txAmountColor(row({ type: 'receive', txType: 'purchase' }))).toBe('var(--green-2)');
  });
});

describe('txTimeText', () => {
  it('renders a real instant', () => {
    expect(txTimeText(Date.parse('2026-11-03T10:00:00Z'), 'en-GB')).toContain('03/11/2026');
  });

  it('says the truth for an unknown time instead of printing 1970', () => {
    for (const ts of [0, Number.NaN]) {
      expect(txTimeText(ts)).toBe('time not reported');
      expect(txTimeText(ts)).not.toMatch(/1970/);
    }
  });
});

describe('fmtBalance', () => {
  it('keeps every unit the chain carries instead of abbreviating', () => {
    // fmtNum turns 1.2e6 into "1.2M", which is right for a headline and useless
    // in a ledger column: no one can reconcile it against a transaction.
    expect(fmtBalance(1_234_567.891234, 'en-US')).toBe('1,234,567.891234');
    expect(fmtBalance(1178.5, 'en-US')).toBe('1,178.50');
  });
});

describe('txBalanceText', () => {
  it('is absent rather than zero-filled when the row has no window', () => {
    expect(txBalanceText(row({}))).toBeNull();
    expect(txBalanceText(row({ balance: undefined }))).toBeNull();
  });

  it('states the pair the chain recorded, and the difference between them', () => {
    // A 62 MALL transfer whose sender was debited the fee as well: the change is
    // what left the wallet, which the amount alone does not say.
    const bal = txBalanceText(row({ balance: { asset: 'MALL', atBlock: 173685, before: 1240.500601, after: 1178.5 } }), 'en-US');

    expect(bal).toMatchObject({ before: '1,240.500601', after: '1,178.50', delta: '−62.000601', direction: 'down', block: 173685, blockText: '173,685' });
  });

  it('says "first recorded" instead of claiming a balance of zero before it', () => {
    // The transaction that funded a wallet has no prior state to have changed
    // from; 0 would be a different claim from "not recorded".
    const bal = txBalanceText(row({ balance: { asset: 'MALL', atBlock: 51, before: null, after: 62 } }), 'en-US');

    expect(bal).toMatchObject({ before: null, after: '62.00', delta: null, direction: 'flat' });
  });

  it('reads no movement as no movement', () => {
    // Two rows in one block share their window, so a row can genuinely leave the
    // balance where it found it once another row in the same block offsets it.
    expect(txBalanceText(row({ balance: { asset: 'MALL', atBlock: 9, before: 10, after: 10 } }), 'en-US')).toMatchObject({
      delta: '±0.00',
      direction: 'flat',
    });
  });

  it('rounds the difference rather than differing rounded values', () => {
    // 0.3 - 0.1 is 0.19999999999999998 in binary floating point, which would
    // print as +0.200000 against a 0.2 amount and look like a fee that is not there.
    expect(txBalanceText(row({ balance: { asset: 'MALL', atBlock: 9, before: 0.1, after: 0.3 } }), 'en-US')).toMatchObject({
      delta: '+0.20',
      direction: 'up',
    });
  });
});
