// ReceiveIntent anti-cheat middleware — the rule that a receiver's stated
// amount must be honored exactly, or the transfer is refused for BOTH sides.
//
// These tests exercise the middleware itself. The send routes mount it before
// the controller (see routes/send.js), so the money-moving code path is never
// reached until the intent check has decided; that ordering is what these
// assertions pin down: next() vs a 409 response, and settle() only on 2xx.
const { EventEmitter } = require('events');

jest.mock('../models/receiveIntent', () => ({
  findActive: jest.fn(),
  // Same formula the model's static uses (integer micro-MLCNS), restated here
  // so a change to the real one is caught by the micro-math test below.
  toMicro: (mlcns) => Math.round(Number(mlcns) * 1e6),
  updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
}));
jest.mock('../utils/logger', () => ({
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
}));

const ReceiveIntent = require('../models/receiveIntent');
const logger = require('../utils/logger');
const { enforceReceiveIntent, settleReceiveIntent } = require('../middleware/receiveIntent');

// Real 43-char bech32 addresses (mall1 + 38 data chars) — the middleware's
// ADDRESS_RE is length-strict, so a hand-shortened fixture silently takes the
// "nothing to judge" branch instead of the one under test. These are the live
// FOUNDER and TEAM wallets from routes/economy.js; nothing is sent anywhere.
const TO = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const TO2 = 'mall1gmts5lttc7573sd0s3jzkgvrsyvqllrjd36h8n';
const FROM = 'mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5';

function reqFor(body) {
  return { body, validatedBody: undefined, receiveIntent: undefined };
}

function resSpy() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.jsonBody = undefined;
  res.status = jest.fn((code) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body) => {
    res.jsonBody = body;
    return res;
  });
  return res;
}

/** Run the middleware and report how it resolved. */
async function enforce(req) {
  const res = resSpy();
  const next = jest.fn();
  await enforceReceiveIntent(req, res, next);
  // the middleware runs its work inside an async IIFE it does not return, so
  // let the microtask queue drain before judging
  await new Promise((settleMicrotasks) => setImmediate(settleMicrotasks));
  return { req, res, next };
}

beforeEach(() => {
  jest.clearAllMocks();
  ReceiveIntent.findActive.mockResolvedValue(null);
  ReceiveIntent.updateOne.mockResolvedValue({ acknowledged: true });
});

describe('enforceReceiveIntent', () => {
  test('lets an ordinary transfer through when the address has no live intent', async () => {
    const { res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 12 }));

    expect(ReceiveIntent.findActive).toHaveBeenCalledWith(TO);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('uses the validated body when the schema layer produced one', async () => {
    const req = reqFor({ from: FROM, to: TO, amount: 1 });
    req.validatedBody = { from: FROM, to: TO, amount: 77 };

    await enforce(req);

    expect(ReceiveIntent.findActive).toHaveBeenCalledWith(TO);
  });

  test('skips the lookup entirely for a body it cannot judge', async () => {
    // not a mall1 address, no amount, or a non-positive amount: nothing to
    // enforce, and the send route's own validation gets to decide.
    for (const body of [
      { from: FROM, to: '0x1234', amount: 5 },
      { from: FROM, amount: 5 },
      { from: FROM, to: TO, amount: 0 },
      { from: FROM, to: TO, amount: 'abc' },
    ]) {
      ReceiveIntent.findActive.mockClear();
      const { next } = await enforce(reqFor(body));
      expect(ReceiveIntent.findActive).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  test('passes an exact match through and attaches the intent for the settle hook', async () => {
    const intent = { _id: 'intent-1', amountMlcns: 25, microAmount: 25_000_000, note: 'invoice 9' };
    ReceiveIntent.findActive.mockResolvedValue(intent);

    const { req, res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 25 }));

    expect(req.receiveIntent).toBe(intent);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(ReceiveIntent.updateOne).not.toHaveBeenCalled();
  });

  test('accepts /mlcns/transfer amountMlcns as well as /mallcoins amount', async () => {
    ReceiveIntent.findActive.mockResolvedValue({ _id: 'i', amountMlcns: 3.5, microAmount: 3_500_000 });

    const { req, next } = await enforce(reqFor({ from: FROM, to: TO, amountMlcns: 3.5 }));

    expect(req.receiveIntent).toBeTruthy();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('compares in integer micro-MLCNS so float noise cannot create a false mismatch', async () => {
    ReceiveIntent.findActive.mockResolvedValue({ _id: 'i', amountMlcns: 0.3, microAmount: 300_000 });

    // 0.1 + 0.2 === 0.30000000000000004 in IEEE-754 — the UI can hand this over
    // as the stated amount; it must still count as 300000 micro.
    const { req, res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 0.1 + 0.2 }));

    expect(req.receiveIntent).toBeTruthy();
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('refuses a different amount with 409 and fails the intent for both parties', async () => {
    const intent = { _id: 'intent-2', amountMlcns: 100, microAmount: 100_000_000, note: 'rent' };
    ReceiveIntent.findActive.mockResolvedValue(intent);

    const { res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 99 }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.jsonBody).toMatchObject({
      success: false,
      error: 'receive_amount_mismatch',
      expected: { amountMlcns: 100, note: 'rent' },
      attempted: 99,
      intentId: 'intent-2',
    });
    expect(res.jsonBody.message).toMatch(/receiver stated exactly 100 MLCNS/u);

    const [filter, update] = ReceiveIntent.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'intent-2' });
    expect(update.$set.status).toBe('failed');
    expect(update.$set.failure).toMatchObject({ reason: 'amount_mismatch', attemptedAmountMlcns: 99, senderAddress: FROM });
    expect(update.$push.attempts).toMatchObject({
      from: FROM, amountMlcns: 99, microAmount: 99_000_000, expectedMicro: 100_000_000, reason: 'amount_mismatch',
    });
  });

  test('enforces stated amounts on every recipient in a batch transfer', async () => {
    const intent = { _id: 'batch-1', amountMlcns: 25, microAmount: 25_000_000 };
    const otherIntent = { _id: 'batch-2', amountMlcns: 50, microAmount: 50_000_000 };
    ReceiveIntent.findActive.mockImplementation((address) => Promise.resolve(
      address === TO ? intent : address === TO2 ? otherIntent : null
    ));

    const mismatch = await enforce(reqFor({
      from: FROM,
      recipients: [{ to: TO, amount: 25 }, { to: TO2, amount: 49 }],
    }));
    expect(mismatch.next).not.toHaveBeenCalled();
    expect(mismatch.res.status).toHaveBeenCalledWith(409);
    expect(mismatch.res.jsonBody.intentId).toBe('batch-2');

    // A matching batch attaches every matched intent so the settle hook can
    // satisfy them all once the relay succeeds.
    const matched = await enforce(reqFor({
      from: FROM,
      recipients: [{ to: TO, amount: 25 }, { to: TO2, amount: 50 }],
    }));
    expect(matched.next).toHaveBeenCalledTimes(1);
    expect(matched.req.receiveIntents).toEqual([intent, otherIntent]);

    const res = resSpy();
    settleReceiveIntent(matched.req, res, jest.fn());
    res.statusCode = 200;
    res.emit('finish');
    await new Promise((drain) => setImmediate(drain));
    expect(ReceiveIntent.updateOne).toHaveBeenCalledWith(
      { _id: 'batch-1', status: 'active' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'satisfied' }) })
    );
    expect(ReceiveIntent.updateOne).toHaveBeenCalledWith(
      { _id: 'batch-2', status: 'active' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'satisfied' }) })
    );
  });

  test('still refuses with 409 when writing the failed state fails', async () => {
    ReceiveIntent.findActive.mockResolvedValue({ _id: 'i3', amountMlcns: 10, microAmount: 10_000_000 });
    ReceiveIntent.updateOne.mockRejectedValue(new Error('mongo down'));

    const { res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 11 }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('fails open when the intent lookup itself breaks', async () => {
    // A broken read must not strand ordinary transfers — but it has to be
    // logged, and it must not turn into an unhandled rejection.
    ReceiveIntent.findActive.mockRejectedValue(new Error('replica set unavailable'));

    const { res, next } = await enforce(reqFor({ from: FROM, to: TO, amount: 5 }));

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'receiveIntent',
      'intent enforcement skipped (lookup failed)',
      expect.objectContaining({ error: 'replica set unavailable' })
    );
  });
});

describe('settleReceiveIntent', () => {
  function reqWithIntent() {
    return { receiveIntent: { _id: 'intent-9' } };
  }

  test('marks the intent satisfied once the relay finishes with 2xx', async () => {
    const req = reqWithIntent();
    const res = resSpy();
    const next = jest.fn();

    settleReceiveIntent(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    res.statusCode = 200;
    res.emit('finish');
    await new Promise((drain) => setImmediate(drain));

    expect(ReceiveIntent.updateOne).toHaveBeenCalledWith(
      { _id: 'intent-9', status: 'active' },
      { $set: { status: 'satisfied', satisfiedAt: expect.any(Date) } }
    );
  });

  test('leaves the intent alone when the relay did not succeed', () => {
    for (const statusCode of [400, 409, 500, 503]) {
      ReceiveIntent.updateOne.mockClear();
      const req = reqWithIntent();
      const res = resSpy();

      settleReceiveIntent(req, res, jest.fn());
      res.statusCode = statusCode;
      res.emit('finish');

      expect(ReceiveIntent.updateOne).not.toHaveBeenCalled();
    }
  });

  test('does nothing at all when no intent was attached', () => {
    const res = resSpy();
    const next = jest.fn();

    settleReceiveIntent({ receiveIntent: undefined }, res, next);
    res.statusCode = 200;
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(ReceiveIntent.updateOne).not.toHaveBeenCalled();
  });
});
