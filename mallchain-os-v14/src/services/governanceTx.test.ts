import { describe, test, expect } from 'vitest';
import {
  decimalToAtomics,
  encodeCustomMsgVote,
  encodeCustomMsgVoteWeighted,
  encodeCustomMsgSubmitProposal,
  GovernanceTxError,
} from './governanceTx';

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function ascii(text: string): string {
  return hex(new TextEncoder().encode(text));
}

describe('governanceTx custom x/governance encoders', () => {
  test('decimalToAtomics expands decimal weights to 18-decimal atomics strings', () => {
    expect(decimalToAtomics('0.5')).toBe('500000000000000000');
    expect(decimalToAtomics('0.334')).toBe('334000000000000000');
    expect(decimalToAtomics('1')).toBe('1000000000000000000');
    expect(decimalToAtomics('0.000000000000000001')).toBe('1');
    expect(() => decimalToAtomics('abc')).toThrow(GovernanceTxError);
    expect(() => decimalToAtomics('0.1234567890123456789')).toThrow(GovernanceTxError);
  });

  test('encodes MsgVote with the custom field numbers', () => {
    const bytes = encodeCustomMsgVote({
      proposalId: '7',
      voter: 'mall1x',
      option: 1,
      metadata: '',
    });
    // field 1 (varint 7), field 2 (string "mall1x"), field 3 (varint 1)
    expect(hex(bytes)).toBe(`0807${'12' + '06' + ascii('mall1x')}1801`);
  });

  test('encodes MsgVoteWeighted with weights as raw atomics strings', () => {
    const bytes = encodeCustomMsgVoteWeighted({
      proposalId: '7',
      voter: 'mall1x',
      options: [
        { option: 1, weight: '0.6' },
        { option: 3, weight: '0.4' },
      ],
      metadata: '',
    });
    const out = hex(bytes);
    expect(out).toContain(`08 07`.replace(/ /g, ''));
    expect(out).toContain(ascii('mall1x'));
    expect(out).toContain(ascii('600000000000000000'));
    expect(out).toContain(ascii('400000000000000000'));
    // option submessage tags inside repeated field 3
    expect(out).toContain('1a' + '16' + '0801');
    expect(out).toContain('1a' + '16' + '0803');
  });

  test('encodes MsgSubmitProposal with proposer, metadata, title, summary and coin deposit', () => {
    const bytes = encodeCustomMsgSubmitProposal({
      proposer: 'mall1proposer',
      metadata: 'signal-proposal:Signal',
      title: 'Signal',
      summary: 'A signal proposal',
      initialDeposit: [{ denom: 'stake', amount: '1000' }],
      expedited: false,
    });
    const out = hex(bytes);
    // field 1 (proposer) wire type 2, 12-byte length
    expect(out.startsWith('0a0d')).toBe(true);
    expect(out).toContain(ascii('mall1proposer'));
    expect(out).toContain(ascii('signal-proposal:Signal'));
    expect(out).toContain(ascii('Signal'));
    expect(out).toContain(ascii('A signal proposal'));
    expect(out).toContain(ascii('stake'));
    expect(out).toContain(ascii('1000'));
  });
});
