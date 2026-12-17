const MarketplaceReview = require('../models/MarketplaceReview');
const logger = require('../utils/logger');

function emptyDistribution() {
  return { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
}

function roundTwo(value) {
  return Math.round(value * 100) / 100;
}

/** Group buckets keyed by rating value -> { average, count, distribution }. */
function summariseBuckets(rows) {
  const distribution = emptyDistribution();
  let count = 0;
  let total = 0;
  for (const row of rows) {
    const rating = Number(row._id);
    const n = Number(row.count) || 0;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5 || n <= 0) continue;
    distribution[String(rating)] = n;
    count += n;
    total += rating * n;
  }
  return {
    average: count > 0 ? roundTwo(total / count) : null,
    count,
    distribution,
  };
}

/** Aggregate summary for one listing's reviews. */
async function summaryFor(listingId) {
  const rows = await MarketplaceReview.aggregate([
    { $match: { listingId: String(listingId) } },
    { $group: { _id: '$rating', count: { $sum: 1 } } },
  ]);
  return summariseBuckets(Array.isArray(rows) ? rows : []);
}

/**
 * Map listingId -> { rating, reviewCount } for a page of listings.
 *
 * Reads degrade to an empty map: a storefront that cannot reach the review
 * collection shows no star line rather than failing the whole browse, which is
 * the same rule shopsAndSellers follows in routes/marketplaceCatalog.js.
 */
async function ratingsForListings(listingIds) {
  const ids = [...new Set((listingIds || []).map(String).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  try {
    const rows = await MarketplaceReview.aggregate([
      { $match: { listingId: { $in: ids } } },
      { $group: { _id: '$listingId', total: { $sum: '$rating' }, count: { $sum: 1 } } },
    ]);
    if (!Array.isArray(rows)) return map;
    for (const row of rows) {
      const count = Number(row.count) || 0;
      const total = Number(row.total) || 0;
      if (!count || row._id == null) continue;
      map.set(String(row._id), {
        rating: roundTwo(total / count),
        reviewCount: count,
      });
    }
  } catch (err) {
    logger.warn('marketplaceRatings', 'review aggregate failed — serving listings without ratings', {
      reason: err?.message,
    });
  }
  return map;
}

module.exports = { summaryFor, ratingsForListings, summariseBuckets };
