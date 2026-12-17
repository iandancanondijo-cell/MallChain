/**
 * The listing detail's reviews surface: public read with the real aggregate,
 * write gated on the server's viewer state (order + not already reviewed),
 * edit/delete only on your own review. The service is mocked; the component's
 * rendering and state transitions are real.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ListingDetail from './ListingDetail';
import type { Product } from './Marketplace';
import {
  marketplaceCatalog,
  type ListingReview,
  type ListingReviewsResponse,
  type ReviewSummary,
} from '../../services/marketplaceCatalog';

vi.mock('../../services/marketplaceCatalog', async (importActual) => {
  const actual = await importActual<typeof import('../../services/marketplaceCatalog')>();
  return {
    ...actual,
    marketplaceCatalog: {
      ...actual.marketplaceCatalog,
      listReviews: vi.fn(),
      submitReview: vi.fn(),
      updateReview: vi.fn(),
      deleteReview: vi.fn(),
    },
  };
});

const PRODUCT: Product = {
  id: '6520f00000000000000000aa',
  name: 'Nairobi Roast Coffee — 500g',
  seller: 'Safari Beans Co.',
  sellerAddress: 'mall1sellershareaddressxxxxxxxxxxxxxxxx',
  price: 32.5,
  img: '☕',
  cat: 'food',
};

function summary(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
  return {
    average: null,
    count: 0,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    ...overrides,
  };
}

function review(overrides: Partial<ListingReview> = {}): ListingReview {
  return {
    id: 'review-1',
    listingId: PRODUCT.id,
    reviewerName: 'Wanjiku M.',
    rating: 4,
    comment: 'Arrived quickly and tasted fresh.',
    verifiedPurchase: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    mine: false,
    ...overrides,
  };
}

function response(overrides: Partial<ListingReviewsResponse> = {}): { ok: true; data: ListingReviewsResponse } {
  return {
    ok: true,
    data: {
      ok: true,
      listingId: PRODUCT.id,
      reviews: [],
      summary: summary(),
      pagination: { page: 1, limit: 20, total: 0, pages: 0 },
      viewer: { signedIn: false, hasPurchased: false, canReview: false, myReview: null },
      ...overrides,
    },
  };
}

function renderDetail() {
  return render(
    <ListingDetail
      product={PRODUCT}
      tokenUnit="MALL"
      inCart={false}
      onClose={() => {}}
      onAddToCart={() => {}}
    />
  );
}

describe('ListingDetail reviews', () => {
  beforeEach(() => {
    vi.mocked(marketplaceCatalog.listReviews).mockReset();
    vi.mocked(marketplaceCatalog.submitReview).mockReset();
    vi.mocked(marketplaceCatalog.updateReview).mockReset();
    vi.mocked(marketplaceCatalog.deleteReview).mockReset();
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response() as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a guest sees the average, count and real reviews without a form', async () => {
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response({
      reviews: [
        review(),
        review({ id: 'review-2', reviewerName: 'Otieno K.', rating: 5, comment: 'Best beans in town.', verifiedPurchase: false }),
      ],
      summary: summary({
        average: 4.5,
        count: 2,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
      }),
      pagination: { page: 1, limit: 20, total: 2, pages: 1 },
    }) as never);

    renderDetail();

    expect(await screen.findByText('★ 4.5')).toBeInTheDocument();
    expect(screen.getByText('from 2 reviews')).toBeInTheDocument();
    expect(screen.getByText('Arrived quickly and tasted fresh.')).toBeInTheDocument();
    expect(screen.getByText('Best beans in town.')).toBeInTheDocument();
    expect(screen.getByText('Verified purchase')).toBeInTheDocument();
    expect(screen.getByText('Purchase not verified')).toBeInTheDocument();
    expect(screen.getByText('Sign in after buying this listing to leave a review.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post review' })).toBeNull();
    expect(marketplaceCatalog.listReviews).toHaveBeenCalledWith(PRODUCT.id);
  });

  test('a signed-in non-buyer is told only buyers with an order can review', async () => {
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response({
      viewer: { signedIn: true, hasPurchased: false, canReview: false, myReview: null },
    }) as never);

    renderDetail();

    expect(await screen.findByText('No reviews yet.')).toBeInTheDocument();
    expect(screen.getByText('Only buyers with an order for this listing can review it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post review' })).toBeNull();
  });

  test('a buyer with an order posts a review and sees it in the list', async () => {
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response({
      viewer: { signedIn: true, hasPurchased: true, canReview: true, myReview: null },
    }) as never);
    const created = review({ id: 'review-new', reviewerName: 'Buyer One', rating: 4, comment: 'Great coffee', mine: true });
    vi.mocked(marketplaceCatalog.submitReview).mockResolvedValue({
      ok: true,
      data: {
        review: created,
        summary: summary({ average: 4, count: 1, distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 } }),
      },
    } as never);

    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: '4 stars' }));
    fireEvent.change(screen.getByLabelText('Review comment'), { target: { value: 'Great coffee' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post review' }));

    await waitFor(() => expect(marketplaceCatalog.submitReview).toHaveBeenCalledWith(
      PRODUCT.id,
      { rating: 4, comment: 'Great coffee' }
    ));
    expect(await screen.findByText('Great coffee')).toBeInTheDocument();
    expect(screen.getByText('★ 4.0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit your review' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post review' })).toBeNull();
  });

  test('posting without choosing a star rating is refused locally', async () => {
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response({
      viewer: { signedIn: true, hasPurchased: true, canReview: true, myReview: null },
    }) as never);

    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Post review' }));

    expect(screen.getByText('Pick a star rating first.')).toBeInTheDocument();
    expect(marketplaceCatalog.submitReview).not.toHaveBeenCalled();
  });

  test('the author can edit and then delete their own review', async () => {
    const own = review({ id: 'review-own', reviewerName: 'Buyer One', rating: 4, comment: 'Good', mine: true });
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue(response({
      reviews: [own],
      summary: summary({ average: 4, count: 1, distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 } }),
      pagination: { page: 1, limit: 20, total: 1, pages: 1 },
      viewer: { signedIn: true, hasPurchased: true, canReview: false, myReview: own },
    }) as never);
    const updated = { ...own, rating: 5, comment: 'Even better' };
    vi.mocked(marketplaceCatalog.updateReview).mockResolvedValue({
      ok: true,
      data: { review: updated, summary: summary({ average: 5, count: 1, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } }) },
    } as never);
    vi.mocked(marketplaceCatalog.deleteReview).mockResolvedValue({
      ok: true,
      data: { deleted: true, summary: summary() },
    } as never);

    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit your review' }));
    fireEvent.click(screen.getByRole('button', { name: '5 stars' }));
    fireEvent.change(screen.getByLabelText('Edit review comment'), { target: { value: 'Even better' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save review' }));

    await waitFor(() => expect(marketplaceCatalog.updateReview).toHaveBeenCalledWith(
      PRODUCT.id,
      own.id,
      { rating: 5, comment: 'Even better' }
    ));
    expect(await screen.findByText('Even better')).toBeInTheDocument();
    expect(screen.getByText('★ 5.0')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete review' }));
    await waitFor(() => expect(marketplaceCatalog.deleteReview).toHaveBeenCalledWith(PRODUCT.id, own.id));
    expect(await screen.findByText('No reviews yet.')).toBeInTheDocument();
    expect(screen.queryByText('Even better')).toBeNull();
  });

  test('a reviews outage degrades to a message instead of breaking the listing', async () => {
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue({
      ok: false,
      error: 'Reviews are down',
    } as never);

    renderDetail();

    expect(await screen.findByText(/Reviews could not be loaded: Reviews are down/)).toBeInTheDocument();
    // The rest of the listing is still rendered.
    expect(screen.getByText(/Nairobi Roast Coffee — 500g/)).toBeInTheDocument();
  });
});
