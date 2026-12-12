// Single-use backup codes.
//
// The contract: an account with 2FA enabled can present a 12-code document
// generated at enrollment. Each code works exactly once — the hash is pulled
// out of the stored list on first successful use, and a second attempt with
// the same code is refused. The pull is filtered on the stored hash itself so
// two sign-ins racing the same code cannot both succeed.
const totpModule = require('../utils/totp');

jest.mock('../mallwallet/queue/redis', () => () => ({
  get: jest.fn().mockResolvedValue(null),
  ttl: jest.fn().mockResolvedValue(-2),
  incr: jest.fn().mockResolvedValue(1),
  expire: jest.fn().mockResolvedValue(1),
  del: jest.fn().mockResolvedValue(1),
  set: jest.fn().mockResolvedValue('OK'),
  quit: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../models/user', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
  decryptUserPii: jest.fn((u) => u ?? {}),
}));
jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('bcryptjs', () => ({ compare: jest.fn(), hash: jest.fn() }));
jest.mock('../utils/totp', () => {
  const actual = jest.requireActual('../utils/totp');
  return { ...actual, verifyToken: jest.fn() };
});
jest.mock('../services/sessionRegistry', () => ({
  recordIssuedSession: jest.fn(),
  recordFailedLoginAttempt: jest.fn(),
  endSessionByJti: jest.fn(),
  endAllSessions: jest.fn(),
  touch: jest.fn(),
}));
jest.mock('../middleware/tokenDenylist', () => ({
  revokeToken: jest.fn(),
  revokeAllUserTokens: jest.fn(),
  isRevoked: jest.fn(),
}));
jest.mock('../middleware/sessionCooldown', () => ({
  stampCurrentSession: jest.fn().mockResolvedValue(undefined),
  checkLoginCooldown: jest.fn(),
  handleExpiredToken: jest.fn(),
  cooldownMinutes: jest.fn(),
}));
jest.mock('../services/activityEvents', () => ({
  emitNewLogin: jest.fn(),
  emitAccountCreated: jest.fn(),
}));

const bcrypt = require('bcryptjs');
const UserSettings = require('../models/UserSettings');
const totp = require('../utils/totp');
const { checkTwoFactor } = require('../controllers/authController');
const { generateBackupCodes } = totpModule;

function settingsChain(settings) {
  return { select: jest.fn().mockResolvedValue(settings) };
}

const HASH_A = 'hash:abcd1234';
const HASH_B = 'hash:efgh5678';
const HASH_C = 'hash:ijkl9012';
// A code issued before the lower-case switch: hashed in upper-case hex.
const LEGACY_HASH = 'hash:ABCD1111';

// Mirrors the controller: input is trimmed, lower-cased and stripped of
// spaces/dashes before compare, and a hash encodes its matching canonical
// code as `hash:<CODE>`.
function wireCompare() {
  bcrypt.compare.mockImplementation((input, hash) => Promise.resolve(hash === `hash:${input}`));
}

describe('generateBackupCodes', () => {
  test('produces twelve distinct codes of only lower-case letters and digits', () => {
    const codes = generateBackupCodes();
    expect(codes).toHaveLength(12);
    expect(new Set(codes).size).toBe(12);
    for (const code of codes) expect(code).toMatch(/^[a-z0-9]{10}$/);
  });

  test('generated codes compare through their canonical form untouched', () => {
    const [code] = generateBackupCodes(1);
    expect(totpModule.normalizeBackupCode(code)).toBe(code);
  });
});

describe('checkTwoFactor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireCompare();
    totp.verifyToken.mockReturnValue(false);
    UserSettings.updateOne.mockResolvedValue({ modifiedCount: 1 });
  });

  test('an account without 2FA proceeds without a second factor', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({ _id: 's1', security: { twoFactorEnabled: false } }));
    await expect(checkTwoFactor('user-1', undefined)).resolves.toEqual({ mfaUsed: false });
    expect(UserSettings.updateOne).not.toHaveBeenCalled();
  });

  test('an enabled account with no code is asked for one', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [HASH_A] },
    }));
    await expect(checkTwoFactor('user-1', '')).resolves.toEqual({ requires2fa: true });
  });

  test('a valid TOTP code is accepted without touching backup codes', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [HASH_A] },
    }));
    totp.verifyToken.mockReturnValue(true);
    await expect(checkTwoFactor('user-1', '123456')).resolves.toEqual({ mfaUsed: true });
    expect(UserSettings.updateOne).not.toHaveBeenCalled();
  });

  test('a backup code is consumed with a filtered atomic $pull', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: {
        twoFactorEnabled: true,
        twoFactorSecret: 'SECRET',
        twoFactorBackupCodeHashes: [HASH_A, HASH_B, HASH_C],
      },
    }));

    // Upper-case input with a stray dash still matches: the controller
    // normalises it to the canonical lower-case form.
    await expect(checkTwoFactor('user-1', '  EFGH-5678 ')).resolves.toEqual({ mfaUsed: true });

    expect(UserSettings.updateOne).toHaveBeenCalledTimes(1);
    expect(UserSettings.updateOne).toHaveBeenCalledWith(
      { _id: 's1', 'security.twoFactorBackupCodeHashes': HASH_B },
      { $pull: { 'security.twoFactorBackupCodeHashes': HASH_B } }
    );
  });

  test('a second use of the same code is refused once it has been consumed', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [HASH_A] },
    }));

    // First use: the stored hash is pulled out.
    await expect(checkTwoFactor('user-1', 'ABCD-1234')).resolves.toEqual({ mfaUsed: true });

    // Second use (after the pull): the array no longer holds it, so the
    // compare loop matches nothing.
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [] },
    }));
    await expect(checkTwoFactor('user-1', 'ABCD-1234')).resolves.toEqual({ error: 'invalid 2FA code', status: 400 });
  });

  test('a code hashed before the lower-case switch still verifies', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [LEGACY_HASH] },
    }));
    await expect(checkTwoFactor('user-1', 'ABCD 1111')).resolves.toEqual({ mfaUsed: true });
    expect(UserSettings.updateOne).toHaveBeenCalledWith(
      { _id: 's1', 'security.twoFactorBackupCodeHashes': LEGACY_HASH },
      { $pull: { 'security.twoFactorBackupCodeHashes': LEGACY_HASH } }
    );
  });

  test('losing the atomic race (another sign-in pulled it first) rejects the code', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [HASH_A] },
    }));
    // Both requests read the list, but the filtered update finds no document
    // because the other request already removed that hash.
    UserSettings.updateOne.mockResolvedValue({ modifiedCount: 0 });

    await expect(checkTwoFactor('user-1', 'ABCD-1234')).resolves.toEqual({ error: 'invalid 2FA code', status: 400 });
  });

  test('a code that matches nothing is invalid', async () => {
    UserSettings.findOne.mockReturnValue(settingsChain({
      _id: 's1',
      security: { twoFactorEnabled: true, twoFactorSecret: 'SECRET', twoFactorBackupCodeHashes: [HASH_A] },
    }));
    await expect(checkTwoFactor('user-1', 'zzzz9999')).resolves.toEqual({ error: 'invalid 2FA code', status: 400 });
    expect(UserSettings.updateOne).not.toHaveBeenCalled();
  });
});
