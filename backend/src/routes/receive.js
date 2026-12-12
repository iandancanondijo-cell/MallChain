/**
 * Receive sessions — a receiver stating the amount they expect to receive.
 *
 * POST   /api/receive/intent            create/replace an active stated-amount
 *                                       intent for a wallet address (auth)
 * GET    /api/receive/intent/active/:address
 *                                       public lookup used by SENDERS before
 *                                       they confirm an amount
 * GET    /api/receive/session/:address  receiver-session view: the active
 *                                       intent plus the latest finished one
 *                                       (satisfied/failed), so the receiving
 *                                       side can see the session outcome
 * POST   /api/receive/intent/cancel     cancel the active intent (auth)
 *
 * POST   /api/receive/code              mint the single-use token a receive QR
 *                                       carries (auth, receiver side)
 * POST   /api/receive/code/claim        spend it — called by the scanning
 *                                       sender's device (auth)
 *
 * Enforcement lives in middleware/receiveIntent.js, wired into the
 * /api/send broadcast relays — this router only manages the declarations.
 */
const express = require('express');
const router = express.Router();
const Joi = require('joi');
const requireAuth = require('../middleware/requireAuth');
const { validate } = require('../middleware/validation');
const { createUserLimiter } = require('../middleware/rateLimiter');
const { asyncHandler } = require('../utils/errorHandler');
const { decryptField } = require('../utils/fieldEncryption');
const ReceiveIntent = require('../models/receiveIntent');
const ReceiveScanCode = require('../models/receiveScanCode');

const ADDRESS_RE = /^mall1[a-z0-9]{38,58}$/;

const writeLimiter = createUserLimiter({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: { error: 'rate_limit_exceeded', message: 'Too many receive sessions. Please try again later.' },
});
const readLimiter = createUserLimiter({ windowMs: 5 * 60 * 1000, max: 120, message: { error: 'rate_limit_exceeded' } });
// A scan is one write per QR, but a sender can reload the send page and re-claim
// their own code, so this is looser than the mint budget.
const claimLimiter = createUserLimiter({ windowMs: 5 * 60 * 1000, max: 60, message: { error: 'rate_limit_exceeded' } });

const createIntentSchema = Joi.object({
  // Defaults to the authenticated account's linked wallet when omitted.
  walletAddress: Joi.string().pattern(ADDRESS_RE).optional(),
  amountMlcns: Joi.number().positive().max(1_000_000_000).required()
    .messages({ 'number.positive': 'amountMlcns must be greater than zero' }),
  note: Joi.string().allow('').max(200).optional(),
  ttlMinutes: Joi.number().integer().min(5).max(7 * 24 * 60).default(1440),
});

const cancelSchema = Joi.object({
  walletAddress: Joi.string().pattern(ADDRESS_RE).optional(),
});

const mintCodeSchema = Joi.object({
  walletAddress: Joi.string().pattern(ADDRESS_RE).optional(),
  // Snapshot the receiver's stated amount into the code so a scan pre-fills it.
  amountMlcns: Joi.number().positive().max(1_000_000_000).optional(),
  ttlMinutes: Joi.number().integer().min(5).max(24 * 60).default(ReceiveScanCode.TTL_MINUTES_DEFAULT),
});

const claimCodeSchema = Joi.object({
  token: Joi.string().hex().length(24).required(),
});

/** The account's linked wallet, decrypted (walletAddress is AES at rest). */
function accountWallet(user) {
  const raw = user && user.walletAddress;
  if (!raw) return null;
  try { return decryptField(raw) || null; } catch { return null; }
}

const publicView = (doc) => doc && {
  id: String(doc._id),
  walletAddress: doc.walletAddress,
  amountMlcns: doc.amountMlcns,
  note: doc.note || null,
  status: doc.status,
  expiresAt: doc.expiresAt,
  createdAt: doc.createdAt,
  failure: doc.failure || null,
  attempts: Array.isArray(doc.attempts) ? doc.attempts.slice(-5) : [],
};

/**
 * The receiver's view of a scan code. `claimedBy` is deliberately absent: the
 * receiver needs to know the code was consumed and when, not who consumed it.
 */
const codeView = (doc) => doc && {
  token: doc.token,
  walletAddress: doc.walletAddress,
  amountMlcns: doc.amountMlcns ?? null,
  status: doc.status,
  expiresAt: doc.expiresAt,
  createdAt: doc.createdAt,
  claimedAt: doc.claimedAt || null,
};

/** Minting/replacing a session retires the previous code — it must not stay scannable. */
async function retireCodes(walletAddress) {
  await ReceiveScanCode.updateOne(
    { walletAddress, status: 'active' },
    { $set: { status: 'cancelled' } },
  ).catch(() => {});
}

router.post('/intent',
  requireAuth(),
  writeLimiter,
  validate(createIntentSchema),
  asyncHandler(async (req, res) => {
    const body = req.validatedBody || req.body;
    const walletAddress = body.walletAddress || accountWallet(req.user);
    if (!walletAddress || !ADDRESS_RE.test(walletAddress)) {
      return res.status(400).json({
        success: false,
        error: 'no_wallet_address',
        message: 'Provide walletAddress explicitly or link a wallet to this account first.',
      });
    }

    // Replacing an active session: the old one is cancelled, never left
    // ambiguously live (one stated amount per address at a time), and the
    // scan code that advertised the old amount dies with it — the receiver
    // mints a fresh one with the new figure.
    await ReceiveIntent.updateOne(
      { walletAddress, status: 'active' },
      { $set: { status: 'cancelled' } },
    ).catch(() => {});
    await retireCodes(walletAddress);

    const expiresAt = new Date(Date.now() + (body.ttlMinutes || 1440) * 60 * 1000);
    const intent = await ReceiveIntent.create({
      walletAddress,
      createdBy: req.user._id,
      amountMlcns: body.amountMlcns,
      microAmount: ReceiveIntent.toMicro(body.amountMlcns),
      note: body.note || undefined,
      expiresAt,
    });

    return res.status(201).json({ success: true, intent: publicView(intent) });
  })
);

/** Path params aren't run through validate() (that's body-only) — check the
 *  bech32 shape inline and fail 400 otherwise. */
function validAddressParam(req, res, next) {
  if (!ADDRESS_RE.test(req.params.address || '')) {
    return res.status(400).json({ success: false, error: 'invalid_address', message: 'Invalid Mallchain address format' });
  }
  next();
}

router.get('/intent/active/:address',
  readLimiter,
  validAddressParam,
  asyncHandler(async (req, res) => {
    const intent = await ReceiveIntent.findActive(req.params.address);
    return res.json({ success: true, active: intent ? publicView(intent) : null });
  })
);

router.get('/session/:address',
  readLimiter,
  validAddressParam,
  asyncHandler(async (req, res) => {
    const address = req.params.address;
    const active = await ReceiveIntent.findActive(address);
    // Latest settled session for this address — what the receiver's watch
    // screen shows after a send matched (satisfied) or betrayed (failed)
    // the stated amount. Only meaningful within the last 24h.
    let latest = null;
    if (!active) {
      latest = await ReceiveIntent.findOne({
        walletAddress: address,
        status: { $in: ['satisfied', 'failed'] },
        updatedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      }).sort({ updatedAt: -1 }).lean();
    }
    // The receiver's one live scan code (what the QR encodes) and, once it has
    // been consumed, the evidence the "generate a new one" state needs.
    const code = await ReceiveScanCode.findActiveForAddress(address);
    const codeSpent = !code ? await ReceiveScanCode.findOne({
      walletAddress: address,
      status: 'spent',
      claimedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    }).sort({ claimedAt: -1 }).lean() : null;
    return res.json({
      success: true,
      active: active ? publicView(active) : null,
      latest: publicView(latest),
      code: code ? codeView(code) : null,
      codeSpent: codeSpent ? codeView(codeSpent) : null,
    });
  })
);

router.post('/intent/cancel',
  requireAuth(),
  writeLimiter,
  validate(cancelSchema),
  asyncHandler(async (req, res) => {
    const body = req.validatedBody || req.body;
    const walletAddress = body.walletAddress || accountWallet(req.user);
    if (!walletAddress) {
      return res.status(400).json({ success: false, error: 'no_wallet_address' });
    }
    const r = await ReceiveIntent.updateOne(
      { walletAddress, status: 'active' },
      { $set: { status: 'cancelled' } },
    );
    // A closed session has nothing left to pay into — the QR must die with it.
    await retireCodes(walletAddress);
    return res.json({ success: true, cancelled: r.modifiedCount > 0 });
  })
);

router.post('/code',
  requireAuth(),
  writeLimiter,
  validate(mintCodeSchema),
  asyncHandler(async (req, res) => {
    const body = req.validatedBody || req.body;
    const walletAddress = body.walletAddress || accountWallet(req.user);
    if (!walletAddress || !ADDRESS_RE.test(walletAddress)) {
      return res.status(400).json({
        success: false,
        error: 'no_wallet_address',
        message: 'Provide walletAddress explicitly or link a wallet to this account first.',
      });
    }

    // One code per address at a time: minting replaces the old one so a stale
    // screenshot can never keep working beside the current QR.
    await retireCodes(walletAddress);

    const ttlMinutes = body.ttlMinutes || ReceiveScanCode.TTL_MINUTES_DEFAULT;
    const code = await ReceiveScanCode.create({
      walletAddress,
      token: ReceiveScanCode.newToken(),
      ownerAccount: req.user && req.user._id ? String(req.user._id) : null,
      amountMlcns: body.amountMlcns ?? null,
      expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
    });
    return res.status(201).json({ success: true, code: codeView(code) });
  })
);

router.post('/code/claim',
  requireAuth(),
  claimLimiter,
  validate(claimCodeSchema),
  asyncHandler(async (req, res) => {
    const body = req.validatedBody || req.body;
    const outcome = await ReceiveScanCode.claim(body.token, req.user && req.user._id);

    if (outcome.ok) {
      return res.json({
        success: true,
        replay: outcome.replay === true,
        walletAddress: outcome.doc?.walletAddress ?? null,
        amountMlcns: outcome.doc?.amountMlcns ?? null,
      });
    }

    // 410 Gone: the code existed and is no longer spendable. Unknown tokens get
    // the same answer — a scanner cannot distinguish "never issued" from
    // "already used", which is exactly the property a one-shot code needs.
    const reasonMessages = {
      spent: 'This payment code has already been used. Ask the receiver to generate a new one, or type their wallet address.',
      expired: 'This payment code has expired. Ask the receiver to generate a new one, or type their wallet address.',
      cancelled: 'This payment code is no longer active. Ask the receiver to generate a new one, or type their wallet address.',
      unknown: 'This payment code is not valid. Type the receiver\'s wallet address instead.',
    };
    const serverCode = `scan_code_${outcome.reason}`;
    return res.status(410).json({
      success: false,
      error: serverCode,
      code: serverCode,
      message: reasonMessages[outcome.reason] || reasonMessages.unknown,
      spentAt: outcome.spentAt || null,
    });
  })
);

module.exports = router;
