// Unit coverage for the custom x/governance gRPC client and its hand-rolled
// protobuf codec. The live wire format was verified against mallchain-1: the
// LegacyDec customtype serializes as an 18-decimal atomics string on binary
// gRPC (unlike protojson's "0.500000000000000000"), so decoding must
// normalize it for the REST-shaped API/UI.

jest.mock('axios');

const custom = require('../services/customGovernanceService');

function concat(...parts) {
  return Buffer.concat(parts.filter((p) => p && p.length));
}

function varint(value) {
  let cur = BigInt(value);
  const out = [];
  while (cur > 0x7fn) {
    out.push(Number((cur & 0x7fn) | 0x80n));
    cur >>= 7n;
  }
  out.push(Number(cur));
  return Buffer.from(out);
}

function fVarint(no, value) {
  return concat(varint((no << 3) | 0), varint(value));
}

function fStr(no, value) {
  const b = Buffer.from(String(value), 'utf8');
  return concat(varint((no << 3) | 2), varint(b.length), b);
}

function fMsg(no, buf) {
  return concat(varint((no << 3) | 2), varint(buf.length), buf);
}

const proposalBuf = concat(
  fVarint(1, 7),
  fStr(11, 'Raise the reviewer reward'),
  fStr(12, 'Signal summary'),
  fStr(13, 'mall1proposer'),
  fStr(10, 'meta'),
  fVarint(3, 2),
  fMsg(4, concat(fStr(1, '10'), fStr(2, '2'), fStr(3, '1'), fStr(4, '0'))),
  fMsg(5, concat(fVarint(1, 1765550000), fVarint(2, 500000000))),
  fMsg(9, fVarint(1, 1766154800)),
  fMsg(7, concat(fStr(1, 'stake'), fStr(2, '2000'))),
  fMsg(2, concat(fStr(1, '/marketplace.badge.v1.MsgUpdateParams'), fStr(2, 'msg-bytes'))),
  fVarint(14, 1)
);

const tallyBuf = concat(fStr(1, '11'), fStr(2, '3'), fStr(3, '2'), fStr(4, '1'));

const voteBuf = concat(
  fVarint(1, 7),
  fStr(2, 'mall1voter'),
  fMsg(3, concat(fVarint(1, 1), fStr(2, '600000000000000000'))),
  fMsg(3, concat(fVarint(1, 3), fStr(2, '400000000000000000'))),
  fStr(4, 'vote-meta')
);

const paramsBuf = concat(
  fMsg(1, concat(fStr(1, 'stake'), fStr(2, '1000'))),
  fMsg(2, fVarint(1, 604800)),
  fStr(3, '500000000000000000'),
  fStr(4, '334000000000000000'),
  fStr(5, '334000000000000000')
);

describe('customGovernanceService codec', () => {
  test('decodes a proposal with its messages, tally and timestamps', () => {
    const p = custom.decodeProposal(proposalBuf);
    expect(p).toMatchObject({
      id: '7',
      status: 'PROPOSAL_STATUS_VOTING_PERIOD',
      title: 'Raise the reviewer reward',
      summary: 'Signal summary',
      proposer: 'mall1proposer',
      metadata: 'meta',
      expedited: true,
      total_deposit: [{ denom: 'stake', amount: '2000' }],
      messages: [
        {
          type_url: '/marketplace.badge.v1.MsgUpdateParams',
          value: Buffer.from('msg-bytes').toString('base64'),
        },
      ],
      final_tally_result: { yes_count: '10', abstain_count: '2', no_count: '1', no_with_veto_count: '0' },
    });
    expect(p.submit_time).toBe(new Date(1765550000 * 1000 + 500).toISOString());
    expect(p.voting_end_time).toBe(new Date(1766154800 * 1000).toISOString());
  });

  test('decodes tally, vote weights and params LegacyDec atomics as decimals', () => {
    expect(custom.decodeTallyResult(tallyBuf)).toEqual({
      yes_count: '11', abstain_count: '3', no_count: '2', no_with_veto_count: '1',
    });

    const vote = custom.decodeVote(voteBuf);
    expect(vote).toEqual({
      proposal_id: '7',
      voter: 'mall1voter',
      options: [
        { option: 'VOTE_OPTION_YES', weight: '0.600000000000000000' },
        { option: 'VOTE_OPTION_NO', weight: '0.400000000000000000' },
      ],
      metadata: 'vote-meta',
    });

    expect(custom.decodeParams(paramsBuf)).toEqual({
      min_deposit: [{ denom: 'stake', amount: '1000' }],
      voting_period: '604800s',
      threshold: '0.500000000000000000',
      veto_threshold: '0.334000000000000000',
      quorum: '0.334000000000000000',
    });
  });

  test('formatLegacyDec leaves decimal strings alone and expands raw atomics', () => {
    expect(custom.formatLegacyDec('0.5')).toBe('0.5');
    expect(custom.formatLegacyDec('1000000000000000000')).toBe('1.000000000000000000');
    expect(custom.formatLegacyDec('334000000000000000')).toBe('0.334000000000000000');
  });

  test('maps status filters to the custom enum', () => {
    expect(custom.statusToEnum(undefined)).toBe(0);
    expect(custom.statusToEnum('active')).toBe(2);
    expect(custom.statusToEnum('PROPOSAL_STATUS_PASSED')).toBe(3);
    expect(custom.statusToEnum('4')).toBe(4);
  });
});

describe('customGovernanceService client', () => {
  test('lists proposals and pagination through injected transport', async () => {
    const transport = jest.fn(async (method) => {
      expect(method).toBe('Proposals');
      return concat(fMsg(1, proposalBuf), fMsg(2, fVarint(2, 1)));
    });
    const client = custom.createCustomGovernanceClient(transport);
    const res = await client.listProposals({ status: 'active' });
    expect(res.proposals).toHaveLength(1);
    expect(res.proposals[0].id).toBe('7');
    expect(res.pagination).toEqual({ total: '1' });
  });

  test('reads proposal, tally, vote and params responses', async () => {
    const transport = jest.fn(async (method) => {
      if (method === 'Proposal') return fMsg(1, proposalBuf);
      if (method === 'TallyResult') return fMsg(1, tallyBuf);
      if (method === 'Vote') return fMsg(1, voteBuf);
      if (method === 'Params') return fMsg(1, paramsBuf);
      throw new Error('unexpected ' + method);
    });
    const client = custom.createCustomGovernanceClient(transport);
    expect((await client.getProposal(7)).title).toBe('Raise the reviewer reward');
    expect((await client.getTally(7)).yes_count).toBe('11');
    expect((await client.getVote(7, 'mall1voter')).options).toHaveLength(2);
    expect((await client.getParams()).quorum).toBe('0.334000000000000000');
  });

  test('maps gRPC NotFound (status 5) to null instead of throwing', async () => {
    const notFound = () => {
      const err = new Error('not found');
      err.grpcStatus = 5;
      return Promise.reject(err);
    };
    const client = custom.createCustomGovernanceClient(notFound);
    expect(await client.getProposal(9999)).toBeNull();
    expect(await client.getTally(9999)).toBeNull();
    expect(await client.getVote(9999, 'mall1voter')).toBeNull();
  });
});
