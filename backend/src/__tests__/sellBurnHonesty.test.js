/* eslint-env node */
// The cash-out burn step used to be unable to fail loudly: it signed a message
// the chain does not define, logged the rejection, and then wrote treasury
// ledger rows describing the coins as burned anyway. Since the treasury
// ledger is what reconciliation reads, that made an un-executed burn look
// like settled backing. These tests pin the honesty property, which must keep
// holding whether the burn lands (now that MsgBurnMallcoin exists) or not.
jest.mock('../services/burnTxBuilder', () => ({ burnCoinsOnChain: jest.fn() }));
// The settlement no longer reads process.env.OPERATOR_MNEMONIC inline; with no
// key passed in it resolves one through signingKeys (Vault first). Mocked here
// so these honesty tests never touch a real Vault or the process environment.
jest.mock('../utils/signingKeys', () => ({ resolveSigningMnemonic: jest.fn() }));
jest.mock('../services/supplyService', () => ({ getCirculatingSupply: jest.fn() }));
jest.mock('../models/TreasuryLedger', () => ({ create: jest.fn(async (doc) => doc) }));
jest.mock('../services/burnCalculator', () => ({
  // Static policy in this suite: 30% of whatever is sold, so the split maths
  // stays visible without a Mongo-backed policy row.
  calculateBurnSplit: (amount, percentage) => ({
    burnAmount: Math.floor((amount * percentage) / 100),
    treasuryAmount: amount - Math.floor((amount * percentage) / 100),
    burnPercentage: percentage,
  }),
  getEffectiveBurnRate: jest.fn(async () => 30),
  getStaticBurnRate: jest.fn(async () => 30),
}));

const { executeSellBurnWorkflow } = require('../services/sellBurnService');
const { burnCoinsOnChain } = require('../services/burnTxBuilder');
const { getCirculatingSupply } = require('../services/supplyService');
const TreasuryLedger = require('../models/TreasuryLedger');
const { getEffectiveBurnRate, getStaticBurnRate } = require('../services/burnCalculator');
const { resolveSigningMnemonic } = require('../utils/signingKeys');

function fakeSale() {
  return { txHash: 'SALETX', burnStatus: 'pending', save: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
  TreasuryLedger.create.mockImplementation(async (doc) => doc);
  getCirculatingSupply.mockResolvedValue(4_500_000);
  // Default: no key available. Tests that need one set it explicitly.
  resolveSigningMnemonic.mockResolvedValue({ mnemonic: null, source: 'none', reason: 'no key configured' });
});

const ledgerDocs = () => TreasuryLedger.create.mock.calls.map((c) => c[0]);
const burnRows = () => ledgerDocs().filter((d) => d.activity === 'burn');
const inflowRows = () => ledgerDocs().filter((d) => d.activity === 'inflow_cash_out');

test('a burn that lands on-chain is recorded as burned, with its tx hash', async () => {
  burnCoinsOnChain.mockResolvedValue({
    txHash: 'BURNHASH',
    height: 12,
    burnedTotal: 901_000_000,
    amountMlcns: 300,
    amountBaseUnits: 300_000_000,
  });
  const sale = fakeSale();

  const result = await executeSellBurnWorkflow({
    saleId: 'SALE-1',
    amount: 1000,
    txHash: 'SALETX',
    operatorMnemonic: 'twelve words here',
    sale,
  });

  expect(result).toMatchObject({
    burnAmount: 300,
    treasuryAmount: 700,
    burnTxHash: 'BURNHASH',
    burnExecuted: true,
    burnError: null,
  });
  // Display MLCNS in, chain base units out — the conversion is the caller's
  // job to leave to burnTxBuilder, not to pre-multiply here.
  expect(burnCoinsOnChain).toHaveBeenCalledWith(
    expect.objectContaining({ burnAmountMlcns: 300, memo: 'Mallcoin sale burn SALE-1' })
  );

  expect(burnRows()).toHaveLength(1);
  expect(burnRows()[0]).toMatchObject({ txHash: 'BURNHASH', amount: 300, direction: 'burn' });
  expect(burnRows()[0].description).toContain('module burned_total now 901000000');
  expect(inflowRows()[0].description).toContain('30% burned on-chain');
  expect(inflowRows()[0].description).toContain('tx BURNHASH');

  expect(sale.burnStatus).toBe('executed');
  expect(sale.burnTxHash).toBe('BURNHASH');
  expect(sale.burnedTotalAfter).toBe(901_000_000);
});

test('a rejected burn is never described as burned, and the gap is recorded', async () => {
  burnCoinsOnChain.mockRejectedValue(new Error('Burn failed: code 5 - insufficient fee'));
  const sale = fakeSale();

  const result = await executeSellBurnWorkflow({
    saleId: 'SALE-2',
    amount: 1000,
    txHash: 'SALETX',
    operatorMnemonic: 'twelve words here',
    sale,
  });

  expect(result.burnExecuted).toBe(false);
  expect(result.burnTxHash).toBeNull();
  expect(result.burnError).toContain('insufficient fee');

  // No 'burn' ledger row without a tx that burned something.
  expect(burnRows()).toHaveLength(0);
  const reconciliation = ledgerDocs().filter((d) => d.activity === 'reconciliation');
  expect(reconciliation).toHaveLength(1);
  expect(reconciliation[0].description).toContain('BURN DID NOT EXECUTE');
  expect(reconciliation[0].description).toContain('insufficient fee');

  expect(inflowRows()[0].description).toContain('burn share NOT executed');
  expect(inflowRows()[0].description).not.toContain('burned on-chain');

  expect(sale.burnStatus).toBe('failed');
  expect(sale.burnError).toContain('insufficient fee');
});

test('a missing operator key fails the burn loudly instead of quietly', async () => {
  const sale = fakeSale();
  resolveSigningMnemonic.mockResolvedValue({ mnemonic: null, source: 'none', reason: 'Vault failed and OPERATOR_MNEMONIC is not set' });

  const result = await executeSellBurnWorkflow({
    saleId: 'SALE-3',
    amount: 1000,
    txHash: 'SALETX',
    operatorMnemonic: undefined,
    sale,
  });

  expect(burnCoinsOnChain).not.toHaveBeenCalled();
  expect(result.burnError).toContain('no operator key could be resolved');
  expect(result.burnError).toContain('Vault failed and OPERATOR_MNEMONIC is not set');
  expect(sale.burnStatus).toBe('failed');
  expect(burnRows()).toHaveLength(0);
});

test('a caller that passes no key still burns when the key resolves from Vault', async () => {
  // Reading `process.env.OPERATOR_MNEMONIC` inline is what made a
  // Vault-backed deployment unable to burn at all: the key existed, just not
  // in the one place the settlement looked.
  burnCoinsOnChain.mockResolvedValue({ txHash: 'VAULTBURN', burnedTotal: 5000 });
  resolveSigningMnemonic.mockResolvedValue({ mnemonic: 'vault operator phrase', source: 'vault' });
  const sale = fakeSale();

  const result = await executeSellBurnWorkflow({
    saleId: 'SALE-3B',
    amount: 1000,
    txHash: 'SALETX',
    sale,
  });

  expect(resolveSigningMnemonic).toHaveBeenCalledWith('operator');
  expect(burnCoinsOnChain).toHaveBeenCalledWith(expect.objectContaining({ mnemonic: 'vault operator phrase' }));
  expect(result).toMatchObject({ burnExecuted: true, burnTxHash: 'VAULTBURN', signingKeySource: 'vault' });
  expect(sale.burnStatus).toBe('executed');
});

// supplyService used to return a fabricated 1,000,000,000 whenever the (dead)
// bank supply route failed, and the dynamic burn thresholds were then compared
// against that. Now a null supply means "ask the static policy", never "guess
// a supply and pick a threshold".
test('unavailable supply falls back to the static policy, not a guessed supply', async () => {
  getCirculatingSupply.mockResolvedValue(null);
  burnCoinsOnChain.mockResolvedValue({ txHash: 'BH', burnedTotal: null });

  await executeSellBurnWorkflow({
    saleId: 'SALE-4',
    amount: 1000,
    txHash: 'SALETX',
    operatorMnemonic: 'twelve words here',
    sale: fakeSale(),
  });

  expect(getStaticBurnRate).toHaveBeenCalledWith('cash_out');
  expect(getEffectiveBurnRate).not.toHaveBeenCalled();
});

test('available supply still uses the supply-aware rate', async () => {
  getCirculatingSupply.mockResolvedValue(520_000_000);
  burnCoinsOnChain.mockResolvedValue({ txHash: 'BH', burnedTotal: null });

  await executeSellBurnWorkflow({
    saleId: 'SALE-5',
    amount: 1000,
    txHash: 'SALETX',
    operatorMnemonic: 'twelve words here',
    sale: fakeSale(),
  });

  expect(getEffectiveBurnRate).toHaveBeenCalledWith('cash_out', 520_000_000);
  expect(getStaticBurnRate).not.toHaveBeenCalled();
});

test('a zero burn needs no chain step and claims nothing', async () => {
  getEffectiveBurnRate.mockResolvedValueOnce(0);
  const sale = fakeSale();

  const result = await executeSellBurnWorkflow({
    saleId: 'SALE-6',
    amount: 100,
    txHash: 'SALETX',
    operatorMnemonic: 'twelve words here',
    sale,
  });

  expect(burnCoinsOnChain).not.toHaveBeenCalled();
  expect(result.burnAmount).toBe(0);
  expect(result.treasuryAmount).toBe(100);
  expect(burnRows()).toHaveLength(0);
  expect(sale.burnStatus).toBe('not_required');
  expect(inflowRows()[0].description).toContain('burn share NOT executed');
});
