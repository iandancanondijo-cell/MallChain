/**
 * Listing reviews — the catalog's rating/feedback surface.
 *
 * What matters at this seam:
 *  - reading is public and answers the real aggregate, not a synthesized one;
 *  - writing is limited to an account that actually has an order for the
 *    listing, one review per account per listing;
 *  - the review carries whether its backing order was chain-verified;
 *  - edits and deletes are limited to the review's author (a marketplace admin
 *    may remove any review).
 *
 * Models are mocked; the router, its Joi schemas, the shared error handler and
 * the real route mounting path all run.
 */
const express = require('express');
const request = require('supertest');

const LISTING = '6520f00000000000000000aa';
const BUYER = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';

jest.mock('../models/MarketplaceListing', () => ({
  findOne: jest.fn(),
}));

jest.mock('../models/MarketplaceOrder', () => ({
  findOne: jest.fn(),
}));

jest.mock('../models/MarketplaceReview', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
}));

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    lenient: (_req, _res, next) => next(),
    standard: (_req, _res, next) => next(),
  },
}));

const mockState = { user: null };
// A plain function, not jest.fn(): resetAllMocks() runs in beforeEach and would
// erase a mock implementation, leaving the middleware to neither respond nor
// call next(), which hangs every POST/PATCH/DELETE test until the 5s timeout.
jest.mock('../middleware/auth', () => (req, res, next) => {
  if (!mockState.user) return res.status(401).json({ error: 'missing auth token', code: 'missing_token' });
  req.user = mockState.user;
  next();
});
jest.mock('../middleware/optionalAuth', () => (req, _res, next) => {
  req.user = mockState.user;
  next();
});

const MarketplaceListing = require('../models/MarketplaceListing');
const MarketplaceOrder = require('../models/MarketplaceOrder');
const MarketplaceReview = require('../models/MarketplaceReview');
const { errorHandler } = require('../utils/errorHandler');

function chain(value) {
  const node = {
    sort: jest.fn(() => node),
    skip: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onF, onR) => Promise.resolve(value).then(onF, onR),
  };
  return node;
}

function reviewDoc(overrides = {}) {
  const base = {
    _id: '6520f00000000000000000b1',
    listingId: LISTING,
    orderNumber: 'MLC-261112-TESTORDER',
    reviewerUserId: 'user-1',
    reviewerName: 'Buyer One',
    rating: 5,
    comment: 'Arrived quickly and exactly as described.',
    verifiedPurchase: true,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
  const doc = {
    ...base,
    save: jest.fn(function save() { return Promise.resolve(doc); }),
    deleteOne: jest.fn(async () => ({ deletedCount: 1 })),
  };
  doc.toObject = () => {
    const { save: _save, deleteOne: _deleteOne, toObject: _toObject, lean: _lean, ...fields } = doc;
    return fields;
  };
  doc.lean = jest.fn(async () => {
    const { save: _save, deleteOne: _deleteOne, toObject: _toObject, lean: _lean, ...fields } = doc;
    return fields;
  });
  return doc;
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/marketplace/catalog/:listingId/reviews', require('../routes/marketplaceReviews'));
  app.use(errorHandler());
  return app;
}

const LISTING_DOC = { _id: LISTING, title: 'Nairobi Roast Coffee', status: 'active' };

beforeEach(() => {
  jest.resetAllMocks();
  mockState.user = null;
  MarketplaceListing.findOne.mockReturnValue(chain(LISTING_DOC));
  MarketplaceOrder.findOne.mockReturnValue(chain(null));
  MarketplaceReview.find.mockReturnValue(chain([]));
  MarketplaceReview.findOne.mockReturnValue(chain(null));
  MarketplaceReview.countDocuments.mockResolvedValue(0);
  MarketplaceReview.aggregate.mockResolvedValue([]);
});

describe('GET /api/marketplace/catalog/:listingId/reviews', () => {
  test('answers the public review list and the computed aggregate', async () => {
    const review = reviewDoc({ rating: 4 });
    MarketplaceReview.find.mockReturnValue(chain([review]));
    MarketplaceReview.countDocuments.mockResolvedValue(1);
    MarketplaceReview.aggregate.mockResolvedValue([{ _id: 4, count: 1 }]);

    const res = await request(buildApp()).get(`/api/marketplace/catalog/${LISTING}/reviews`);

    expect(res.status).toBe(200);
    expect(res.body.reviews).toHaveLength(1);
    expect(res.body.reviews[0]).toMatchObject({
      reviewerName: 'Buyer One',
      rating: 4,
      verifiedPurchase: true,
    });
    expect(res.body.summary).toEqual({
      average: 4,
      count: 1,
      distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 },
    });
    expect(res.body.viewer).toEqual({
      signedIn: false,
      hasPurchased: false,
      canReview: false,
      myReview: null,
    });
  });

  test('tells a signed-in buyer with an order that they may review', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({
      orderNumber: 'MLC-261112-TESTORDER', status: 'processing', escrowVerified: true,
    }));

    const res = await request(buildApp()).get(`/api/marketplace/catalog/${LISTING}/reviews`);

    expect(res.status).toBe(200);
    expect(res.body.viewer).toMatchObject({
      signedIn: true,
      hasPurchased: true,
      canReview: true,
      myReview: null,
    });
  });

  test('returns the caller\'s existing review and closes the create form', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({ orderNumber: 'MLC-261112-TESTORDER' }));
    MarketplaceReview.findOne.mockReturnValue(chain(reviewDoc()));

    const res = await request(buildApp()).get(`/api/marketplace/catalog/${LISTING}/reviews`);

    expect(res.status).toBe(200);
    expect(res.body.viewer.canReview).toBe(false);
    expect(res.body.viewer.myReview).toMatchObject({ id: '6520f00000000000000000b1', rating: 5, mine: true });
  });

  test('reads as not found when the listing does not exist', async () => {
    MarketplaceListing.findOne.mockReturnValue(chain(null));

    const res = await request(buildApp()).get(`/api/marketplace/catalog/${LISTING}/reviews`);

    expect(res.status).toBe(404);
  });
});

describe('POST /api/marketplace/catalog/:listingId/reviews', () => {
  test('requires a session', async () => {
    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${LISTING}/reviews`)
      .send({ rating: 5, comment: 'Great' });

    expect(res.status).toBe(401);
    expect(MarketplaceReview.create).not.toHaveBeenCalled();
  });

  test('refuses an account with no order for this listing', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${LISTING}/reviews`)
      .send({ rating: 5, comment: 'Great' });

    expect(res.status).toBe(403);
    expect(MarketplaceReview.create).not.toHaveBeenCalled();
  });

  test('rejects a rating outside 1..5 or non-integer before touching the database', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({ orderNumber: 'MLC-261112-TESTORDER' }));

    for (const rating of [0, 6, 3.5]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(buildApp())
        .post(`/api/marketplace/catalog/${LISTING}/reviews`)
        .send({ rating, comment: 'Bad rating' });
      expect(res.status).toBe(400);
    }
    expect(MarketplaceReview.create).not.toHaveBeenCalled();
  });

  test('stores the review tied to the order and its verification state', async () => {
    mockState.user = { _id: 'user-1', username: 'buyerone', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({
      orderNumber: 'MLC-261112-TESTORDER', status: 'processing', escrowVerified: true,
    }));
    const created = reviewDoc({ rating: 4, comment: 'Good coffee' });
    MarketplaceReview.create.mockResolvedValue(created);
    MarketplaceReview.aggregate.mockResolvedValue([{ _id: 4, count: 1 }]);

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${LISTING}/reviews`)
      .send({ rating: 4, comment: 'Good coffee' });

    expect(res.status).toBe(201);
    expect(MarketplaceReview.create).toHaveBeenCalledWith({
      listingId: LISTING,
      orderNumber: 'MLC-261112-TESTORDER',
      reviewerUserId: 'user-1',
      reviewerName: 'buyerone',
      rating: 4,
      comment: 'Good coffee',
      verifiedPurchase: true,
    });
    expect(res.body.review).toMatchObject({ rating: 4, mine: true });
    expect(res.body.summary.average).toBe(4);
  });

  test('marks the review unverified when the backing order was never checked against escrow', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({
      orderNumber: 'MLC-261112-TESTORDER', status: 'processing', escrowVerified: false, releaseTxHash: '',
    }));
    MarketplaceReview.create.mockResolvedValue(reviewDoc({ verifiedPurchase: false }));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${LISTING}/reviews`)
      .send({ rating: 3, comment: '' });

    expect(res.status).toBe(201);
    expect(MarketplaceReview.create.mock.calls[0][0].verifiedPurchase).toBe(false);
    expect(res.body.review.verifiedPurchase).toBe(false);
  });

  test('one account gets one review per listing', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    MarketplaceOrder.findOne.mockReturnValue(chain({ orderNumber: 'MLC-261112-TESTORDER' }));
    MarketplaceReview.findOne.mockReturnValue(chain(reviewDoc()));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${LISTING}/reviews`)
      .send({ rating: 5, comment: 'Second try' });

    expect(res.status).toBe(409);
    expect(MarketplaceReview.create).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/marketplace/catalog/:listingId/reviews/:reviewId', () => {
  test('edits only the author\'s own review', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    const review = reviewDoc({ rating: 5, comment: 'Old' });
    MarketplaceReview.findOne.mockResolvedValue(review);
    MarketplaceReview.aggregate.mockResolvedValue([{ _id: 3, count: 1 }]);

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${LISTING}/reviews/review-1`)
      .send({ rating: 3, comment: 'Updated' });

    expect(res.status).toBe(200);
    expect(review.rating).toBe(3);
    expect(review.comment).toBe('Updated');
    expect(review.save).toHaveBeenCalled();
    expect(res.body.review).toMatchObject({ rating: 3, comment: 'Updated' });
  });

  test('refuses an edit from another account', async () => {
    mockState.user = { _id: 'user-2', name: 'Someone Else' };
    MarketplaceReview.findOne.mockResolvedValue(reviewDoc());

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${LISTING}/reviews/review-1`)
      .send({ rating: 1 });

    expect(res.status).toBe(403);
  });

  test('rejects an invalid rating on edit', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${LISTING}/reviews/review-1`)
      .send({ rating: 9 });

    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/marketplace/catalog/:listingId/reviews/:reviewId', () => {
  test('the author can remove their own review', async () => {
    mockState.user = { _id: 'user-1', name: 'Buyer One' };
    const review = reviewDoc();
    MarketplaceReview.findOne.mockResolvedValue(review);

    const res = await request(buildApp())
      .delete(`/api/marketplace/catalog/${LISTING}/reviews/review-1`);

    expect(res.status).toBe(200);
    expect(review.deleteOne).toHaveBeenCalled();
  });

  test('a marketplace admin can moderate any review', async () => {
    mockState.user = { _id: 'admin-1', role: 'admin', adminCategory: 'marketplace' };
    const review = reviewDoc();
    MarketplaceReview.findOne.mockResolvedValue(review);

    const res = await request(buildApp())
      .delete(`/api/marketplace/catalog/${LISTING}/reviews/review-1`);

    expect(res.status).toBe(200);
    expect(review.deleteOne).toHaveBeenCalled();
  });

  test('another account cannot delete a review', async () => {
    mockState.user = { _id: 'user-2', name: 'Someone Else' };
    const review = reviewDoc();
    MarketplaceReview.findOne.mockResolvedValue(review);

    const res = await request(buildApp())
      .delete(`/api/marketplace/catalog/${LISTING}/reviews/review-1`);

    expect(res.status).toBe(403);
    expect(review.deleteOne).not.toHaveBeenCalled();
  });

  test('a mining admin cannot moderate marketplace reviews', async () => {
    mockState.user = { _id: 'admin-2', role: 'admin', adminCategory: 'mining' };
    MarketplaceReview.findOne.mockResolvedValue(reviewDoc());

    const res = await request(buildApp())
      .delete(`/api/marketplace/catalog/${LISTING}/reviews/review-1`);

    expect(res.status).toBe(403);
  });
});
