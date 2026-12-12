/**
 * The device cookie is what makes "one row per device" possible: the JWT is
 * rotated on refresh, but the cookie is not, so successive sessions carry the
 * same digest. These tests pin that it is high-entropy, re-used when present,
 * rejected when malformed, and never reflected back in a response body.
 */
const crypto = require('crypto');
const {
  DEVICE_COOKIE_NAME,
  hashDeviceId,
  readDeviceId,
  ensureDeviceCookie,
} = require('../utils/deviceCookie');

function makeReq(cookieValue) {
  return { cookies: cookieValue === undefined ? {} : { [DEVICE_COOKIE_NAME]: cookieValue } };
}

function makeRes() {
  const res = { cookie: jest.fn() };
  return res;
}

describe('device cookie', () => {
  it('mints a 256-bit value when the request has none, and sets it httpOnly', () => {
    const req = makeReq();
    const res = makeRes();

    const { deviceKey, isNew } = ensureDeviceCookie(req, res);

    expect(isNew).toBe(true);
    expect(deviceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(res.cookie).toHaveBeenCalledTimes(1);

    const [name, value, options] = res.cookie.mock.calls[0];
    expect(name).toBe(DEVICE_COOKIE_NAME);
    // 32 random bytes base64url-encoded.
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(options.httpOnly).toBe(true);
    expect(options.path).toBe('/');
    // The digest is of this exact value.
    expect(deviceKey).toBe(hashDeviceId(value));
  });

  it('reuses an existing valid cookie without issuing a new one', () => {
    const value = crypto.randomBytes(32).toString('base64url');
    const req = makeReq(value);
    const res = makeRes();

    const { deviceKey, isNew } = ensureDeviceCookie(req, res);

    expect(isNew).toBe(false);
    expect(deviceKey).toBe(hashDeviceId(value));
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('replaces a malformed cookie instead of hashing attacker-chosen input', () => {
    const req = makeReq('not-a-device-id');
    const res = makeRes();

    expect(readDeviceId(req)).toBeNull();

    const { deviceKey, isNew } = ensureDeviceCookie(req, res);

    expect(isNew).toBe(true);
    expect(res.cookie).toHaveBeenCalledTimes(1);
    expect(deviceKey).not.toBe(hashDeviceId('not-a-device-id'));
  });

  it('never exposes the raw cookie value as the key', () => {
    const value = crypto.randomBytes(32).toString('base64url');
    const { deviceKey } = ensureDeviceCookie(makeReq(value), makeRes());

    expect(deviceKey).not.toBe(value);
    expect(deviceKey).toHaveLength(64);
  });
});
