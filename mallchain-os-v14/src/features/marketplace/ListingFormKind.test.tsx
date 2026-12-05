/**
 * The sell form's two kinds.
 *
 * A service is not a product with the word "service" pasted on it: it carries a
 * job name, a billing unit, a scheduling rule and a deliverable list, and it
 * must NOT carry a brand or a condition — the API refuses a listing that mixes
 * the two blocks (backend/src/routes/marketplaceCatalog.js assertKindConsistent).
 * These tests drive the form as a seller does and assert on the exact payload
 * that leaves it, because a silently dropped `kind` or a '📦' handed over where
 * the server would have picked the job's own glyph are both invisible until a
 * buyer sees a plumbing job filed under products.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ListingForm from './ListingForm';
import { ToastHost } from '../../components/ui';
import type { CatalogListing, ListingInput, ServiceTaxonomyResponse } from '../../services/marketplaceCatalog';

const CATEGORIES = ['food', 'fashion', 'home', 'tech', 'agriculture', 'health', 'services', 'other'];

const TAXONOMY: ServiceTaxonomyResponse = {
  units: ['fixed', 'hour', 'visit'],
  scheduling: ['on_demand', 'by_appointment', 'booked_date'],
  locations: ['onsite', 'remote', 'at_seller'],
  recurrence: ['one_off', 'weekly'],
  types: [
    {
      slug: 'plumbing', label: 'Plumbing', glyph: '🔧', category: 'home', unit: 'visit',
      durationMinutes: 90, scheduling: 'by_appointment', location: 'onsite', recurrence: 'one_off',
      leadTimeHours: 24, listings: 4,
    },
  ],
};

function renderForm(
  onSubmit: (payload: ListingInput) => void,
  opts: Partial<{ listing: CatalogListing | null; mode: 'create' | 'edit'; taxonomy: ServiceTaxonomyResponse | null }> = {}
) {
  return render(
    <>
      <ListingForm
        mode={opts.mode ?? 'create'}
        listing={opts.listing ?? null}
        categories={CATEGORIES}
        serviceTaxonomy={opts.taxonomy === undefined ? TAXONOMY : opts.taxonomy}
        saving={false}
        onClose={() => {}}
        onSubmit={onSubmit}
      />
      <ToastHost />
    </>
  );
}

/** A field's caption is a <span> inside `.field`, which is a <label> for a
 *  single control and a <div> where a group of them shares a heading. */
function fieldControl(label: string, tag: 'input' | 'select'): HTMLInputElement | HTMLSelectElement {
  const group = screen.getByText(label, { selector: 'span' }).closest('.field') as HTMLElement;
  return group.querySelector(tag) as HTMLInputElement | HTMLSelectElement;
}

function fill(label: string, value: string) {
  fireEvent.change(fieldControl(label, 'input'), { target: { value } });
}

function choose(label: string, value: string) {
  fireEvent.change(fieldControl(label, 'select'), { target: { value } });
}

afterEach(cleanup);

describe('ListingForm kind switch', () => {
  test('a product posts the product block and no service block at all', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    fill('Title', 'Nairobi Roast Coffee — 500g');
    fill('Price per unit', '32.50');
    fill('SKU / product code', 'NC-500G-2026');
    fill('Brand', 'Safari Beans');
    fireEvent.click(screen.getByText('Publish listing'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.kind).toBe('product');
    expect(payload.service).toBeUndefined();
    expect(payload.brand).toBe('Safari Beans');
    // The box is a product's own default, so sending it is honest here.
    expect(payload.image).toBe('📦');
    expect(payload.sku).toBe('NC-500G-2026');
  });

  test('the job fields, and the two product-only fields, follow the kind toggle', () => {
    renderForm(vi.fn());

    expect(screen.getByText('Brand')).toBeInTheDocument();
    expect(screen.getByText('Condition')).toBeInTheDocument();
    expect(screen.queryByText('Price covers')).toBeNull();

    fireEvent.click(screen.getByText('🔧 A service'));

    expect(screen.getByText('Job')).toBeInTheDocument();
    expect(screen.getByText('Price covers')).toBeInTheDocument();
    expect(screen.getByText('Where the work happens')).toBeInTheDocument();
    expect(screen.getByText('What the buyer gets')).toBeInTheDocument();
    expect(screen.queryByText('Brand')).toBeNull();
    expect(screen.queryByText('Condition')).toBeNull();
    // …and the captions change rather than lying about what is being priced.
    expect(screen.getByText('How many can be booked')).toBeInTheDocument();
    expect(screen.getByText('Your own reference')).toBeInTheDocument();
    expect(screen.getByText('🔧 A service', { selector: 'button' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('a service posts kind, a slugified job name, and empty brand/condition', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Service title', 'Leak repairs and boiler plumbing — Nairobi');
    fill('Job', 'Borehole Drilling');
    fill('Price', '180000');
    fill('Your own reference', 'PLB-NBO-01');
    fireEvent.click(screen.getByText('Publish listing'));

    const payload = onSubmit.mock.calls[0][0];
    expect(payload.kind).toBe('service');
    expect(payload.service?.type).toBe('borehole_drilling');
    expect(payload.brand).toBe('');
    expect(payload.condition).toBe('');
    // '' rather than '📦': the server's defaultGlyphFor() only takes over when it
    // is not handed a box to keep.
    expect(payload.image).toBe('');
    expect(payload.sku).toBe('PLB-NBO-01');
    expect(payload.title).toBe('Leak repairs and boiler plumbing — Nairobi');
  });

  test('switching to a service drops the product brand and condition instead of hiding them', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    fill('Title', 'Second-hand boiler');
    fill('Price per unit', '4000');
    fill('Brand', 'Rheem');
    choose('Condition', 'used');

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Job', 'boiler_repair');
    fireEvent.click(screen.getByText('Publish listing'));

    const payload = onSubmit.mock.calls[0][0];
    expect(payload.kind).toBe('service');
    expect(payload.brand).toBe('');
    expect(payload.condition).toBe('');
  });

  test('a job name the catalogue knows fills the terms and the seller can still edit them', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Service title', 'Plumbing in Westlands');
    fill('Price', '4500');
    fireEvent.click(screen.getByText('🔧 Plumbing', { selector: 'button' }));

    expect(fieldControl('Typical duration', 'input').value).toBe('90');
    expect(screen.getByText(/Catalogue defaults applied/)).toBeInTheDocument();

    choose('Price covers', 'hour');
    fireEvent.click(screen.getByText('Publish listing'));

    const payload = onSubmit.mock.calls[0][0];
    expect(payload.service).toMatchObject({
      type: 'plumbing', unit: 'hour', durationMinutes: 90, scheduling: 'by_appointment', location: 'onsite',
    });
    // The chip's glyph becomes the card icon unless the seller overwrites it.
    expect(payload.image).toBe('🔧');
  });

  test('a service with no job name is refused before the request, because it could never be filtered or anchored', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Service title', 'Any job at all');
    fill('Price', '1000');
    fireEvent.click(screen.getByText('Publish listing'));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/Say what the job is/)).toBeInTheDocument();
  });

  test('the form tells the seller the chain mints the codes, so the reference field is optional', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);

    // Namespaces straight from x/marketplace/types/keys.go.
    expect(screen.getByText(/chain mints its own MLCL- listing ID and MLCP- product code/)).toBeInTheDocument();

    fill('Title', 'Coffee without a code');
    fill('Price per unit', '12');
    fireEvent.click(screen.getByText('Publish listing'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0].sku).toBe('');
  });

  test('promises a job an MLCS- code, not the product one', () => {
    renderForm(vi.fn());

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Service title', 'Borehole pump repair');

    expect(screen.getByText(/chain mints its own MLCL- listing ID and MLCS- service code/)).toBeInTheDocument();
  });

  test('editing a service comes back with its job terms, and a save sends the whole block', () => {
    const onSubmit = vi.fn();
    const existing = {
      id: '6524a1b2c3d4e5f601020304',
      name: 'Tailoring and alterations',
      kind: 'service',
      price: 1500,
      quantity: 30,
      img: '🧵',
      cat: 'fashion',
      status: 'active',
      sku: 'TLR-01',
      service: {
        type: 'tailoring', label: 'Tailoring', unit: 'item', durationMinutes: 45,
        scheduling: 'on_demand', location: 'at_seller', recurrence: 'weekly',
        leadTimeHours: 0, deliverables: ['Hems and zips'], area: 'Kilimani', glyph: '🧵',
      },
      attributes: [{ name: 'Turnaround', value: '2 days' }],
    } as unknown as CatalogListing;

    renderForm(onSubmit, { mode: 'edit', listing: existing });

    expect(fieldControl('Job', 'input').value).toBe('tailoring');
    expect(fieldControl('Your own reference', 'input').value).toBe('TLR-01');
    fireEvent.click(screen.getByText('Save changes'));

    const payload = onSubmit.mock.calls[0][0];
    expect(payload.kind).toBe('service');
    expect(payload.service).toMatchObject({
      type: 'tailoring', unit: 'item', recurrence: 'weekly', deliverables: ['Hems and zips'], area: 'Kilimani',
    });
    expect(payload.image).toBe('🧵');
  });

  test('without the taxonomy read the form still offers the vocabulary the API validates', () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit, { taxonomy: null });

    fireEvent.click(screen.getByText('🔧 A service'));
    fill('Service title', 'Bike servicing');
    fill('Job', 'bike_service');
    fill('Price', '900');
    fireEvent.click(screen.getByText('Publish listing'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0].service?.type).toBe('bike_service');
    expect(screen.getAllByText('＋ Add line').length).toBe(2);
  });
});
