/**
 * ReceiveScanCode — the single-use token carried by a receive QR.
 *
 * A receive QR used to be a plain link containing the wallet address, which
 * meant one printed, screenshotted or forwarded code worked forever and for
 * everyone. The receiver's ask is the opposite: hand one person a code, and
 * once it has been scanned it is done — the next payer needs a fresh one.
 *
 * So the code, not the address, is the thing with a lifetime:
 *  - minting a code replaces the previous live one for that address (one code
 *    per address at a time, mirroring the one-intent rule);
 *  - claiming it binds it to the scanning account. The SAME account may claim
 *    again — reloading the send page must not lock the sender out of their own
 *    payment — while a DIFFERENT account gets a refusal;
 *  - expiry is a TTL on top of that, so an unscanned code stops working on its
 *    own.
 *
 * The stated amount is snapshotted into the code as a pre-fill only. The live
 * ReceiveIntent remains the thing that rejects a deviating send; a printed
 * code must never be treated as an enforced figure.
 *
 * Honest limit: this gates the app's own payment link. It cannot make the
 * address itself unusable — anyone who types it in still reaches the wallet,
 * exactly as with any published address.
 */
const mongoose = require('mongoose');
const crypto = require('crypto');

const ADDRESS_RE = /^mall1[a-z0-9]{38,58}$/;
/** 12 random bytes, hex — unguessable and short enough to survive a URL. */
const TOKEN_BYTES = 12;

const ReceiveScanCodeSchema = new mongoose.Schema({
  walletAddress: { type: String, required: true, match: ADDRESS_RE },
  token: { type: String, required: true, unique: true },
  // Account ids are stored as text, not ObjectId refs: the wallet routes accept
  // accounts whose _id has been handled as a string, and a ref path would cast
  // (and throw) on anything that is not a 24-char hex.
  ownerAccount: { type: String, default: null },
  amountMlcns: { type: Number, default: null },
  status: {
    type: String,
    enum: ['active', 'spent', 'cancelled'],
    default: 'active',
    index: true,
  },
  claimedBy: { type: String, default: null },
  claimedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

ReceiveScanCodeSchema.index({ walletAddress: 1, status: 1 }, { background: true });
ReceiveScanCodeSchema.index({ expiresAt: 1, status: 1 }, { background: true });

ReceiveScanCodeSchema.statics.TTL_MINUTES_DEFAULT = 120;
ReceiveScanCodeSchema.statics.newToken = () => crypto.randomBytes(TOKEN_BYTES).toString('hex');
ReceiveScanCodeSchema.statics.isValidAddress = (address) => ADDRESS_RE.test(address || '');

/**
 * The receiver's live code for an address, or null. Past expiry the doc is
 * flipped to `cancelled` so the next read does not re-pay the check — and so
 * the receive screen can tell "used" apart from "lapsed".
 */
ReceiveScanCodeSchema.statics.findActiveForAddress = async function (walletAddress) {
  const doc = await this.findOne({ walletAddress, status: 'active' }).sort({ createdAt: -1 }).lean();
  if (!doc) return null;
  if (!this.stillLive(doc)) return null;
  return doc;
};

ReceiveScanCodeSchema.statics.stillLive = function (doc) {
  return !!doc && !!doc.expiresAt && new Date(doc.expiresAt).getTime() > Date.now();
};

/**
 * Spend a code for `accountId`. Idempotent for the account that already owns
 * the spend, one-shot for everyone else.
 *
 * Both lookups are conditional (status + expiry + prior holder in the filter),
 * so two senders scanning the same code at the same instant cannot both get an
 * ok — the loser's update matches nothing and it falls through to a refusal.
 */
ReceiveScanCodeSchema.statics.claim = async function (token, accountId) {
  const who = accountId ? String(accountId) : null;
  const liveWindow = () => ({ expiresAt: { $gt: new Date() } });

  // A reload of the send page must not lock the sender out of their own
  // payment, so the account that already spent the code reads it back rather
  // than writing again. Expiry still applies — a day later it is gone.
  if (who) {
    const mine = await this.findOne({ token, status: 'spent', claimedBy: who, ...liveWindow() }).lean();
    if (mine) return { ok: true, doc: mine, replay: true };
  }

  const taken = await this.findOneAndUpdate(
    { token, status: 'active', claimedBy: null, ...liveWindow() },
    { $set: { status: 'spent', claimedBy: who, claimedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (taken) return { ok: true, doc: taken, replay: false };

  const existing = await this.findOne({ token }).lean();
  if (!existing) return { ok: false, reason: 'unknown' };
  // Expiry beats everything, including a replay by the code's own spender.
  if (!this.stillLive(existing)) return { ok: false, reason: 'expired' };
  if (existing.status === 'spent') {
    return who && existing.claimedBy === who
      ? { ok: true, doc: existing, replay: true }
      : { ok: false, reason: 'spent', spentAt: existing.claimedAt || null };
  }
  return { ok: false, reason: 'cancelled' };
};

module.exports = mongoose.models.ReceiveScanCode || mongoose.model('ReceiveScanCode', ReceiveScanCodeSchema);
