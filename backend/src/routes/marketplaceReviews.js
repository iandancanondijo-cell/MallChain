/**
 * Listing reviews — the catalog's off-chain ratings and feedback surface.
 *
 * Mounted under /api/marketplace/catalog/:listingId/reviews. Reading is public
 * (browsing a listing does not require an account); writing requires a session
 * AND an order record for that listing, so a rating can only come from someone
 * who actually bought the thing. One account gets one review per listing.
 */
const express = require('express');
const Joi = require('joi');

const router = express.Router({ mergeParams: true });
const auth = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const { limiters } = require('../middleware/rateLimiter');
const MarketplaceListing = require('../models/MarketplaceListing');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const MarketplaceReview = require('../models/MarketplaceReview');
const { summaryFor } = require('../services/marketplaceRatings');
const { AppError, ErrorCodes, asyncHandler } = require('../utils/errorHandler');

const MAX_PAGE_SIZE = 50;

const reviewSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5).required(),
  comment: Joi.string().trim().allow('').max(1000).default(''),
});

const patchSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5),
  comment: Joi.string().trim().allow('').max(1000),
}).min(1);

function userIdOf(user) {
  return String(user?._id || user?.id || '');
}

function isMarketplaceAdmin(user) {
  return user?.role === 'superadmin'
    || (user?.role === 'admin' && user?.adminCategory === 'marketplace');
}

function reviewerNameOf(user) {
  return String(user?.username || '').trim().slice(0, 80);
}

function toPublicReview(doc, viewerId) {
  const source = typeof doc?.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: String(source?._id ?? source?.id ?? ''),
    listingId: String(source?.listingId || ''),
    reviewerName: source?.reviewerName || '',
    rating: Number(source?.rating),
    comment: source?.comment || '',
    verifiedPurchase: Boolean(source?.verifiedPurchase),
    createdAt: source?.createdAt ? new Date(source.createdAt).toISOString() : null,
    updatedAt: source?.updatedAt ? new Date(source.updatedAt).toISOString() : null,
    mine: Boolean(viewerId && String(source?.reviewerUserId) === viewerId),
  };
}

async function requireListing(listingId) {
  const listing = await MarketplaceListing.findOne({ _id: listingId, status: { $ne: 'removed' } }).lean();
  if (!listing) throw new AppError(ErrorCodes.NOT_FOUND, 'Listing not found', 404);
  return listing;
}

async function findOrderFor(userId, listingId) {
  return MarketplaceOrder.findOne({
    userId,
    status: { $ne: 'cancelled' },
    'items.listingId': listingId,
  }).sort({ createdAt: -1 }).lean();
}

// GET /api/marketplace/catalog/:listingId/reviews — public review list plus
// the rating summary. When a valid session is present the response also says
// whether this account may review (it has an order and has not reviewed yet)
// and hands back its own review for the edit form.
router.get('/', optionalAuth, limiters.lenient, asyncHandler(async (req, res) => {
  const listingId = String(req.params.listingId || '');
  await requireListing(listingId);

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit, 10) || 20));

  const [docs, total, summary] = await Promise.all([
    MarketplaceReview.find({ listingId }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    MarketplaceReview.countDocuments({ listingId }),
    summaryFor(listingId),
  ]);

  const viewerId = req.user ? userIdOf(req.user) : '';
  let viewer = { signedIn: false, hasPurchased: false, canReview: false, myReview: null };
  if (viewerId) {
    const [order, mine] = await Promise.all([
      findOrderFor(viewerId, listingId),
      MarketplaceReview.findOne({ listingId, reviewerUserId: viewerId }).lean(),
    ]);
    viewer = {
      signedIn: true,
      hasPurchased: Boolean(order),
      canReview: Boolean(order) && !mine,
      myReview: mine ? toPublicReview(mine, viewerId) : null,
    };
  }

  res.json({
    ok: true,
    listingId,
    reviews: docs.map((doc) => toPublicReview(doc, viewerId)),
    summary,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    viewer,
  });
}));

// POST /api/marketplace/catalog/:listingId/reviews — write the signed-in
// buyer's review. Refused without an order for this listing.
router.post('/', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listingId = String(req.params.listingId || '');
  const { error, value } = reviewSchema.validate(req.body || {});
  if (error) throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);

  await requireListing(listingId);
  const userId = userIdOf(req.user);
  const order = await findOrderFor(userId, listingId);
  if (!order) {
    throw new AppError(
      ErrorCodes.INSUFFICIENT_PERMISSIONS,
      'Only buyers with an order for this listing can review it',
      403
    );
  }

  const existing = await MarketplaceReview.findOne({ listingId, reviewerUserId: userId }).lean();
  if (existing) {
    throw new AppError(
      ErrorCodes.INVALID_TRANSACTION,
      'You have already reviewed this listing — edit your existing review instead',
      409
    );
  }

  const verifiedPurchase = Boolean(
    order.escrowVerified || order.releaseTxHash || order.status === 'delivered'
  );
  const created = await MarketplaceReview.create({
    listingId,
    orderNumber: order.orderNumber || '',
    reviewerUserId: userId,
    reviewerName: reviewerNameOf(req.user),
    rating: value.rating,
    comment: value.comment,
    verifiedPurchase,
  });
  const summary = await summaryFor(listingId);

  res.status(201).json({ ok: true, review: toPublicReview(created, userId), summary });
}));

// PATCH /api/marketplace/catalog/:listingId/reviews/:reviewId — edit your own.
router.patch('/:reviewId', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listingId = String(req.params.listingId || '');
  const { error, value } = patchSchema.validate(req.body || {});
  if (error) throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);

  const review = await MarketplaceReview.findOne({ _id: req.params.reviewId, listingId });
  if (!review) throw new AppError(ErrorCodes.NOT_FOUND, 'Review not found', 404);
  const userId = userIdOf(req.user);
  if (String(review.reviewerUserId) !== userId) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'You can only edit your own review', 403);
  }

  if (value.rating !== undefined) review.rating = value.rating;
  if (value.comment !== undefined) review.comment = value.comment;
  await review.save();
  const summary = await summaryFor(listingId);

  res.json({ ok: true, review: toPublicReview(review, userId), summary });
}));

// DELETE /api/marketplace/catalog/:listingId/reviews/:reviewId — remove your
// own review; a marketplace admin or superadmin may remove any review.
router.delete('/:reviewId', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listingId = String(req.params.listingId || '');
  const review = await MarketplaceReview.findOne({ _id: req.params.reviewId, listingId });
  if (!review) throw new AppError(ErrorCodes.NOT_FOUND, 'Review not found', 404);

  const own = String(review.reviewerUserId) === userIdOf(req.user);
  if (!own && !isMarketplaceAdmin(req.user)) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'You can only delete your own review', 403);
  }

  await review.deleteOne();
  const summary = await summaryFor(listingId);
  res.json({ ok: true, deleted: true, summary });
}));

module.exports = router;
