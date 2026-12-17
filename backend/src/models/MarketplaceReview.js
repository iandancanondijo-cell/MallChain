const mongoose = require('mongoose');

/**
 * A buyer's review of a catalog listing — the off-chain record behind the
 * storefront's star rating and review list.
 *
 * Only an account with an order for the listing may write one
 * (routes/marketplaceReviews.js checks MarketplaceOrder before creating), and
 * one account gets one review per listing so a buyer cannot inflate a seller's
 * average by posting repeatedly. The review keeps the order number and whether
 * the purchase itself was chain-verified, so the UI can mark it as a verified
 * purchase instead of asking the reader to take the claim on faith.
 *
 * No review text or rating is stored on-chain: x/marketplace has no review
 * message, and adding one would require a chain upgrade. Reviews are catalog
 * metadata, tied to a listing id and an order record.
 */
const MarketplaceReviewSchema = new mongoose.Schema({
  // MarketplaceListing._id as a string — the same `id` the catalog API and
  // order line items use.
  listingId: { type: String, required: true, index: true, trim: true },

  // The purchase that backs this review. Kept so a moderator can trace a
  // review back to the order even after the listing is edited.
  orderNumber: { type: String, required: true, trim: true, maxlength: 64 },

  reviewerUserId: { type: String, required: true, index: true },
  // Display name at review time; '' when the account has never set one.
  reviewerName: { type: String, default: '', trim: true, maxlength: 80 },

  rating: {
    type: Number,
    required: true,
    min: 1,
    max: 5,
    validate: {
      validator: Number.isInteger,
      message: 'rating must be an integer from 1 to 5',
    },
  },
  comment: { type: String, default: '', trim: true, maxlength: 1000 },

  // True when the backing order was verified against on-chain escrow (or
  // delivered with a verified release tx). False means the order record exists
  // but the chain was unreachable when it was written.
  verifiedPurchase: { type: Boolean, default: true },
}, { timestamps: true });

MarketplaceReviewSchema.index({ listingId: 1, reviewerUserId: 1 }, { unique: true });
MarketplaceReviewSchema.index({ listingId: 1, createdAt: -1 });

module.exports = mongoose.models.MarketplaceReview
  || mongoose.model('MarketplaceReview', MarketplaceReviewSchema);
