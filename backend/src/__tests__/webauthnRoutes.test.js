// Passkey (WebAuthn) route coverage.
//
// The security properties these tests pin are the ones the feature exists for:
//   - enrollment stores only verifier data (credential id + public key + a
//     use counter). No biometric template ever reaches the server, so no
//     assertion about "stored templates" should have to exist.
//   - registration and sign-in each consume a one-time challenge before the
//     signature is checked, so a captured response cannot be replayed.
//   - an unknown credential and a bad signature get the same generic answer.
//   - a passkey sign-in issues the exact same session a password sign-in does
//     (shared session issuer), and a banned account is refused.
//   - credentials are scoped to the caller: deleting someone else's id is a
//     404, identical to one that does not exist.
const request = require('supertest');
const express = require('express');

jest.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
  generateAuthenticationOptions: jest.fn(),
  verifyAuthenticationResponse: jest.fn(),
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/WebAuthnCredential', () => ({
  find: jest.fn(),
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndDelete: jest.fn(),
  updateOne: jest.fn(),
}));

// Auth is exercised elsewhere; here it just has to put a user on the request.
jest.mock('../middleware/requireAuth', () => () => (req, _res, next) => {
  req.user = { _id: 'user-1', email: 'person@example.com', username: 'person', name: 'Person', role: 'user', banned: false };
  next();
});
jest.mock('../middleware/deviceIdentity', () => (req, _res, next) => { req.deviceKey = 'device-digest'; next(); });
jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    strict: (_req, _res, next) => next(),
    auth: (_req, _res, next) => next(),
  },
}));

jest.mock('../utils/logger', () => ({ error: jest.fn(), warn: jest.fn() }));

jest.mock('../services/webauthnService', () => ({
  relyingParty: jest.fn(() => ({ rpID: 'localhost', expectedOrigin: 'http://localhost:5173', rpName: 'Mallchain' })),
  storeChallenge: jest.fn().mockResolvedValue(undefined),
  takeChallenge: jest.fn(),
  registerChallengeKey: jest.fn((userId) => `webauthn:register:${userId}`),
  loginChallengeKey: jest.fn((challenge) => `webauthn:login:${challenge}`),
  CHALLENGE_TTL_SECONDS: 300,
}));

jest.mock('../controllers/authController', () => ({
  issuePasswordlessSession: jest.fn(),
  setSessionCookie: jest.fn(),
  toPublicUser: jest.fn((u) => ({ id: String(u._id), email: u.email, role: u.role })),
}));

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const User = require('../models/user');
const WebAuthnCredential = require('../models/WebAuthnCredential');
const {
  relyingParty,
  storeChallenge,
  takeChallenge,
  registerChallengeKey,
  loginChallengeKey,
} = require('../services/webauthnService');
const {
  issuePasswordlessSession,
  setSessionCookie,
  toPublicUser,
} = require('../controllers/authController');

const webauthnRouter = require('../routes/webauthn');

function chain(value) {
  const node = {
    select: jest.fn(() => node),
    sort: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onFulfilled, onRejected) => Promise.resolve(value).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(value).catch(onRejected),
  };
  return node;
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/webauthn', webauthnRouter);
  return app;
}

describe('GET /api/webauthn/credentials', () => {
  const app = buildApp();

  beforeEach(() => jest.clearAllMocks());

  test('returns only the public summary — never the public key or counter', async () => {
    WebAuthnCredential.find.mockReturnValue(chain([
      {
        _id: 'row-1',
        credentialId: 'cred-1',
        publicKey: 'super-secret-public-key-material',
        counter: 7,
        label: 'MacBook',
        deviceType: 'singleDevice',
        backedUp: false,
        createdAt: '2026-11-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ]));

    const res = await request(app).get('/api/webauthn/credentials');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      {
        id: 'cred-1',
        label: 'MacBook',
        deviceType: 'singleDevice',
        backedUp: false,
        createdAt: '2026-11-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ]);
    expect(res.body.data[0]).not.toHaveProperty('publicKey');
    expect(res.body.data[0]).not.toHaveProperty('counter');
  });
});

describe('POST /api/webauthn/register/options', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    relyingParty.mockReturnValue({ rpID: 'localhost', expectedOrigin: 'http://localhost:5173', rpName: 'Mallchain' });
    WebAuthnCredential.find.mockReturnValue(chain([]));
    generateRegistrationOptions.mockResolvedValue({ challenge: 'reg-challenge', rp: { id: 'localhost' } });
  });

  test('refuses when the origin is not configured', async () => {
    relyingParty.mockReturnValueOnce(null);
    const res = await request(app).post('/api/webauthn/register/options').send({});
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('passkey_not_configured');
  });

  test('asks for a discoverable credential and stores the challenge server-side', async () => {
    const res = await request(app).post('/api/webauthn/register/options').send({});

    expect(res.status).toBe(200);
    expect(res.body.data.challenge).toBe('reg-challenge');
    const opts = generateRegistrationOptions.mock.calls[0][0];
    expect(opts.authenticatorSelection).toEqual({ residentKey: 'required', userVerification: 'preferred' });
    expect(storeChallenge).toHaveBeenCalledWith('webauthn:register:user-1', 'reg-challenge');
    expect(registerChallengeKey).toHaveBeenCalledWith('user-1');
  });

  test('excludes passkeys the account already has', async () => {
    WebAuthnCredential.find.mockReturnValue(chain([{ credentialId: 'existing-1', transports: ['internal'] }]));
    await request(app).post('/api/webauthn/register/options').send({});
    const opts = generateRegistrationOptions.mock.calls[0][0];
    expect(opts.excludeCredentials).toEqual([{ id: 'existing-1', transports: ['internal'] }]);
  });
});

describe('POST /api/webauthn/register/verify', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    relyingParty.mockReturnValue({ rpID: 'localhost', expectedOrigin: 'http://localhost:5173', rpName: 'Mallchain' });
  });

  test('requires a registration response', async () => {
    const res = await request(app).post('/api/webauthn/register/verify').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('passkey_response_required');
  });

  test('rejects an expired or already-used challenge', async () => {
    takeChallenge.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/webauthn/register/verify')
      .send({ response: { id: 'cred-1' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('passkey_challenge_expired');
  });

  test('stores only the credential id and public key after verification', async () => {
    takeChallenge.mockResolvedValue('reg-challenge');
    verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred-1',
          publicKey: new Uint8Array([1, 2, 3, 4]),
          counter: 0,
          transports: ['internal', 'hybrid'],
        },
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
      },
    });
    WebAuthnCredential.create.mockImplementation(async (doc) => ({ ...doc, createdAt: '2026-11-30T00:00:00.000Z' }));

    const res = await request(app)
      .post('/api/webauthn/register/verify')
      .send({ response: { id: 'cred-1' }, label: '  Work laptop  ' });

    expect(res.status).toBe(200);
    const saved = WebAuthnCredential.create.mock.calls[0][0];
    expect(saved).toEqual(expect.objectContaining({
      userId: 'user-1',
      credentialId: 'cred-1',
      counter: 0,
      deviceType: 'multiDevice',
      backedUp: true,
      label: 'Work laptop',
    }));
    // The only key material persisted is the public half, base64url-encoded.
    expect(saved.publicKey).toBe(Buffer.from([1, 2, 3, 4]).toString('base64url'));
    // Nothing resembling a biometric template should ever be written.
    const savedKeys = Object.keys(saved);
    expect(savedKeys).not.toEqual(expect.arrayContaining(['biometric', 'template', 'privateKey']));
  });

  test('a verification failure is a 400, not a 500', async () => {
    takeChallenge.mockResolvedValue('reg-challenge');
    verifyRegistrationResponse.mockRejectedValue(new Error('bad attestation'));
    const res = await request(app)
      .post('/api/webauthn/register/verify')
      .send({ response: { id: 'cred-1' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('passkey_verification_failed');
  });

  test('an already-enrolled authenticator answers with the existing row', async () => {
    takeChallenge.mockResolvedValue('reg-challenge');
    verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: 'cred-1', publicKey: new Uint8Array([9]), counter: 0 },
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    const duplicate = new Error('E11000 duplicate key');
    duplicate.code = 11000;
    WebAuthnCredential.create.mockRejectedValue(duplicate);
    WebAuthnCredential.findOne.mockReturnValue(chain({ credentialId: 'cred-1', label: 'old', createdAt: '2026-10-01T00:00:00.000Z' }));

    const res = await request(app)
      .post('/api/webauthn/register/verify')
      .send({ response: { id: 'cred-1' } });

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('cred-1');
  });
});

describe('POST /api/webauthn/login/options', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    relyingParty.mockReturnValue({ rpID: 'localhost', expectedOrigin: 'http://localhost:5173', rpName: 'Mallchain' });
    generateAuthenticationOptions.mockResolvedValue({ challenge: 'login-challenge' });
  });

  test('offers an empty allowCredentials list (no email enumeration) and stores the challenge', async () => {
    const res = await request(app).post('/api/webauthn/login/options').send({});
    expect(res.status).toBe(200);
    expect(generateAuthenticationOptions.mock.calls[0][0]).toEqual(expect.objectContaining({
      rpID: 'localhost',
      allowCredentials: [],
      userVerification: 'preferred',
    }));
    expect(storeChallenge).toHaveBeenCalledWith('webauthn:login:login-challenge', '1');
    expect(loginChallengeKey).toHaveBeenCalledWith('login-challenge');
  });
});

describe('POST /api/webauthn/login/verify', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    relyingParty.mockReturnValue({ rpID: 'localhost', expectedOrigin: 'http://localhost:5173', rpName: 'Mallchain' });
  });

  const body = { response: { id: 'cred-1' }, challenge: 'login-challenge' };

  test('requires both a response and its challenge', async () => {
    const res = await request(app).post('/api/webauthn/login/verify').send({ response: { id: 'cred-1' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('passkey_response_required');
  });

  test('consumes the challenge before verifying, and rejects a replay', async () => {
    takeChallenge.mockResolvedValue(null);
    const res = await request(app).post('/api/webauthn/login/verify').send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('passkey_challenge_expired');
    // Consumed first, so the verifier is never reached on a replay.
    expect(takeChallenge).toHaveBeenCalledWith('webauthn:login:login-challenge');
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled();
  });

  test('an unknown credential and a failed signature give the same shape of refusal', async () => {
    takeChallenge.mockResolvedValue('1');
    WebAuthnCredential.findOne.mockReturnValue(chain(null));
    const unknown = await request(app).post('/api/webauthn/login/verify').send(body);
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe('passkey_not_recognised');

    WebAuthnCredential.findOne.mockReturnValue(chain({
      _id: 'row-1',
      credentialId: 'cred-1',
      publicKey: Buffer.from([1, 2, 3]).toString('base64url'),
      counter: 2,
      userId: 'user-1',
    }));
    verifyAuthenticationResponse.mockRejectedValue(new Error('signature mismatch'));
    const badSig = await request(app).post('/api/webauthn/login/verify').send(body);
    expect(badSig.status).toBe(401);
    expect(badSig.body.error).toBe('That passkey could not be verified.');
  });

  test('issues the shared session and records the new counter on success', async () => {
    takeChallenge.mockResolvedValue('1');
    const credential = {
      _id: 'row-1',
      credentialId: 'cred-1',
      publicKey: Buffer.from([1, 2, 3]).toString('base64url'),
      counter: 2,
      transports: ['internal'],
      userId: 'user-1',
    };
    WebAuthnCredential.findOne.mockReturnValue(chain(credential));
    verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 3 },
    });
    User.findById.mockResolvedValue({ _id: 'user-1', email: 'person@example.com', role: 'user', banned: false });
    issuePasswordlessSession.mockResolvedValue({ token: 'jwt-token', sessionTtlMin: 30, expiresAt: 123 });

    const res = await request(app).post('/api/webauthn/login/verify').send(body);

    expect(res.status).toBe(200);
    expect(WebAuthnCredential.updateOne).toHaveBeenCalledWith(
      { _id: 'row-1' },
      { $set: { counter: 3, lastUsedAt: expect.any(Date) } }
    );
    expect(issuePasswordlessSession).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'user-1' }),
      expect.anything(),
      expect.objectContaining({ loginMethod: 'passkey', recordLogin: true, mfaUsed: true })
    );
    expect(setSessionCookie).toHaveBeenCalledWith(expect.anything(), 'jwt-token', 30);
    expect(toPublicUser).toHaveBeenCalled();
    expect(res.body.data.expiresAt).toBe(123);
  });

  test('a banned account is refused even with a valid passkey', async () => {
    takeChallenge.mockResolvedValue('1');
    WebAuthnCredential.findOne.mockReturnValue(chain({
      _id: 'row-1', credentialId: 'cred-1', publicKey: 'abc', counter: 0, userId: 'user-1',
    }));
    verifyAuthenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 1 } });
    User.findById.mockResolvedValue({ _id: 'user-1', banned: true });

    const res = await request(app).post('/api/webauthn/login/verify').send(body);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('account_banned');
    expect(issuePasswordlessSession).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/webauthn/credentials/:id', () => {
  const app = buildApp();

  beforeEach(() => jest.clearAllMocks());

  test('scopes removal to the caller — another account\'s id is a 404', async () => {
    WebAuthnCredential.findOneAndDelete.mockReturnValue(chain(null));
    const res = await request(app).delete('/api/webauthn/credentials/cred-x');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('passkey_not_found');
    expect(WebAuthnCredential.findOneAndDelete).toHaveBeenCalledWith({
      credentialId: 'cred-x',
      userId: 'user-1',
    });
  });

  test('removes the caller\'s own passkey', async () => {
    WebAuthnCredential.findOneAndDelete.mockReturnValue(chain({ credentialId: 'cred-1' }));
    const res = await request(app).delete('/api/webauthn/credentials/cred-1');
    expect(res.status).toBe(200);
    expect(res.body.data.removed).toBe('cred-1');
  });
});
