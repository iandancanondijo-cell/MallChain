/* eslint-env node */
// utils/signingKeys is the single front door for the three platform signing
// keys. Two properties matter and both are easy to break by "simplifying":
//   1. it never throws — a settlement must be able to record WHY a signature
//      was impossible instead of turning into a 500; and
//   2. it must not weaken keyManager's fail-closed rule in production: a
//      configured-but-broken Vault may never be papered over with a plaintext
//      environment variable, even when one happens to be present.
jest.mock('../utils/keyManager', () => ({
  getOperatorMnemonic: jest.fn(),
  getTreasuryMnemonic: jest.fn(),
  getFaucetMnemonic: jest.fn(),
}));

const keyManager = require('../utils/keyManager');
const { resolveSigningMnemonic, _resetSigningKeyCache } = require('../utils/signingKeys');

const ENV_KEYS = ['OPERATOR_MNEMONIC', 'TREASURY_MNEMONIC', 'FAUCET_MNEMONIC', 'VAULT_ADDR', 'NODE_ENV', 'TEST_MODE', 'ALLOW_OPERATOR_MNEMONIC'];
const saved = {};

beforeEach(() => {
  jest.clearAllMocks();
  _resetSigningKeyCache();
  for (const k of ENV_KEYS) {
    if (!(k in saved)) saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('a key served by Vault is reported as coming from Vault', async () => {
  process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
  keyManager.getOperatorMnemonic.mockResolvedValue('vault operator phrase');

  const res = await resolveSigningMnemonic('operator');

  expect(res).toEqual({ mnemonic: 'vault operator phrase', source: 'vault' });
});

test('with no Vault configured, the environment value is used and labelled honestly', async () => {
  process.env.OPERATOR_MNEMONIC = 'env operator phrase';
  keyManager.getOperatorMnemonic.mockResolvedValue('env operator phrase');

  const res = await resolveSigningMnemonic('operator');

  expect(res.source).toBe('env');
});

test('a broken Vault does not stop a dev process that has the env key', async () => {
  process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
  process.env.OPERATOR_MNEMONIC = 'env operator phrase';
  keyManager.getOperatorMnemonic.mockRejectedValue(new Error('Failed to authenticate to Vault'));

  const res = await resolveSigningMnemonic('operator');

  expect(res).toEqual({ mnemonic: 'env operator phrase', source: 'env' });
});

test('in production the same broken Vault returns no key at all', async () => {
  // This is the whole point: keyManager deliberately fails closed under
  // NODE_ENV=production, and a tolerant wrapper must not undo that.
  process.env.NODE_ENV = 'production';
  process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
  process.env.OPERATOR_MNEMONIC = 'env operator phrase';
  keyManager.getOperatorMnemonic.mockRejectedValue(new Error('Failed to authenticate to Vault'));

  const res = await resolveSigningMnemonic('operator');

  expect(res.mnemonic).toBeNull();
  expect(res.source).toBe('none');
  expect(res.reason).toMatch(/Vault/i);
});

test('nothing configured is a returned reason, not a thrown error', async () => {
  keyManager.getTreasuryMnemonic.mockRejectedValue(new Error('Treasury mnemonic not configured'));

  await expect(resolveSigningMnemonic('treasury')).resolves.toMatchObject({
    mnemonic: null,
    source: 'none',
  });
});

test('an unknown kind is refused instead of silently reading the wrong variable', async () => {
  const res = await resolveSigningMnemonic('treasury_backup');

  expect(res.mnemonic).toBeNull();
  expect(res.reason).toMatch(/unknown signing key kind/);
});

test('results are cached per process and forceFresh bypasses the cache', async () => {
  process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
  keyManager.getFaucetMnemonic.mockResolvedValue('faucet phrase');

  await resolveSigningMnemonic('faucet');
  await resolveSigningMnemonic('faucet');
  expect(keyManager.getFaucetMnemonic).toHaveBeenCalledTimes(1);

  await resolveSigningMnemonic('faucet', { forceFresh: true });
  expect(keyManager.getFaucetMnemonic).toHaveBeenCalledTimes(2);
});

test('a failed lookup is not cached, so the next settlement retries the Vault', async () => {
  process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
  keyManager.getOperatorMnemonic
    .mockRejectedValueOnce(new Error('connection refused'))
    .mockResolvedValueOnce('vault operator phrase');

  const first = await resolveSigningMnemonic('operator');
  const second = await resolveSigningMnemonic('operator');

  expect(first.mnemonic).toBeNull();
  expect(second.mnemonic).toBe('vault operator phrase');
});
