/**
 * The OAuth redirect_uri must match what the browser will actually reach.
 * The public production endpoint used to send Google back to
 * http://localhost:4000/... because only BACKEND_URL (unset) was consulted.
 */
describe('googleCallbackUrl', () => {
  const ORIGINAL = { ...process.env };
  let googleCallbackUrl;
  let googleStrategyCallbackUrl;

  beforeEach(() => {
    jest.resetModules();
    delete process.env.GOOGLE_CALLBACK_URL;
    delete process.env.BACKEND_PUBLIC_URL;
    delete process.env.BACKEND_URL;
    ({ googleCallbackUrl, googleStrategyCallbackUrl } = require('../utils/googleCallback'));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  const req = (host, protocol = 'http') => ({ protocol, get: (name) => (name === 'host' ? host : undefined) });

  test('a public host uses BACKEND_PUBLIC_URL, not the loopback fallback', () => {
    process.env.BACKEND_PUBLIC_URL = 'https://api.mallchain.network';
    expect(googleCallbackUrl(req('api.mallchain.network'))).toBe(
      'https://api.mallchain.network/api/auth/google/callback',
    );
  });

  test('a loopback host keeps its own origin so the state cookie matches', () => {
    process.env.BACKEND_PUBLIC_URL = 'https://api.mallchain.network';
    expect(googleCallbackUrl(req('localhost:4000'))).toBe('http://localhost:4000/api/auth/google/callback');
    expect(googleCallbackUrl(req('127.0.0.1:4000'))).toBe('http://127.0.0.1:4000/api/auth/google/callback');
  });

  test('an explicit GOOGLE_CALLBACK_URL wins everywhere', () => {
    process.env.GOOGLE_CALLBACK_URL = 'https://api.example.org/auth/google/callback';
    process.env.BACKEND_PUBLIC_URL = 'https://api.mallchain.network';
    expect(googleCallbackUrl(req('api.mallchain.network'))).toBe('https://api.example.org/auth/google/callback');
    expect(googleCallbackUrl(req('localhost:4000'))).toBe('https://api.example.org/auth/google/callback');
  });

  test('trailing slashes in the public base never double up', () => {
    process.env.BACKEND_PUBLIC_URL = 'https://api.mallchain.network/';
    expect(googleCallbackUrl(req('api.mallchain.network'))).toBe(
      'https://api.mallchain.network/api/auth/google/callback',
    );
  });

  test('without configuration the strategy default stays local', () => {
    expect(googleStrategyCallbackUrl()).toBe('http://localhost:4000/api/auth/google/callback');
    process.env.BACKEND_PUBLIC_URL = 'https://api.mallchain.network';
    jest.resetModules();
    ({ googleStrategyCallbackUrl } = require('../utils/googleCallback'));
    expect(googleStrategyCallbackUrl()).toBe('https://api.mallchain.network/api/auth/google/callback');
  });
});
