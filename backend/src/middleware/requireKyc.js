/**
 * Shared identity verdict and the gate for actions that require it.
 *
 * Two doors, from one verdict:
 *   transactions: true  — the action moves value. Every route that broadcasts or
 *                         signs (see routes/send.js and the money routers) runs
 *                         an account through this first, so nothing reaches the
 *                         chain on an unverified identity. Receiving does not:
 *                         an address can be paid, and its balance read, whether
 *                         or not the owner has submitted documents.
 *   (no option)         — connecting a wallet, which may allow a restore of the
 *                         account's own address via the exceptions below.
 * Cash-outs additionally call requireVerifiedWalletOwner at their action
 * boundary, because the address being drained can belong to an account other
 * than the caller.
 *
 * Signup, wallet creation, mining and purchases stay open.
 *
 * The verdict is read from the same two sources the rest of the product already
 * treats as identity: the latest non-draft KYC record plus `User.kycLevel`:
 *   approved  — KYC doc with status 'approved', or kycLevel >= 2 (what the
 *               admin approval path writes, routes/adminPanel.js:509)
 *   rejected  — latest verdict is 'rejected'
 *   pending   — submitted, awaiting a reviewer
 *   unverified— nothing submitted
 *
 * Deliberately NOT gating on `kycLevel >= 1`: that is the schema default
 * (models/user.js:90) and every fresh account has it, so it cannot establish
 * that an identity was reviewed.
 *
 * There is no deadlock in this ordering: KYC submission itself
 * (routes/kyc.js, controllers/kycController.js, models/kyc.js) asks only for
 * identity, address, occupation and documents — never a wallet address.
 */
const KYC = require('../models/kyc');
const logger = require('../utils/logger');

/**
 * The four verdicts the account-facing surfaces publish — see
 * docs/backend-handoff-2026-11-09.md §6. A client should branch on this and
 * nothing else, because the fields it was assembled from disagree:
 * `models/kyc.js` has five statuses (draft/pending/approved/rejected/review),
 * `User.kycLevel` is a number whose default of 1 means "nothing verified",
 * and the admin approval path can set kycLevel without touching the KYC
 * document. Deriving those into one enum, in one place, is the point.
 */
const KYC_VERDICT = Object.freeze({
  VERIFIED: 'verified',
  REJECTED: 'rejected',
  PENDING: 'pending',
  NOT_SUBMITTED: 'not_submitted',
});

/**
 * The one derivation of "where does this account stand with identity
 * verification", given its User row and its most recent KYC document (or null
 * when there is none).
 *
 * It exists because three surfaces publish that answer — the wallet gate,
 * GET /api/kyc/status (the dashboard banner) and GET /api/auth/compliance-status
 * — and each used to assemble it from a different combination of `status`,
 * `kycLevel` and `reviewedAt` (handoff §6). Passing the record in, rather than
 * looking it up here, is what lets all three share it without paying for the
 * query twice; the surfaces that do not already hold a record call
 * {@link kycVerdict}, which fetches one and lands here.
 *
 * `record` may be a draft — saved wizard progress is not a submission, which is
 * why it reads as 'not_submitted' and never as 'pending'. `kycLevel >= 2`
 * settles the question whatever the document says, because that is what the
 * admin approve path writes and it can set it without touching the KYC row.
 */
function verdictForAccount(user, record) {
  if (user && (user.kycLevel || 0) >= 2) return KYC_VERDICT.VERIFIED;
  const status = record && record.status;
  if (status === 'approved') return KYC_VERDICT.VERIFIED;
  if (status === 'rejected') return KYC_VERDICT.REJECTED;
  if (!status || status === 'draft') return KYC_VERDICT.NOT_SUBMITTED;
  // 'pending', 'review', and anything a future schema adds that still means
  // "submitted, awaiting a person".
  return KYC_VERDICT.PENDING;
}

/**
 * A KYC document's raw `status` on its own, with no account context. Kept for
 * callers that only have a record (the reviewer queue); an account-facing
 * surface wants {@link verdictForAccount}.
 */
function verdictFromRecordStatus(status) {
  return verdictForAccount(null, status ? { status } : null);
}

/** The published verdict → this file's own `kycStatus` vocabulary. */
function kycStatusFromVerdict(verdict) {
  if (verdict === KYC_VERDICT.VERIFIED) return 'approved';
  if (verdict === KYC_VERDICT.NOT_SUBMITTED) return 'unverified';
  if (verdict === KYC_VERDICT.REJECTED) return 'rejected';
  return 'pending';
}

/**
 * The kycStatus a reviewer would see for this user, plus whether it is
 * sufficient to let a wallet be linked. Reads one KYC record at most; callers
 * that already know `kycLevel >= 2` should not pay for that query.
 *
 * `verdict` comes from the same derivation the account's own KYC read publishes
 * — so the banner and the gate cannot answer the same question twice in two
 * different vocabularies.
 */
async function kycVerdict(user) {
  const answered = (verdict) => ({
    verified: verdict === KYC_VERDICT.VERIFIED,
    kycStatus: kycStatusFromVerdict(verdict),
    verdict,
  });

  if (!user) return answered(KYC_VERDICT.NOT_SUBMITTED);
  if ((user.kycLevel || 0) >= 2) return answered(KYC_VERDICT.VERIFIED);

  const userId = user._id || user.id;
  if (!userId) return answered(KYC_VERDICT.NOT_SUBMITTED);

  const record = await KYC.findOne({ userId, status: { $ne: 'draft' } })
    .select('status')
    .sort({ submittedAt: -1 })
    .lean();

  return answered(verdictForAccount(user, record));
}

/** Boolean form, for handlers that branch instead of answering. */
async function hasVerifiedKyc(user) {
  return (await kycVerdict(user)).verified;
}

/**
 * Express middleware factory. Run it after auth, so `req.user` is the account
 * being gated. The body is machine-readable first and human-readable second: the
 * client keys behaviour off `error` and shows `message`, and routes the user to
 * the KYC flow on its own when `kycStatus` says nothing is submitted yet.
 *
 * Options:
 *   transactions      the action moves value (send, stake, swap, withdraw, an
 *                     order, a reward claim). Same verdict, same fail-closed
 *                     behaviour, different words: nothing here is about linking
 *                     a wallet, and there is no restore exception — a signature
 *                     over someone else's funds has no "already yours" reading.
 *   allowSameAddress  an unverified account may re-link the exact address the
 *                     server already holds for it (POST /api/auth/link-wallet)
 *   allowExistingWallet
 *                     an unverified account that already has any linked address
 *                     may set/rotate its cipher (POST /api/wallet/pin/set-pin),
 *                     which carries no address of its own
 *
 * The wallet exceptions exist for the same hole: the cipher wall disconnects the
 * local wallet after three wrong attempts
 * (store.disconnectWalletAfterFailedVerifications), so the owner has to come back
 * through the create/import flow. Without the exception, the verification rule —
 * written to stop *new* wallet relationships on unverified accounts — would be
 * the reason an existing customer could not reach their own funds. Neither
 * exception lets an address the account did not already hold be attached.
 */
function requireVerifiedKyc(options = {}) {
  const isTransaction = !!options.transactions;
  return async (req, res, next) => {
    try {
      const { verified, kycStatus, verdict } = await kycVerdict(req.user);
      if (verified) return next();

      if (!isTransaction && (options.allowSameAddress || options.allowExistingWallet)) {
        // Read the address fresh rather than trusting req.user: requireAuth
        // serves it from a Redis-cached copy, and "this address is already
        // yours" is exactly the claim that must not be answered from a stale
        // record.
        const User = require('../models/user');
        const userId = (req.user && (req.user._id || req.user.id)) || req.userId;
        const fresh = userId ? await User.findById(userId).select('walletAddress').lean() : null;
        // Decrypt before comparing. `User.walletAddress` is AES-256-GCM
        // ciphertext at rest (models/user.js ENCRYPTED_FIELDS, and .lean()
        // skips every schema transform), while req.body.address is the
        // plaintext bech32 string the client just signed for — comparing the
        // two raw can never match, which would silently turn this exception
        // back into the lockout it exists to prevent: the owner whose cipher
        // wall disconnected their wallet would be told to verify first and
        // would still not be able to reach their own funds. decryptField
        // passes an un-prefixed legacy plaintext value through unchanged, so
        // pre-encryption rows keep working here too.
        const existing = (fresh && User.decryptUserPii(fresh).walletAddress) || '';
        if (existing && (options.allowExistingWallet || existing === String((req.body && req.body.address) || ''))) {
          logger.info('kyc', 'Wallet action allowed as a restore of the account\'s own address', {
            userId: String(userId || ''),
            path: req.path,
          });
          return next();
        }
      }

      const copy = (isTransaction ? {
        unverified: 'Verify your identity before transacting. Upload your documents under KYC — it takes a few minutes, and a reviewer answers on record. Your balance and anything sent to you stay visible and reachable meanwhile.',
        pending: 'Your identity documents are with a reviewer. Transactions unlock as soon as that verification is approved.',
        rejected: 'The last identity verification was rejected. Re-submit your documents to transact.',
      } : {
        unverified: 'Verify your identity before connecting a wallet. Upload your documents under KYC — it takes a few minutes, and a reviewer answers on record.',
        pending: 'Your identity documents are with a reviewer. A wallet can be connected as soon as that verification is approved.',
        rejected: 'The last identity verification was rejected. Re-submit your documents, then connect a wallet.',
      })[kycStatus] || (isTransaction
        ? 'Verify your identity before transacting.'
        : 'Verify your identity before connecting a wallet.');

      logger.info('kyc', isTransaction
        ? 'Transaction blocked pending verification'
        : 'Wallet action blocked pending verification', {
        userId: String((req.user && (req.user._id || req.user.id)) || ''),
        kycStatus,
        path: req.path,
      });

      return res.status(403).json({
        ok: false,
        error: 'kyc_verification_required',
        kycStatus,
        // Same enum GET /api/kyc/status publishes, from the same function —
        // a blocked wallet action and the dashboard banner cannot disagree
        // about where the account stands (handoff §6).
        verdict,
        message: copy,
        // Where the client sends the user next. Hash routing lives in the SPA,
        // so this is a hint, not a redirect the server performs.
        next: '/kyc',
      });
    } catch (error) {
      // Failing open here would let a transient Mongo outage link a wallet on an
      // unverified account; failing closed blocks the whole product during an
      // outage. Neither is great, so the rule is the one that matches the money:
      // an unavailable verdict is not a verified one.
      logger.error('kyc', 'Verification check failed; treating the account as unverified', error, {
        path: req.path,
      });
      return res.status(503).json({
        ok: false,
        error: 'kyc_check_unavailable',
        message: 'We could not read your verification status just now. Try again in a moment.',
      });
    }
  };
}

/**
 * The wallet-address form of the same rule, for the *counterparty* of a move of
 * value. A route middleware can only speak for `req.user`, but a cash-out, a
 * Mallpoints conversion or a swap settles against whichever account the chain
 * says owns the address being drawn on — which on the staff-filed path
 * (POST /api/withdraw/mpesa), the seller-settlement paths in routes/buy.js and
 * the signature-authenticated routes in routes/mallpoints.js is not the caller.
 * Those handlers call this before any value moves, and it throws rather than
 * answering, so the caller decides how to render the refusal.
 *
 * An address with no linked account is refused too: nobody has claimed it, so
 * nobody has been verified for it.
 *
 * Returns the owner row so the caller can reuse the read it already paid for.
 */
async function requireVerifiedWalletOwner(walletAddress) {
  // Required here rather than at module load: models/user.js pulls in the
  // encryption stack, and this middleware is loaded by route files that mount
  // long before some of those modules finish initialising.
  const User = require('../models/user');
  const { blindIndex } = require('../utils/fieldEncryption');

  const owner = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) })
    .select('_id kycLevel')
    .lean();
  const verdict = await kycVerdict(owner);
  if (!verdict.verified) {
    const error = new Error('Verify your identity before moving funds from this wallet. Transactions unlock as soon as a reviewer approves your documents.');
    error.code = 'kyc_verification_required';
    error.status = 403;
    error.expose = true;
    error.details = {
      kycStatus: verdict.kycStatus,
      verdict: verdict.verdict,
      requiresVerification: true,
    };
    throw error;
  }
  return owner;
}

module.exports = {
  requireVerifiedKyc,
  requireVerifiedWalletOwner,
  hasVerifiedKyc,
  kycVerdict,
  KYC_VERDICT,
  verdictForAccount,
  verdictFromRecordStatus,
};
