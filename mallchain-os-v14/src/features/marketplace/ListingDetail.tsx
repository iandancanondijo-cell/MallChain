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
 * looks like a bug. `rating` is the exception and stays absent entirely —
 * there is no review model anywhere in the platform, so a star here would be
 * invented.
 */
import type { ReactNode } from 'react';
import { Modal } from '../../components/ui';
import { MediaGallery, FALLBACK_GLYPH } from './ProductMedia';
import { resolveAssetUrl } from '../../services/assets';
import { formatMarketplaceToken, type ChainAnchor } from '../../services/marketplaceCatalog';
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
