/**
 * The seller's own shop: the identity a buyer sees beside every listing.
 *
 * Why this is a document of its own rather than columns copied onto each
 * listing: a shop rename or a new logo has to reach every one of that seller's
 * products at once. The catalog reads join it in by account id
 * (shopsAndSellers in backend/src/routes/marketplaceCatalog.js), so this form
 * edits one record and every card changes.
 *
 * Saving is a replace, not a merge — the form always loads with everything
 * already saved, so a field the seller clears here is cleared on the public
 * page afterwards. That is the only way "remove my logo" can be expressed, and
 * it is why the values below are the server's values verbatim, not defaults.
 */
import { useEffect, useState } from 'react';
import { Modal, toast } from '../../components/ui';
import { SingleImageUploader } from './ProductMedia';
import { marketplaceCatalog, type ShopInput, type ShopRecord } from '../../services/marketplaceCatalog';

const BLANK: ShopInput = {
  shopName: '', tagline: '', description: '', logoUrl: '', bannerUrl: '', location: '', contactHandle: '',
};

function fromShop(shop: ShopRecord): ShopInput {
  return {
    shopName: shop.shopName,
    tagline: shop.tagline,
    description: shop.description,
    logoUrl: shop.logoUrl,
    bannerUrl: shop.bannerUrl,
    location: shop.location,
    contactHandle: shop.contactHandle,
  };
}

export default function ShopForm({ onClose, onSaved }: { onClose: () => void; onSaved?: () => void }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = useState('');
  const [sellerAddress, setSellerAddress] = useState<string | null>(null);
  const [hasShop, setHasShop] = useState(false);
  const [form, setForm] = useState<ShopInput>(BLANK);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState('loading');
    marketplaceCatalog.shop().then((r) => {
      if (!alive) return;
      if (!r.ok || !r.data) {
        setState('failed');
        setError(r.error || 'Your shop could not be loaded');
        return;
      }
      setSellerAddress(r.data.sellerAddress ?? null);
      setHasShop(!!r.data.shop);
      if (r.data.shop) setForm(fromShop(r.data.shop));
      setState('ready');
    });
    return () => { alive = false; };
  }, [attempt]);

  const set = <K extends keyof ShopInput>(key: K, value: ShopInput[K]) => setForm((f) => ({ ...f, [key]: value }));

  const save = async () => {
    if (form.shopName.trim().length < 2) { toast('Your shop needs a name of at least 2 characters'); return; }
    if (!sellerAddress) { toast('Link a wallet to your account first — a shop page is addressed by that wallet'); return; }
    setSaving(true);
    try {
      const r = await marketplaceCatalog.saveShop({ ...form, shopName: form.shopName.trim() });
      if (!r.ok || !r.data?.shop) {
        toast(r.error || 'Could not save your shop', false);
        return;
      }
      setForm(fromShop(r.data.shop));
      setHasShop(true);
      setSellerAddress(r.data.shop.sellerAddress || sellerAddress);
      toast('Shop saved — buyers see it on every listing and on your shop page');
      onSaved?.();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={hasShop ? 'Edit your shop' : 'Open your shop'} onClose={onClose} wide>
      {state === 'loading' && <div className="muted mb">Loading your shop…</div>}
      {state === 'failed' && (
        <div className="muted mb">
          {error}
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </div>
        </div>
      )}
      {state === 'ready' && (
        <>
          <div className="tiny muted mb">
            This is what buyers see beside your products: shop name, tagline, where you are and how to reach you.
            It does not publish your email, phone, KYC status or balance — those are never part of a shop record.
          </div>
          {!sellerAddress && (
            <div className="chip" style={{ color: 'var(--red)', marginBottom: 10 }}>
              Your account has no linked wallet, so a shop cannot be saved yet — escrow pays out to that address.
              Set up and link your wallet first.
            </div>
          )}
          {sellerAddress && (
            <div className="tiny muted" style={{ marginBottom: 10 }}>
              Shop page: <span className="mono">{sellerAddress.slice(0, 14)}…{sellerAddress.slice(-6)}</span>
            </div>
          )}

          <label className="field"><span>Shop name</span>
            <input className="input" maxLength={80} value={form.shopName} onChange={(e) => set('shopName', e.target.value)} placeholder="Safari Beans Co." />
          </label>
          <label className="field"><span>Tagline</span>
            <input className="input" maxLength={140} value={form.tagline} onChange={(e) => set('tagline', e.target.value)} placeholder="Roasted in Nairobi, shipped across Kenya" />
          </label>
          <label className="field"><span>About the shop</span>
            <textarea className="input" rows={4} maxLength={2000} value={form.description} onChange={(e) => set('description', e.target.value)} />
          </label>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: 1, minWidth: 180 }}><span>Location</span>
              <input className="input" maxLength={120} value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="Nairobi, Kenya" />
            </label>
            <label className="field" style={{ flex: 1, minWidth: 180 }}><span>Contact handle</span>
              <input className="input" maxLength={100} value={form.contactHandle} onChange={(e) => set('contactHandle', e.target.value)} placeholder="@safaribeans" />
              <span className="tiny muted">Shown as text on your shop page — not a link, and not your email or phone.</span>
            </label>
          </div>

          <div className="field">
            <span>Shop logo</span>
            <SingleImageUploader
              value={form.logoUrl}
              onChange={(url) => set('logoUrl', url)}
              label="Logo"
              hint="JPG, PNG or WebP, up to 2MB. Square works best."
            />
          </div>
          <div className="field">
            <span>Shop banner</span>
            <SingleImageUploader
              value={form.bannerUrl}
              onChange={(url) => set('bannerUrl', url)}
              label="Banner"
              hint="Wide image across the top of your shop page, up to 2MB."
            />
          </div>

          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={onClose} disabled={saving}>Cancel</button>
            <button className="btn btn-primary" onClick={save} disabled={saving || !sellerAddress}>
              {saving ? 'Saving…' : hasShop ? 'Save shop' : 'Open shop'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
