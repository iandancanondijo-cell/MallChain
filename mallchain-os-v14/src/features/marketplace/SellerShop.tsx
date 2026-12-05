/**
 * A seller's public shop page — what `GET /api/marketplace/catalog/store/:address`
 * is for, and the read that was missing from the storefront entirely.
 *
 * Before this, "who is selling this" had one answer in the UI: the seller
 * string on a card, which came from whatever name was on the listing when it
 * was posted. The shop (name, tagline, description, logo, banner, location,
 * contact handle) and the seller's account identity existed server-side and
 * reached no page. This renders both exactly as the API returns them, and
 * shows nothing where the seller wrote nothing — the server sends '' rather
 * than a plausible default, so a blank field here means the same thing there.
 *
 * The address is the shop's identity: escrow pays to it, and it is already
 * public in every confirmed MsgCreateEscrow on the chain. What is NOT shown is
 * deliberately not fetched: no email, no phone, no KYC state, no balance. When
 * a seller has hidden their profile (privacy.profileVisibility, the same switch
 * routes/identity.js honours) the server sends `seller: null`, and this page
 * still shows their shop — hiding a profile was never a request to hide a
 * storefront.
 */
import { useEffect, useState } from 'react';
import { Modal } from '../../components/ui';
import { ListingImage } from './ProductMedia';
import { resolveAssetUrl } from '../../services/assets';
import { marketplaceCatalog, formatMarketplaceToken, type CatalogListing, type ShopPageResponse } from '../../services/marketplaceCatalog';

export default function SellerShop({
  address, page = 1, onClose, onOpenListing,
}: {
  address: string;
  page?: number;
  onClose: () => void;
  onOpenListing: (listing: CatalogListing) => void;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = useState('');
  const [data, setData] = useState<ShopPageResponse | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState('loading');
    marketplaceCatalog.shopPage(address, { page, limit: 24 }).then((r) => {
      if (!alive) return;
      if (!r.ok || !r.data) {
        setState('failed');
        setError(r.error || 'This shop could not be loaded');
        return;
      }
      setData(r.data);
      setState('ready');
    });
    return () => { alive = false; };
  }, [address, page, attempt]);

  const shop = data?.shop ?? null;
  const seller = data?.seller ?? null;
  const banner = resolveAssetUrl(shop?.bannerUrl);
  const logo = resolveAssetUrl(shop?.logoUrl);
  const avatar = resolveAssetUrl(seller?.avatarUrl);

  return (
    <Modal title={shop?.shopName || 'Seller shop'} onClose={onClose} wide>
      {state === 'loading' && <div className="muted mb">Loading this shop…</div>}
      {state === 'failed' && (
        <>
          <div className="muted mb">{error}</div>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={onClose}>Close</button>
            <button className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </div>
        </>
      )}
      {state === 'ready' && data && (
        <>
          {banner && <div className="pm-shop-banner"><img src={banner.url} alt="" /></div>}
          <div className="pm-shop-head">
            {logo ? (
              <img className="pm-img pm-img-round" src={logo.url} alt="" width={56} height={56} />
            ) : (
              <span className="pm-glyph pm-img-round" style={{ width: 56, height: 56, fontSize: 24 }} role="img" aria-label="No shop logo">🏪</span>
            )}
            <div className="grow">
              <div style={{ fontWeight: 800, fontSize: 15 }}>{shop?.shopName || 'Shop without a name'}</div>
              {shop?.tagline ? <div className="muted" style={{ fontSize: 12.5 }}>{shop.tagline}</div> : null}
              <div className="tiny muted pm-shop-meta" style={{ marginTop: 4 }}>
                <span>{shop ? 'Shop page' : "No shop page filled in yet — these are this seller's live listings."}</span>
                {shop?.location ? <span className="pm-meta-item">{shop.location}</span> : null}
                {shop?.contactHandle ? <span className="pm-meta-item">{shop.contactHandle}</span> : null}
              </div>
            </div>
          </div>

          {shop?.description && <p className="muted mb" style={{ marginTop: 0 }}>{shop.description}</p>}

          <table className="tbl">
            <tbody>
              <tr>
                <td className="muted">Seller</td>
                <td>
                  {seller ? (
                    <span className="row" style={{ gap: 8, alignItems: 'center' }}>
                      {avatar
                        ? <img className="pm-img pm-img-round" src={avatar.url} alt="" width={22} height={22} />
                        : <span className="pm-glyph pm-img-round" style={{ width: 22, height: 22, fontSize: 10 }} role="img" aria-label="No profile picture">👤</span>}
                      {seller.displayName || 'Account with no display name'}
                    </span>
                  ) : (
                    <span className="tiny muted">This seller keeps their profile private, so only the shop and the wallet below are shown.</span>
                  )}
                </td>
              </tr>
              <tr>
                <td className="muted">Escrow pays to</td>
                <td className="mono" style={{ fontSize: 12 }}>{data.sellerAddress}</td>
              </tr>
              <tr>
                <td className="muted">Live listings</td>
                <td>{data.pagination.total}{data.pagination.pages > 1 ? ` — page ${data.pagination.page} of ${data.pagination.pages}` : ''}</td>
              </tr>
            </tbody>
          </table>

          {data.listings.length === 0 && (
            <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
              This seller has no item on the shelf right now.
            </div>
          )}
          <div className="c-grid stagger" style={{ marginTop: 12 }}>
            {data.listings.map((l) => (
              <div key={l.id} className="c-card card-hover">
                <div className="c-banner">
                  <ListingImage media={l.media} glyph={l.img} alt={l.name} size={48} />
                  <div>
                    <div className="nm">{l.name}</div>
                    <div className="cr">
                      {l.brand ? `${l.brand} · ` : ''}{l.condition ? `${l.condition.replace('_', ' ')} · ` : ''}
                      <span className="mono" style={{ fontSize: 11 }}>{l.id}</span>
                    </div>
                  </div>
                </div>
                <div className="c-body">
                  <div style={{ fontSize: 17, fontWeight: 800, color: 'var(--gold)' }}>{formatMarketplaceToken(l.price)}</div>
                  <div className="c-foot" style={{ padding: 0, border: 'none' }}>
                    <button className="btn btn-ghost" onClick={() => onOpenListing(l)}>Details</button>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={onClose}>Close</button>
          </div>
        </>
      )}
    </Modal>
  );
}
