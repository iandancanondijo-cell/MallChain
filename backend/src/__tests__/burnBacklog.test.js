/* eslint-env node */
// A cash-out whose MsgBurnMallcoin failed leaves the burn share sitting in the
// treasury wallet with a ledger row saying "do not count it as destroyed".
// Without a replay path that gap is permanent, so this suite pins the four
// properties that make the replay safe to expose to an operator:
//   - dry-run unless apply:true is asked for explicitly;
//   - a sale that already has a burn tx hash can never be burned again;
//   - the sale flips to 'executed' only after the chain confirms the burn;
//   - one rejected broadcast stops the run instead of signing 50 doomed txs.
jest.mock('../models/MallcoinSale', () => ({
  aggregate: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/TreasuryLedger', () => ({ create: jest.fn(async (doc) => doc) }));
jest.mock('../services/burnTxBuilder', () => ({ burnCoinsOnChain: jest.fn() }));
jest.mock('../utils/signingKeys', () => ({ resolveSigningMnemonic: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const MallcoinSale = require('../models/MallcoinSale');
const TreasuryLedger = require('../models/TreasuryLedger');
const { burnCoinsOnChain } = require('../services/burnTxBuilder');
const { resolveSigningMnemonic } = require('../utils/signingKeys');
const { getBurnBacklog, replayBurnBacklog, _resetBurnReplayGuard } = require('../services/burnBacklogService');

function backlogRow({ saleId = 'SALE-1', burnOwed = 300, error = 'unknown message type' } = {}) {
  return {
    _id: saleId,
    sellerAddress: 'mall1seller',
    txHash: `SELL_${saleId}`,
    amount: 1000,
    burnAmount: burnOwed,
    burnPercentage: 30,
    burnStatus: 'failed',
    burnError: error,
    createdAt: new Date('2026-11-09T00:00:00Z'),
    save: jest.fn(async function save() {}),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  _resetBurnReplayGuard();
  TreasuryLedger.create.mockImplementation(async (doc) => doc);
  MallcoinSale.aggregate.mockResolvedValue([
    { sales: 1, mlcnsOwed: 300, oldest: new Date('2026-11-09T00:00:00Z'), newest: new Date('2026-11-09T00:00:00Z') },
  ]);
  mockFindList([backlogRow()]);
  MallcoinSale.countDocuments.mockResolvedValue(0);
  resolveSigningMnemonic.mockResolvedValue({ mnemonic: 'operator phrase', source: 'vault' });
});

function mockFindList(rows) {
  MallcoinSale.find.mockReturnValue({
    sort: () => ({
      limit: () => ({
        select: () => ({ lean: async () => rows }),
      }),
    }),
  });
}

const ledgerDocs = () => TreasuryLedger.create.mock.calls.map((c) => c[0]);

test('the backlog is counted and listed without touching anything', async () => {
  const backlog = await getBurnBacklog({ limit: 20 });

  expect(backlog.sales).toBe(1);
  expect(backlog.mlcnsOwed).toBe(300);
  expect(backlog.items[0]).toMatchObject({ saleId: 'SALE-1', burnOwedMlcns: 300, lastError: 'unknown message type' });
  expect(burnCoinsOnChain).not.toHaveBeenCalled();
});

test('candidates exclude any sale that already has a burn tx hash', async () => {
  await getBurnBacklog({});

  const filter = MallcoinSale.aggregate.mock.calls[0][0][0].$match;
  expect(filter.burnStatus).toBe('failed');
  expect(filter.burnAmount).toEqual({ $gt: 0 });
  expect(JSON.stringify(filter.$or)).toContain('burnTxHash');
});

test('with no explicit apply, a replay is a plan: nothing is signed or saved', async () => {
  const outcome = await replayBurnBacklog({ actor: 'admin@example.com' });

  expect(outcome).toMatchObject({ dryRun: true, wouldReplay: 1, mlcnsOwed: 300 });
  expect(burnCoinsOnChain).not.toHaveBeenCalled();
  expect(resolveSigningMnemonic).not.toHaveBeenCalled();
  expect(TreasuryLedger.create).not.toHaveBeenCalled();
});

test('apply:true burns oldest-first, marks the sale executed and writes both ledger rows', async () => {
  const sale = backlogRow();
  mockFindList([sale]);
  MallcoinSale.findOne.mockResolvedValue(sale);
  burnCoinsOnChain.mockResolvedValue({ txHash: 'BURNHASH', burnedTotal: 12345 });

  const outcome = await replayBurnBacklog({ apply: true, actor: 'admin@example.com' });

  expect(outcome).toMatchObject({ dryRun: false, attempted: 1, burned: 1, mlcnsBurned: 300, remaining: 0, signingKeySource: 'vault' });
  expect(burnCoinsOnChain).toHaveBeenCalledWith(expect.objectContaining({ burnAmountMlcns: 300, memo: expect.stringContaining('SALE-1') }));
  expect(sale.burnStatus).toBe('executed');
  expect(sale.burnTxHash).toBe('BURNHASH');
  expect(sale.burnedTotalAfter).toBe(12345);
  expect(sale.save).toHaveBeenCalled();

  const burnRow = ledgerDocs().find((d) => d.activity === 'burn');
  expect(burnRow).toMatchObject({ txHash: 'BURNHASH', amount: 300, direction: 'burn', relatedSaleId: 'SALE-1' });
  // The earlier "BURN DID NOT EXECUTE" inflow row stays; an equal and opposite
  // reconciliation row nets it out so totals are right without rewriting history.
  const closingRow = ledgerDocs().find((d) => d.activity === 'reconciliation');
  expect(closingRow).toMatchObject({ amount: 300, direction: 'outflow' });
  expect(closingRow.description).toMatch(/closed/i);
});

test('a sale that stopped being a backlog item mid-run is skipped, not burned', async () => {
  mockFindList([backlogRow()]);
  MallcoinSale.findOne.mockResolvedValue(null);

  const outcome = await replayBurnBacklog({ apply: true });

  expect(outcome.results[0].status).toBe('skipped');
  expect(burnCoinsOnChain).not.toHaveBeenCalled();
});

test('when the chain rejects the burn again, the sale stays failed and the run stops', async () => {
  const first = backlogRow({ saleId: 'SALE-1' });
  const second = backlogRow({ saleId: 'SALE-2' });
  mockFindList([first, second]);
  MallcoinSale.findOne.mockResolvedValue(first);
  burnCoinsOnChain.mockRejectedValue(new Error('unknown message type /marketplace.mlcoin.v1.MsgBurnMallcoin'));
  MallcoinSale.countDocuments.mockResolvedValue(2);

  const outcome = await replayBurnBacklog({ apply: true });

  expect(outcome.burned).toBe(0);
  expect(outcome.remaining).toBe(2);
  expect(outcome.results).toHaveLength(1);
  expect(outcome.results[0]).toMatchObject({ status: 'failed', saleId: 'SALE-1' });
  expect(first.burnStatus).toBe('failed');
  expect(first.burnError).toMatch(/replay failed/);
  expect(burnCoinsOnChain).toHaveBeenCalledTimes(1);
  expect(ledgerDocs()).toEqual([]);
});

test('without an operator key the replay refuses instead of half-running', async () => {
  resolveSigningMnemonic.mockResolvedValue({ mnemonic: null, source: 'none', reason: 'Vault failed and OPERATOR_MNEMONIC is not set' });

  await expect(replayBurnBacklog({ apply: true })).rejects.toMatchObject({ code: 'operator_key_unavailable' });
  expect(burnCoinsOnChain).not.toHaveBeenCalled();
});

test('two concurrent replays cannot both sign the backlog', async () => {
  const sale = backlogRow();
  mockFindList([sale]);
  MallcoinSale.findOne.mockResolvedValue(sale);
  let release;
  burnCoinsOnChain.mockImplementation(() => new Promise((r) => { release = () => r({ txHash: 'BURNHASH', burnedTotal: 1 }); }));

  const running = replayBurnBacklog({ apply: true });
  await new Promise((r) => setImmediate(r));
  const blocked = replayBurnBacklog({ apply: true });

  await expect(blocked).rejects.toMatchObject({ code: 'burn_replay_in_progress' });
  release();
  await running;
  expect(burnCoinsOnChain).toHaveBeenCalledTimes(1);
});
