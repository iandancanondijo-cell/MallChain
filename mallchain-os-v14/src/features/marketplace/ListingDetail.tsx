/**
 * The buyer's full product view — every field the catalog stores for one
 * listing, and nothing it does not.
 *
 * This replaced a modal that showed a 40pt emoji, the description, and four
 * rows. The rest of the record (photographs, listing id, sku, brand,
 * condition, tags, spec sheet, when it was posted, the shop it came from, the
 * seller's own profile) existed in the API response and was thrown away, which
 * is the same failure as a missing field: data the platform has and a user
 * cannot see is data that does not exist as far as they are concerned.
 *
 * The honesty rule that runs through it: a field the seller left out renders
 * as "Not stated", never as a plausible default and never as a blank row that
 * looks like a bug. A rating is shown only when real buyer reviews exist — the
 * backend computes it from the reviews collection and omits it otherwise, so
 * the storefront never invents a star.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Modal } from '../../components/ui';
import { MediaGallery, FALLBACK_GLYPH } from './ProductMedia';
import { resolveAssetUrl } from '../../services/assets';
import {
  formatMarketplaceToken, marketplaceCatalog,
  type ChainAnchor, type ListingReview, type ReviewSummary, type ReviewsViewer,
} from '../../services/marketplaceCatalog';
import {
  SERVICE_LOCATION_LABELS, SERVICE_RECURRENCE_LABELS, SERVICE_SCHEDULING_LABELS,
  durationLabel, leadTimeLabel, unitLabel,
} from './serviceTerms';
import type { Product } from './Marketplace';

const CATEGORY_LABELS: Record<string, string> = {
  food: 'Food', fashion: 'Fashion', home: 'Home', tech: 'Tech',
  agriculture: 'Agriculture', health: 'Health', services: 'Services', other: 'Other',
};

const CONDITION_LABELS: Record<string, string> = {
  new: 'New', open_box: 'Open box', used: 'Used', refurbished: 'Refurbished', for_parts: 'For parts',
};

/**
 * What a listing's chain half means, in the buyer's words.
 *
 * Four states rather than a tick, because the difference between them is the
 * difference between "this code proves the page I am reading" and "somebody
 * typed a code in". `hash_matches` is computed server-side from the one
 * canonical hash definition; the client never re-derives it.
 *
 * Lives here because both the card badge and this detail view state the same
 * verdict about the same field, and a listing that reads "verified" on the card
 * and "not confirmed" when opened is worse than either one alone.
 */
export function chainStateOf(chain?: ChainAnchor): { text: string; code: string; tone: 'green' | 'amber' | 'muted' } {
  if (!chain || !chain.listing_id && !chain.sku) {
    return { text: 'No chain code yet', code: '', tone: 'muted' };
  }
  const code = chain.sku || chain.listing_id;
  if (chain.state === 'retired') return { text: 'Chain code kept, listing withdrawn from the registry', code, tone: 'amber' };
  if (chain.state !== 'active') return { text: 'Chain code not confirmed on a node yet', code, tone: 'muted' };
  if (!chain.hash_matches) {
    return { text: 'Chain code issued, then this listing was edited — the anchor no longer proves it', code, tone: 'amber' };
  }
  return { text: 'Chain code verified against this listing', code, tone: 'green' };
}

/**
 * A field the seller may not have filled in.
 *
 * "Not stated" is rendered, not inferred: the API sends '' for these rather
 * than a plausible default, so the only honest two outcomes are the seller's
 * own value or an explicit acknowledgement that there is none.
 */
function Field({ value, mono, children }: { value: string | undefined | null; mono?: boolean; children?: ReactNode }) {
  if (!value) return <span className="tiny muted">Not stated</span>;
  if (mono) return <span className="mono" style={{ fontSize: 12 }}>{children ?? value}</span>;
  return <>{children ?? value}</>;
}

function date(value?: string | null): string {
  if (!value) return 'Not stated';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'Not stated' : d.toLocaleString();
}

function starText(value: number): string {
  const clamped = Math.max(0, Math.min(5, Math.round(value)));
  return '★'.repeat(clamped) + '☆'.repeat(5 - clamped);
}

function StarPicker({ value, onChange, disabled }: {
  value: number;
  onChange: (n: number) => void;
  disabled?: boolean;
}) {
  return (
    <span className="row" style={{ gap: 2 }} role="group" aria-label="Star rating">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className="btn btn-ghost btn-sm"
          aria-label={`${n} star${n === 1 ? '' : 's'}`}
          aria-pressed={value === n}
          disabled={disabled}
          onClick={() => onChange(n)}
          style={{ padding: '0 4px', color: n <= value ? 'var(--gold)' : undefined }}
        >{n <= value ? '★' : '☆'}</button>
      ))}
    </span>
  );
}

/**
 * Reviews for one listing: public reading, posting only for a signed-in buyer
 * with an order for it, and editing/deleting only for the author. The server
 * owns all of those rules; this view mirrors the viewer state it was given
 * instead of guessing from local cart contents, which are not proof of an order.
 */
function ReviewsSection({ listingId }: { listingId: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [reviews, setReviews] = useState<ListingReview[]>([]);
  const [summary, setSummary] = useState<ReviewSummary | null>(null);
  const [viewer, setViewer] = useState<ReviewsViewer | null>(null);
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editRating, setEditRating] = useState(0);
  const [editComment, setEditComment] = useState('');

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    setError('');
    setEditingId('');
    setFormError('');
    marketplaceCatalog.listReviews(listingId).then((res) => {
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setError(res.error || 'Could not load reviews.');
        setState('error');
        return;
      }
      setReviews(res.data.reviews || []);
      setSummary(res.data.summary || null);
      setViewer(res.data.viewer || null);
      setState('ready');
    });
    return () => { cancelled = true; };
  }, [listingId]);

  async function submitReview() {
    if (rating < 1) {
      setFormError('Pick a star rating first.');
      return;
    }
    setBusy(true);
    setFormError('');
    const res = await marketplaceCatalog.submitReview(listingId, { rating, comment });
    setBusy(false);
    if (!res.ok || !res.data) {
      setFormError(res.error || 'Could not save your review.');
      return;
    }
    const review = res.data.review;
    setReviews((prev) => [review, ...prev.filter((r) => r.id !== review.id)]);
    setSummary(res.data.summary);
    setViewer((prev) => ({
      signedIn: prev?.signedIn ?? true,
      hasPurchased: prev?.hasPurchased ?? true,
      canReview: false,
      myReview: review,
    }));
    setRating(0);
    setComment('');
  }

  async function saveEdit(reviewId: string) {
    if (editRating < 1) {
      setFormError('Pick a star rating first.');
      return;
    }
    setBusy(true);
    setFormError('');
    const res = await marketplaceCatalog.updateReview(listingId, reviewId, {
      rating: editRating,
      comment: editComment,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      setFormError(res.error || 'Could not update your review.');
      return;
    }
    const updated = res.data.review;
    setReviews((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    setSummary(res.data.summary);
    setViewer((prev) => (prev ? { ...prev, myReview: updated } : prev));
    setEditingId('');
  }

  async function removeReview(reviewId: string) {
    setBusy(true);
    setFormError('');
    const res = await marketplaceCatalog.deleteReview(listingId, reviewId);
    setBusy(false);
    if (!res.ok || !res.data) {
      setFormError(res.error || 'Could not delete the review.');
      return;
    }
    setReviews((prev) => prev.filter((r) => r.id !== reviewId));
    setSummary(res.data.summary);
    setViewer((prev) => (prev
      ? { ...prev, canReview: prev.hasPurchased, myReview: null }
      : prev));
    if (editingId === reviewId) setEditingId('');
  }

  function beginEdit(review: ListingReview) {
    setEditingId(review.id);
    setEditRating(review.rating);
    setEditComment(review.comment || '');
    setFormError('');
  }

  const count = summary?.count ?? 0;
  const average = summary?.average ?? null;
  const myReview = viewer?.myReview ?? null;
  const displayReviews = myReview && !reviews.some((r) => r.id === myReview.id)
    ? [myReview, ...reviews]
    : reviews;

  return (
    <>
      <div style={{ fontWeight: 800, margin: '14px 0 6px' }}>Reviews</div>
      {state === 'loading' && <div className="tiny muted">Loading reviews…</div>}
      {state === 'error' && (
        <div className="tiny muted">Reviews could not be loaded: {error}</div>
      )}
      {state === 'ready' && (
        <>
          {count > 0 && average !== null ? (
            <div className="row" style={{ gap: 14, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
              <div>
                <b className="gold">★ {average.toFixed(1)}</b>{' '}
                <span className="tiny muted">from {count} review{count === 1 ? '' : 's'}</span>
              </div>
              <div className="tiny muted">
                {[5, 4, 3, 2, 1].map((n) => `${n}★ ${summary?.distribution?.[String(n)] ?? 0}`).join(' · ')}
              </div>
            </div>
          ) : (
            <div className="tiny muted" style={{ marginBottom: 8 }}>No reviews yet.</div>
          )}

          {displayReviews.length > 0 && (
            <table className="tbl">
              <tbody>
                {displayReviews.map((r) => (
                  <tr key={r.id}>
                    <td className="muted" style={{ whiteSpace: 'nowrap', verticalAlign: 'top' }}>
                      <b>{r.reviewerName || 'Buyer'}</b>
                      {r.mine && <span className="chip" style={{ marginLeft: 6 }}>You</span>}
                      <div className="tiny muted">{date(r.createdAt)}</div>
                    </td>
                    <td>
                      {r.mine && editingId === r.id ? (
                        <div>
                          <StarPicker value={editRating} onChange={setEditRating} disabled={busy} />
                          <textarea
                            aria-label="Edit review comment"
                            value={editComment}
                            maxLength={1000}
                            rows={2}
                            disabled={busy}
                            onChange={(e) => setEditComment(e.target.value)}
                            style={{ width: '100%', marginTop: 6 }}
                          />
                          {formError && <div className="tiny" style={{ color: '#c0392b', marginTop: 4 }}>{formError}</div>}
                          <div className="row" style={{ gap: 6, marginTop: 6 }}>
                            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => saveEdit(r.id)}>
                              {busy ? 'Saving…' : 'Save review'}
                            </button>
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              onClick={() => { setEditingId(''); setFormError(''); }}
                            >Cancel</button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div>
                            <span aria-label={`${r.rating} out of 5 stars`}>{starText(r.rating)}</span>
                            {r.verifiedPurchase
                              ? <span className="chip green" style={{ marginLeft: 8 }}>Verified purchase</span>
                              : <span className="chip" style={{ marginLeft: 8 }}>Purchase not verified</span>}
                          </div>
                          {r.comment
                            ? <div style={{ marginTop: 4 }}>{r.comment}</div>
                            : <div className="tiny muted" style={{ marginTop: 4 }}>No comment.</div>}
                          {r.mine && (
                            <div className="row" style={{ gap: 6, marginTop: 6 }}>
                              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => beginEdit(r)}>
                                Edit your review
                              </button>
                              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => removeReview(r.id)}>
                                Delete review
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {viewer?.canReview && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>Leave a review</div>
              <StarPicker value={rating} onChange={setRating} disabled={busy} />
              <textarea
                aria-label="Review comment"
                placeholder="What was buying or booking this like?"
                value={comment}
                maxLength={1000}
                rows={3}
                disabled={busy}
                onChange={(e) => setComment(e.target.value)}
                style={{ width: '100%', marginTop: 6 }}
              />
              {formError && editingId === '' && (
                <div className="tiny" style={{ color: '#c0392b', marginTop: 4 }}>{formError}</div>
              )}
              <button
                className="btn btn-primary btn-sm"
                style={{ marginTop: 6 }}
                disabled={busy}
                onClick={submitReview}
              >{busy ? 'Saving…' : 'Post review'}</button>
            </div>
          )}
          {viewer && !viewer.signedIn && (
            <div className="tiny muted" style={{ marginTop: 8 }}>
              Sign in after buying this listing to leave a review.
            </div>
          )}
          {viewer?.signedIn && !viewer.hasPurchased && (
            <div className="tiny muted" style={{ marginTop: 8 }}>
              Only buyers with an order for this listing can review it.
            </div>
          )}
        </>
      )}
    </>
  );
}

export default function ListingDetail({
  product, tokenUnit, inCart, onClose, onAddToCart, onVisitShop,
}: {
  product: Product;
  tokenUnit: string;
  inCart: boolean;
  onClose: () => void;
  onAddToCart: () => void;
  /** Open the seller's shop page; omitted when the caller cannot browse. */
  onVisitShop?: (sellerAddress: string) => void;
}) {
  const shop = product.shop ?? null;
  const sellerProfile = product.sellerProfile ?? null;
  const avatar = resolveAssetUrl(sellerProfile?.avatarUrl);
  const shopLogo = resolveAssetUrl(shop?.logoUrl);
  const media = product.media ?? [];
  const attributes = product.attributes ?? [];
  const tags = product.tags ?? [];
  // A row created before kinds existed is a product, which is also the server's
  // own default for one, so the view and the API agree on what is unknown.
  const kind = product.kind ?? 'product';
  const isService = kind === 'service';
  const svc = isService ? product.service ?? null : null;
  const chain = chainStateOf(product.chain);
  // Mirrors what checkout does (Marketplace.tsx:1006-1019): an order is bound to
  // a listing code, and so gated on a recorded delivery, only when the chain
  // holds a confirmed code for this listing.
  const anchored = product.chain?.state === 'active' && !!product.chain?.listing_id;

  return (
    <Modal title={`${isService ? '🔧' : '📦'} ${product.name}`} onClose={onClose} wide>
      <MediaGallery media={media} glyph={product.img} name={product.name} />

      {product.description
        ? <p className="muted mb" style={{ marginTop: 0 }}>{product.description}</p>
        : <p className="tiny muted mb" style={{ marginTop: 0 }}>The seller added no description.</p>}

      <table className="tbl">
        <tbody>
          <tr><td className="muted">Listing id</td>
            <td>
              <span className="mono" style={{ fontSize: 12 }}>{product.id}</span>
              <span className="tiny muted"> — what an order and its escrow record point back to</span>
            </td>
          </tr>
          <tr><td className="muted">Being sold</td>
            <td>
              {isService
                ? <>A service{svc?.label ? <> — {svc.glyph ? `${svc.glyph} ` : ''}{svc.label}</> : ''}</>
                : 'A product'}
              <span className="tiny muted"> — {isService ? 'work the seller performs' : 'a thing the seller hands over'}</span>
            </td>
          </tr>
          <tr><td className="muted">Price</td>
            <td>
              <b className="gold">{formatMarketplaceToken(product.price, tokenUnit)}</b>{' '}
              <span className="tiny muted">
                {isService ? unitLabel(svc?.unit ?? 'fixed') : 'per unit'}; checkout escrows this amount
              </span>
            </td>
          </tr>
          <tr><td className="muted">{isService ? 'How many can be booked' : 'Quantity available'}</td>
            <td>{typeof product.quantity === 'number' ? product.quantity : 'Not stated'}</td>
          </tr>
          <tr><td className="muted">Category</td><td>{CATEGORY_LABELS[product.cat] ?? product.cat}</td></tr>
          {isService ? (
            <>
              {/* A service cannot carry these two: the API refuses a brand or a
                  condition on a service listing rather than dropping them, so the
                  view says the same thing the server would. */}
              <tr><td className="muted">Condition / brand</td>
                <td><span className="tiny muted">Not part of a service listing</span></td>
              </tr>
            </>
          ) : (
            <>
              <tr><td className="muted">Condition</td>
                <td><Field value={product.condition}>{CONDITION_LABELS[product.condition ?? ''] ?? product.condition}</Field></td>
              </tr>
              <tr><td className="muted">Brand</td><td><Field value={product.brand} /></td></tr>
            </>
          )}
          <tr><td className="muted">Seller's own code</td><td><Field value={product.sku} mono /></td></tr>
          <tr><td className="muted">Images</td>
            <td>{media.length ? `${media.length} uploaded by the seller` : `Icon only (${product.img || FALLBACK_GLYPH})`}</td>
          </tr>
          <tr><td className="muted">Tags</td>
            <td>
              {tags.length
                ? <span className="pm-tags">{tags.map((t) => <span key={t} className="chip">{t}</span>)}</span>
                : <span className="tiny muted">Not stated</span>}
            </td>
          </tr>
          <tr><td className="muted">Listed</td><td>{date(product.createdAt)}</td></tr>
          <tr><td className="muted">Last edited</td><td>{date(product.updatedAt)}</td></tr>
          {product.status && product.status !== 'active' && (
            <tr><td className="muted">Status</td><td>{product.status === 'paused' ? 'Paused by the seller — not in the catalog' : 'Removed'}</td></tr>
          )}
          <tr><td className="muted">Payment</td>
            <td>
              {/* Only an anchored purchase carries a listing code into its escrow,
                  and the chain only refuses a payout until a delivery is recorded
                  when that code is present (x/marketplace CreateEscrow:
                  requireFulfillment defaults to whether listingId is set). Saying
                  "the chain withholds it" for an unregistered listing would be a
                  promise the node does not keep. */}
              <span className="chip">{anchored
                ? <>🔒 Releases once the seller records the {isService ? 'job as done' : 'delivery'}</>
                : '🔒 Held in escrow until you confirm the order'}</span>
              <div className="tiny muted">
                {anchored
                  ? <>Checkout moves the price on-chain into escrow, not to the seller, and binds the order to this listing's chain code. The seller {isService ? 'records the job as completed' : 'records the delivery'}; the chain pays them when you confirm it, or by itself once your confirmation window passes without a dispute. Until that record exists, the chain refuses to pay out. An order that mixes several listings cannot bind to one code, so it keeps the manual release.</>
                  : <>Checkout moves the price on-chain into escrow, not to the seller, and you release it once the order arrives — or the seller refunds it. This listing has no chain code yet, so nothing gates the payout on a recorded delivery; registering it does.</>}
                {' '}A dispute stops the payout and holds the funds.
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      {isService && (
        <>
          <div style={{ fontWeight: 800, margin: '14px 0 6px' }}>The job</div>
          {svc ? (
            <table className="tbl">
              <tbody>
                <tr><td className="muted">What it is</td>
                  <td>{svc.glyph ? `${svc.glyph} ` : ''}{svc.label || svc.type}
                    {svc.type && svc.label && svc.label.toLowerCase() !== svc.type
                      ? <span className="tiny muted"> — listed as “{svc.type}”</span> : null}
                  </td>
                </tr>
                <tr><td className="muted">Price covers</td><td>{unitLabel(svc.unit)}</td></tr>
                <tr><td className="muted">Typical duration</td><td>{durationLabel(svc.durationMinutes)}</td></tr>
                <tr><td className="muted">How it starts</td>
                  <td>{SERVICE_SCHEDULING_LABELS[svc.scheduling] ?? svc.scheduling}</td>
                </tr>
                <tr><td className="muted">Where the work happens</td>
                  <td>{SERVICE_LOCATION_LABELS[svc.location] ?? svc.location}</td>
                </tr>
                <tr><td className="muted">How often</td>
                  <td>{SERVICE_RECURRENCE_LABELS[svc.recurrence] ?? svc.recurrence}</td>
                </tr>
                <tr><td className="muted">Booking notice</td><td>{leadTimeLabel(svc.leadTimeHours)}</td></tr>
                <tr><td className="muted">Where they work</td><td><Field value={svc.area} /></td></tr>
                <tr><td className="muted">What you get</td>
                  <td>
                    {svc.deliverables?.length
                      ? <ul style={{ margin: 0, paddingLeft: 18 }}>{svc.deliverables.map((d, i) => <li key={`${d}-${i}`}>{d}</li>)}</ul>
                      : <span className="tiny muted">The seller did not list what the price includes</span>}
                  </td>
                </tr>
                <tr><td className="muted">Set by</td>
                  <td><span className="tiny muted">the seller — {svc.glyph ? 'the job matches a catalogue entry' : 'a job name this catalogue has no entry for'}</span></td>
                </tr>
              </tbody>
            </table>
          ) : (
            <div className="tiny muted">
              This listing is marked as a service but carries no job terms, so there is nothing to show here —
              the seller can add them by editing the listing.
            </div>
          )}
        </>
      )}

      <div style={{ fontWeight: 800, margin: '14px 0 6px' }}>Chain codes</div>
      <table className="tbl">
        <tbody>
          <tr><td className="muted">Listing code</td>
            <td>
              {product.chain?.listing_id
                ? <span className="mono" style={{ fontSize: 12 }}>{product.chain.listing_id}</span>
                : <span className="tiny muted">Not minted yet</span>}
              <span className="tiny muted"> — issued by the chain, unique across Mallchain</span>
            </td>
          </tr>
          <tr><td className="muted">{isService ? 'Service code' : 'Product code'}</td>
            <td>
              {product.chain?.sku
                ? <span className="mono" style={{ fontSize: 12 }}>{product.chain.sku}</span>
                : <span className="tiny muted">Not minted yet</span>}
              <span className="tiny muted"> — the same code an order is bound to on-chain</span>
            </td>
          </tr>
          <tr><td className="muted">Registry</td>
            <td>
              <span className={'chip' + (chain.tone === 'green' ? ' green' : chain.tone === 'amber' ? ' gold' : '')}>{chain.text}</span>
            </td>
          </tr>
          <tr><td className="muted">Registered in</td>
            <td>
              {product.chain?.register_tx
                ? <span className="mono" style={{ fontSize: 12 }}>{product.chain.register_tx.slice(0, 24)}…</span>
                : <span className="tiny muted">No transaction — the seller has not signed the listing to the chain</span>}
            </td>
          </tr>
          <tr><td className="muted">Checked on a node</td>
            <td>{product.chain?.verified_at ? date(new Date(product.chain.verified_at * 1000).toISOString()) : 'Not stated'}</td>
          </tr>
        </tbody>
      </table>

      {attributes.length > 0 && (
        <>
          <div style={{ fontWeight: 800, margin: '14px 0 6px' }}>{isService ? 'Job details' : 'Product details'}</div>
          <table className="tbl">
            <tbody>
              {attributes.map((a, i) => (
                <tr key={`${a.name}-${i}`}><td className="muted">{a.name}</td><td>{a.value}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <ReviewsSection listingId={product.id} />

      <div style={{ fontWeight: 800, margin: '14px 0 6px' }}>Who you are buying from</div>
      <table className="tbl">
        <tbody>
          <tr>
            <td className="muted">Shop</td>
            <td>
              <span className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {shopLogo ? (
                  <img className="pm-img pm-img-round" src={shopLogo.url} alt="" width={26} height={26} />
                ) : shop ? (
                  <span className="pm-glyph pm-img-round" style={{ width: 26, height: 26, fontSize: 12 }} role="img" aria-label="No shop logo">🏪</span>
                ) : null}
                <span>
                  {shop?.shopName
                    || product.seller
                    || <span className="muted">This seller has not named a shop</span>}
                  {shop?.tagline ? <span className="tiny muted"> — {shop.tagline}</span> : null}
                </span>
                {shop?.location && <span className="tiny muted">· {shop.location}</span>}
              </span>
            </td>
          </tr>
          <tr>
            <td className="muted">Seller</td>
            <td>
              {sellerProfile ? (
                <span className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  {avatar
                    ? <img className="pm-img pm-img-round" src={avatar.url} alt="" width={22} height={22} />
                    : <span className="pm-glyph pm-img-round" style={{ width: 22, height: 22, fontSize: 10 }} role="img" aria-label="No profile picture">👤</span>}
                  {sellerProfile.displayName || 'Account with no display name'}
                </span>
              ) : (
                <span className="tiny muted">
                  This seller keeps their account profile private. Their shop and payout address below are still public,
                  because a listing has to say who it pays to.
                </span>
              )}
            </td>
          </tr>
          <tr><td className="muted">Pays escrow to</td><td className="mono" style={{ fontSize: 12 }}>{product.sellerAddress}</td></tr>
        </tbody>
      </table>

      <div className="tiny muted" style={{ marginTop: 8 }}>
        {media.length
          ? `${media.length} image(s) as the seller uploaded them. This is the listing exactly as it is stored — what they left out is shown as "Not stated".`
          : 'The seller listed this with an icon rather than photographs.'}
      </div>

      <div className="modal-actions">
        {onVisitShop && (
          <button className="btn btn-ghost" onClick={() => onVisitShop(product.sellerAddress)}>🏪 Visit this shop</button>
        )}
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
        <button className="btn btn-primary" disabled={inCart} onClick={onAddToCart}>
          {inCart ? 'In cart' : isService ? 'Book this job' : 'Add to cart'}
        </button>
      </div>
    </Modal>
  );
}

/** A card's one-line "by …" — shop name first, then the seller name, then the
 *  address, because that is the order of how much a buyer can trust each. */
export function sellerLine(product: Product): string {
  const name = product.shop?.shopName || product.seller || product.sellerProfile?.displayName || '';
  if (name) return `by ${name}`;
  const addr = product.sellerAddress || '';
  return addr.length >= 16 ? `by ${addr.slice(0, 10)}…${addr.slice(-5)}` : 'by an unnamed seller';
}

/** Small badge row for a card: what the product record says without opening it. */
export function CardFacts({ product }: { product: Product }) {
  const isService = (product.kind ?? 'product') === 'service';
  const svc = isService ? product.service ?? null : null;
  const facts = isService
    ? [
      // A job card's most useful line is what the price is quoted against and
      // how long it takes — brand, condition and SKU are product facts the
      // listing cannot carry.
      svc?.label || svc?.type ? `Job: ${svc.label || svc.type}` : '',
      svc?.unit ? unitLabel(svc.unit) : '',
      svc?.durationMinutes ? durationLabel(svc.durationMinutes) : '',
      product.sku ? `Ref ${product.sku}` : '',
    ]
    : [
      product.brand,
      product.condition ? (CONDITION_LABELS[product.condition] ?? product.condition).toLowerCase() : '',
      product.sku ? `SKU ${product.sku}` : '',
    ];
  const shown = facts.filter(Boolean) as string[];
  if (!shown.length) return null;
  return <div className="cr" style={{ marginTop: 2 }}>{shown.join(' · ')}</div>;
}
