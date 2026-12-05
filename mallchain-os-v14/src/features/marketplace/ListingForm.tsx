/**
 * The sell form, and the same form used as an edit form.
 *
 * Both in one component because they are one contract: the server's POST and
 * PATCH take the identical `productFields` (backend/src/routes/marketplaceCatalog.js),
 * so anything a seller can put on a new listing must be editable afterwards.
 * A separate, thinner edit form would mean a listing whose photographs or spec
 * sheet could never be corrected — the exact "part X is not working" shape this
 * pass is closing.
 *
 * Validation here mirrors the schema rather than replacing it: catching a
 * 4-character title client-side saves a round trip, and the server's own
 * refusal text is still what gets shown when the client's rules disagree.
 */
import { useState } from 'react';
import { Modal, toastKind } from '../../components/ui';
import { MediaUploader } from './ProductMedia';
import type {
  CatalogListing, ListingCondition, ListingInput, ListingKind, ServiceTaxonomyEntry, ServiceTaxonomyResponse,
} from '../../services/marketplaceCatalog';
import { marketplaceTokenBaseUnits } from '../../services/marketplaceCatalog';
import {
  FALLBACK_SERVICE_TERMS, durationLabel, leadTimeLabel, slugifyServiceType, unitLabel,
  SERVICE_LOCATION_LABELS, SERVICE_RECURRENCE_LABELS, SERVICE_SCHEDULING_LABELS,
} from './serviceTerms';

const CATEGORY_LABELS: Record<string, string> = {
  food: 'Food', fashion: 'Fashion', home: 'Home', tech: 'Tech',
  agriculture: 'Agriculture', health: 'Health', services: 'Services', other: 'Other',
};

// Same list the API answers with in `conditions`; these are the fallback for a
// form opened before that read came back.
const DEFAULT_CONDITIONS = ['new', 'open_box', 'used', 'refurbished', 'for_parts'];

const CONDITION_LABELS: Record<string, string> = {
  new: 'New', open_box: 'Open box', used: 'Used', refurbished: 'Refurbished', for_parts: 'For parts',
};

/** The form's own shape: everything is a string or a list, because a number
 *  field needs to hold '' while the seller is typing. */
interface Fields {
  kind: ListingKind;
  title: string;
  description: string;
  category: string;
  price: string;
  quantity: string;
  image: string;
  media: string[];
  sku: string;
  brand: string;
  condition: string;
  tags: string;
  attributes: { name: string; value: string }[];
  status: 'active' | 'paused';
  // The job terms, held as text so "leave it out" and "0" stay distinguishable
  // while the seller is writing.
  serviceType: string;
  unit: string;
  durationMinutes: string;
  scheduling: string;
  location: string;
  recurrence: string;
  leadTimeHours: string;
  deliverables: string[];
  area: string;
}

/** The neutral starting point for a job the catalogue has no entry for — the
 *  same defaults serviceDefaults() applies server-side. */
const BLANK_SERVICE = {
  serviceType: '', unit: 'fixed', durationMinutes: '', scheduling: 'by_appointment',
  location: 'onsite', recurrence: 'one_off', leadTimeHours: '', deliverables: [] as string[], area: '',
};

function fromListing(l: CatalogListing | null): Fields {
  return {
    kind: l?.kind ?? 'product',
    title: l?.name ?? '',
    description: l?.description ?? '',
    category: l?.cat ?? 'other',
    price: l ? String(l.price) : '',
    quantity: l ? String(l.quantity ?? 1) : '1',
    image: l?.img ?? '📦',
    media: [...(l?.media ?? [])],
    sku: l?.sku ?? '',
    brand: l?.brand ?? '',
    condition: l?.condition ?? '',
    tags: (l?.tags ?? []).join(', '),
    attributes: (l?.attributes ?? []).map((a) => ({ ...a })),
    status: l?.status === 'paused' ? 'paused' : 'active',
    serviceType: l?.service?.type ?? '',
    unit: l?.service?.unit ?? BLANK_SERVICE.unit,
    durationMinutes: l?.service?.durationMinutes ? String(l.service.durationMinutes) : '',
    scheduling: l?.service?.scheduling ?? BLANK_SERVICE.scheduling,
    location: l?.service?.location ?? BLANK_SERVICE.location,
    recurrence: l?.service?.recurrence ?? BLANK_SERVICE.recurrence,
    leadTimeHours: l?.service?.leadTimeHours ? String(l.service.leadTimeHours) : '',
    deliverables: [...(l?.service?.deliverables ?? [])],
    area: l?.service?.area ?? '',
  };
}

function splitTags(raw: string): string[] {
  const out: string[] = [];
  for (const piece of raw.split(/[,\n]/)) {
    const t = piece.trim().slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 20);
}

/** Whole minutes / whole hours, the units the schema takes; '' means "not said". */
function wholeNumber(raw: string, fallback: number): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && raw.trim() !== '' ? n : fallback;
}

/**
 * Turn what the seller typed into exactly the keys the API accepts.
 *
 * An untouched optional field is sent as its empty value ('' or []) rather
 * than omitted, because PATCH replaces the key that is present — that is how
 * "I cleared the brand" and "I removed a photo" survive a save.
 *
 * The two kinds cannot both be carried: the server refuses a product that
 * sends service terms, and a service that sends a brand or a condition. So the
 * block the listing's own kind forbids is sent empty rather than dropped — an
 * omitted key would leave the old value stored on a listing being converted
 * from goods to a job.
 */
function toInput(f: Fields): ListingInput {
  const isService = f.kind === 'service';
  return {
    kind: f.kind,
    title: f.title.trim(),
    description: f.description.trim(),
    category: f.category as ListingInput['category'],
    price: Number(f.price),
    quantity: Math.max(1, Math.floor(Number(f.quantity) || 1)),
    // A service left without a glyph takes the one its job carries, so the
    // server's defaultGlyphFor() must not be handed a box to overwrite it with.
    image: f.image.trim() || (isService ? '' : '📦'),
    media: f.media,
    sku: f.sku.trim(),
    brand: isService ? '' : f.brand.trim(),
    condition: isService ? '' : (f.condition as ListingCondition),
    tags: splitTags(f.tags),
    attributes: f.attributes
      .map((a) => ({ name: a.name.trim().slice(0, 60), value: a.value.trim().slice(0, 200) }))
      .filter((a) => a.name && a.value),
    service: isService
      ? {
        type: slugifyServiceType(f.serviceType),
        unit: f.unit || BLANK_SERVICE.unit,
        durationMinutes: wholeNumber(f.durationMinutes, 0),
        scheduling: f.scheduling || BLANK_SERVICE.scheduling,
        location: f.location || BLANK_SERVICE.location,
        recurrence: f.recurrence || BLANK_SERVICE.recurrence,
        leadTimeHours: wholeNumber(f.leadTimeHours, 0),
        deliverables: f.deliverables.map((d) => d.trim().slice(0, 120)).filter(Boolean).slice(0, 10),
        area: f.area.trim().slice(0, 120),
      }
      : undefined,
  };
}

function check(f: Fields): string | null {
  if (f.title.trim().length < 3) return 'Give the listing a title (at least 3 characters)';
  if (f.title.trim().length > 120) return 'The title must be 120 characters or fewer';
  const price = Number(f.price);
  if (!Number.isFinite(price) || price <= 0) return 'Enter a price greater than zero';
  if (price > 1e9) return 'Price must be 1,000,000,000 MALL or less';
  if (marketplaceTokenBaseUnits(price) === null) return 'Price must use no more than six decimal places';
  const qty = Math.floor(Number(f.quantity) || 1);
  if (qty < 1 || qty > 9999) return 'Quantity must be between 1 and 9999';
  const attrs = f.attributes.filter((a) => a.name.trim() || a.value.trim());
  const incomplete = attrs.find((a) => !a.name.trim() || !a.value.trim());
  if (incomplete) return 'Each spec-sheet line needs both a name and a value';
  if (f.kind === 'service') {
    // A service with no job name is unfilterable and unanchorable: the chain
    // mints the code's middle segment from this slug.
    if (!slugifyServiceType(f.serviceType)) return 'Say what the job is, e.g. "plumbing" or "tailoring"';
    if (f.durationMinutes.trim() !== '' && (!Number.isInteger(wholeNumber(f.durationMinutes, 0)) || wholeNumber(f.durationMinutes, 0) > 7 * 24 * 60)) {
      return 'Typical duration must be a whole number of minutes up to a week';
    }
    if (f.leadTimeHours.trim() !== '' && wholeNumber(f.leadTimeHours, 0) > 24 * 60) {
      return 'Booking notice must be a whole number of hours up to 1440 (60 days)';
    }
    const blankDeliverable = f.deliverables.find((d) => d.trim() !== '' && d.trim().length > 120);
    if (blankDeliverable) return 'Each deliverable is 120 characters or fewer';
  }
  return null;
}

export default function ListingForm({
  mode, listing, categories, conditions, serviceTaxonomy, saving, onClose, onSubmit,
}: {
  mode: 'create' | 'edit';
  listing: CatalogListing | null;
  categories: string[];
  conditions?: string[];
  /** GET /catalog/service-taxonomy, read by the shelf when a form opens.
   *  Optional: a seller facing a failed read still names their own job, using
   *  the option lists below, which are the same values the API validates. */
  serviceTaxonomy?: ServiceTaxonomyResponse | null;
  saving: boolean;
  onClose: () => void;
  onSubmit: (payload: ListingInput) => void;
}) {
  const [f, setF] = useState<Fields>(() => fromListing(listing));
  const set = <K extends keyof Fields>(key: K, value: Fields[K]) => setF((prev) => ({ ...prev, [key]: value }));
  const conditionList = conditions?.length ? conditions : DEFAULT_CONDITIONS;
  const isService = f.kind === 'service';
  const types = serviceTaxonomy?.types ?? [];
  const terms = {
    units: serviceTaxonomy?.units?.length ? serviceTaxonomy.units : FALLBACK_SERVICE_TERMS.units,
    scheduling: serviceTaxonomy?.scheduling?.length ? serviceTaxonomy.scheduling : FALLBACK_SERVICE_TERMS.scheduling,
    locations: serviceTaxonomy?.locations?.length ? serviceTaxonomy.locations : FALLBACK_SERVICE_TERMS.locations,
    recurrence: serviceTaxonomy?.recurrence?.length ? serviceTaxonomy.recurrence : FALLBACK_SERVICE_TERMS.recurrence,
  };
  const chosenType = types.find((t) => t.slug === slugifyServiceType(f.serviceType)) ?? null;

  /**
   * Move between the two kinds.
   *
   * The half that is being left is cleared rather than kept out of sight: a
   * hidden brand field would either trip the server's kind check or be silently
   * blanked on save, and a seller cannot fix either from a field they cannot see.
   * The icon is the one exception — the glyph a listing starts with is decided by
   * its kind, so the placeholder box is dropped in favour of the job's own.
   */
  const switchKind = (next: ListingKind) => {
    if (next === f.kind) return;
    setF((prev) => (next === 'service'
      ? {
        ...prev, kind: next, brand: '', condition: '',
        image: prev.image === '📦' ? '' : prev.image,
      }
      : {
        ...prev, kind: next,
        ...BLANK_SERVICE,
        image: prev.image || '📦',
      }));
  };

  /**
   * Choosing a catalogue job fills in how that job normally works.
   *
   * Every field below stays editable — the catalogue says a plumbing visit runs
   * 90 minutes, not that this seller's does. The category follows the entry
   * because that is what makes the listing findable on the shelf the job
   * belongs to; the chain's own code segment comes from `type` either way.
   */
  const applyType = (entry: ServiceTaxonomyEntry) => {
    setF((prev) => ({
      ...prev,
      serviceType: entry.slug,
      unit: entry.unit,
      durationMinutes: String(entry.durationMinutes ?? ''),
      scheduling: entry.scheduling,
      location: entry.location,
      recurrence: entry.recurrence,
      category: categories.includes(entry.category) ? entry.category : prev.category,
      image: prev.image || entry.glyph,
    }));
  };

  const submit = () => {
    const problem = check(f);
    if (problem) { toastKind(problem, 'warning'); return; }
    onSubmit({ ...toInput(f), ...(mode === 'edit' ? { status: f.status } : {}) });
  };

  return (
    <Modal
      title={mode === 'edit' ? `Edit listing${f.title ? ` — ${f.title}` : ''}` : 'Sell on Mallchain'}
      onClose={onClose}
      wide
    >
      <div className="tiny muted mb">
        A listing is public and points at your account's wallet address — that is the address a buyer's
        escrow pays out to when they confirm the delivery or the completed job. Prices are in MALL, the chain's
        native coin, with up to six decimal places — exactly what escrow holds. Images and details below are
        stored as you write them: anything you leave out shows buyers as "not stated", never as a guess.
      </div>

      <div className="field">
        <span>What are you selling?</span>
        <div className="row" style={{ gap: 8, marginTop: 6 }}>
          {(['product', 'service'] as ListingKind[]).map((kind) => (
            <button
              key={kind}
              type="button"
              className={'btn btn-sm' + (isService === (kind === 'service') ? ' btn-primary' : ' btn-ghost')}
              aria-pressed={isService === (kind === 'service')}
              onClick={() => switchKind(kind)}
            >
              {kind === 'product' ? '📦 A product' : '🔧 A service'}
            </button>
          ))}
        </div>
        <span className="tiny muted">
          {isService
            ? "A job you perform. Buyers book it, pay into escrow, and the chain releases your payment once the work is recorded as done."
            : 'A thing you ship or hand over. Buyers pay into escrow, and the chain releases your payment once delivery is confirmed.'}
        </span>
      </div>

      <label className="field"><span>{isService ? 'Service title' : 'Title'}</span>
        <input
          className="input"
          maxLength={120}
          value={f.title}
          onChange={(e) => set('title', e.target.value)}
          placeholder={isService ? 'e.g. Leak repairs and boiler plumbing — Nairobi' : 'e.g. Nairobi Roast Coffee — 500g'}
        />
      </label>

      {isService && (
        <div className="field">
          <span>Job</span>
          <div className="tiny muted" style={{ marginBottom: 6 }}>
            Pick the closest one and edit what it fills in, or type your own — a job the catalogue has not
            heard of is still a listing. This name is what the chain mints into the service code.
          </div>
          <input
            className="input"
            maxLength={40}
            value={f.serviceType}
            onChange={(e) => set('serviceType', e.target.value)}
            placeholder="e.g. plumbing, tailoring, borehole_drilling"
          />
          {types.length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
              {types.map((t) => (
                <button
                  key={t.slug}
                  type="button"
                  className={'btn btn-ghost btn-sm' + (slugifyServiceType(f.serviceType) === t.slug ? ' gold' : '')}
                  aria-pressed={slugifyServiceType(f.serviceType) === t.slug}
                  onClick={() => applyType(t)}
                  title={`${t.label}${typeof t.listings === 'number' ? ` — ${t.listings} listed` : ''}`}
                >
                  {t.glyph} {t.label}
                </button>
              ))}
            </div>
          )}
          {chosenType && (
            <div className="tiny muted" style={{ marginTop: 6 }}>
              Catalogue defaults applied: {unitLabel(chosenType.unit).replace('fixed price for the job', 'a fixed price')},{' '}
              {SERVICE_LOCATION_LABELS[chosenType.location] ?? chosenType.location},{' '}
              {SERVICE_SCHEDULING_LABELS[chosenType.scheduling] ?? chosenType.scheduling},{' '}
              typically {durationLabel(chosenType.durationMinutes).toLowerCase()}.
            </div>
          )}
        </div>
      )}

      <label className="field"><span>Category</span>
        <select className="input" value={f.category} onChange={(e) => set('category', e.target.value)}>
          {categories.map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c] ?? c}</option>)}
        </select>
      </label>
      <label className="field"><span>{isService ? 'Price' : 'Price per unit'}</span>
        <input className="input" inputMode="decimal" min="0.000001" max="1000000000" step="0.000001" value={f.price} onChange={(e) => set('price', e.target.value)} placeholder="32.50" />
        <span className="tiny muted">
          MALL, up to six decimal places{isService && f.unit ? ` — ${unitLabel(f.unit)}.` : '.'}
        </span>
      </label>
      <label className="field"><span>{isService ? 'How many can be booked' : 'Quantity available'}</span>
        <input className="input" inputMode="numeric" value={f.quantity} onChange={(e) => set('quantity', e.target.value)} />
        {isService && (
          <span className="tiny muted">Units of {unitLabel(f.unit).replace('fixed price for the job', 'the job')} buyers can order before you relist.</span>
        )}
      </label>

      {isService && (
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>Price covers</span>
            <select className="input" value={f.unit} onChange={(e) => set('unit', e.target.value)}>
              {terms.units.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
            </select>
          </label>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>Typical duration</span>
            <input className="input" inputMode="numeric" value={f.durationMinutes} onChange={(e) => set('durationMinutes', e.target.value)} placeholder="90" />
            <span className="tiny muted">Minutes. Buyers see {durationLabel(wholeNumber(f.durationMinutes, 0)).toLowerCase()}.</span>
          </label>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>Booking notice</span>
            <input className="input" inputMode="numeric" value={f.leadTimeHours} onChange={(e) => set('leadTimeHours', e.target.value)} placeholder="24" />
            <span className="tiny muted">Hours of notice a buyer must give. Buyers see {leadTimeLabel(wholeNumber(f.leadTimeHours, 0)).toLowerCase()}.</span>
          </label>
        </div>
      )}

      {isService && (
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>How it starts</span>
            <select className="input" value={f.scheduling} onChange={(e) => set('scheduling', e.target.value)}>
              {terms.scheduling.map((s) => <option key={s} value={s}>{SERVICE_SCHEDULING_LABELS[s] ?? s}</option>)}
            </select>
          </label>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>Where the work happens</span>
            <select className="input" value={f.location} onChange={(e) => set('location', e.target.value)}>
              {terms.locations.map((l) => <option key={l} value={l}>{SERVICE_LOCATION_LABELS[l] ?? l}</option>)}
            </select>
          </label>
          <label className="field" style={{ flex: 1, minWidth: 160 }}><span>How often</span>
            <select className="input" value={f.recurrence} onChange={(e) => set('recurrence', e.target.value)}>
              {terms.recurrence.map((r) => <option key={r} value={r}>{SERVICE_RECURRENCE_LABELS[r] ?? r}</option>)}
            </select>
          </label>
        </div>
      )}

      {isService && (
        <label className="field"><span>Where you work</span>
          <input className="input" maxLength={120} value={f.area} onChange={(e) => set('area', e.target.value)} placeholder="e.g. Westlands, Karen and Kileleshaw" />
          <span className="tiny muted">Shown to buyers next to the location rule above.</span>
        </label>
      )}

      {isService && (
        <div className="field">
          <span>What the buyer gets</span>
          <div className="tiny muted" style={{ marginBottom: 6 }}>
            Each line is part of the job the price includes — "Fix the leak", "Parts not included", "30-day
            re-visit". Up to 10 lines; a buyer releases escrow against this list.
          </div>
          {f.deliverables.map((d, i) => (
            <div className="row" key={i} style={{ gap: 8, marginBottom: 6 }}>
              <input
                className="input"
                maxLength={120}
                placeholder={i === 0 ? 'e.g. Diagnose and repair one leak' : 'Another part of the job'}
                value={d}
                onChange={(e) => set('deliverables', f.deliverables.map((x, at) => (at === i ? e.target.value : x)))}
              />
              <button className="btn btn-ghost btn-sm" onClick={() => set('deliverables', f.deliverables.filter((_, at) => at !== i))} aria-label="Remove this line">✕</button>
            </div>
          ))}
          {f.deliverables.length < 10 && (
            <button className="btn btn-ghost btn-sm" onClick={() => set('deliverables', [...f.deliverables, ''])}>＋ Add line</button>
          )}
        </div>
      )}

      <label className="field"><span>Icon</span>
        <input
          className="input"
          maxLength={16}
          value={f.image}
          onChange={(e) => set('image', e.target.value)}
          placeholder={isService ? '🔧' : '☕'}
        />
        <span className="tiny muted">
          Shown on the card only when the listing has no image above
          {isService ? ' — otherwise the card takes the glyph its job carries.' : '.'}
        </span>
      </label>
      <label className="field"><span>{isService ? 'About the service' : 'Description'}</span>
        <textarea className="input" rows={3} maxLength={2000} value={f.description} onChange={(e) => set('description', e.target.value)} />
      </label>

      <MediaUploader paths={f.media} onChange={(next) => set('media', next)} label={isService ? 'Photos of your work' : 'Product images'} />

      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <label className="field" style={{ flex: 1, minWidth: 180 }}><span>
            {isService ? 'Your own reference' : 'SKU / product code'}
          </span>
          <input className="input" maxLength={64} value={f.sku} onChange={(e) => set('sku', e.target.value)} placeholder={isService ? 'PLB-NBO-01' : 'NC-500G-2026'} />
          <span className="tiny muted">
            {isService
              ? 'Yours, for your own books. The chain mints its own MLCL- listing ID and MLCS- service code when the listing is registered — unique across Mallchain, and shown on the listing once it exists.'
              : 'Yours, for your own books. The chain mints its own MLCL- listing ID and MLCP- product code when the listing is registered — unique across Mallchain, and shown on the listing once it exists.'}
          </span>
        </label>
        {!isService && (
          <label className="field" style={{ flex: 1, minWidth: 180 }}><span>Brand</span>
            <input className="input" maxLength={64} value={f.brand} onChange={(e) => set('brand', e.target.value)} placeholder="Safari Beans" />
          </label>
        )}
        {!isService && (
          <label className="field" style={{ flex: 1, minWidth: 180 }}><span>Condition</span>
            <select className="input" value={f.condition} onChange={(e) => set('condition', e.target.value)}>
              <option value="">Not stated</option>
              {conditionList.map((c) => <option key={c} value={c}>{CONDITION_LABELS[c] ?? c}</option>)}
            </select>
          </label>
        )}
      </div>

      <label className="field"><span>Tags</span>
        <input className="input" value={f.tags} onChange={(e) => set('tags', e.target.value)} placeholder={isService ? 'leak repair, boiler, emergency' : 'coffee, single origin, arabica'} />
        <span className="tiny muted">Comma separated, up to 20. Buyers search titles and descriptions; tags ride on the listing.</span>
      </label>

      <div className="field">
        <span>{isService ? 'Job details' : 'Spec sheet'}</span>
        <div className="tiny muted" style={{ marginBottom: 6 }}>
          {isService
            ? 'Anything about how the work is done that has no field above — tools you bring, what you do not cover, guarantees. Up to 40 lines.'
            : 'Anything a buyer should know that has no field of its own — weight, material, warranty, origin. Up to 40 lines.'}
        </div>
        {f.attributes.map((a, i) => (
          <div className="row pm-attr-row" key={i} style={{ gap: 8, marginBottom: 6 }}>
            <input
              className="input"
              maxLength={60}
              placeholder={isService ? 'Name (e.g. Call-out radius)' : 'Name (e.g. Net weight)'}
              value={a.name}
              onChange={(e) => set('attributes', f.attributes.map((x, at) => (at === i ? { ...x, name: e.target.value } : x)))}
            />
            <input
              className="input"
              maxLength={200}
              placeholder={isService ? 'Value (e.g. 15 km)' : 'Value (e.g. 500 g)'}
              value={a.value}
              onChange={(e) => set('attributes', f.attributes.map((x, at) => (at === i ? { ...x, value: e.target.value } : x)))}
            />
            <button className="btn btn-ghost btn-sm" onClick={() => set('attributes', f.attributes.filter((_, at) => at !== i))} aria-label="Remove this line">✕</button>
          </div>
        ))}
        {f.attributes.length < 40 && (
          <button className="btn btn-ghost btn-sm" onClick={() => set('attributes', [...f.attributes, { name: '', value: '' }])}>＋ Add line</button>
        )}
      </div>

      {mode === 'edit' && (
        <label className="field"><span>Status</span>
          <select className="input" value={f.status} onChange={(e) => set('status', e.target.value as 'active' | 'paused')}>
            <option value="active">Active — visible to buyers</option>
            <option value="paused">Paused — hidden until you relist</option>
          </select>
          <span className="tiny muted">A removed listing cannot be edited back; post it again instead.</span>
        </label>
      )}

      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn btn-primary" onClick={submit} disabled={saving}>
          {saving ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Publish listing'}
        </button>
      </div>
    </Modal>
  );
}
