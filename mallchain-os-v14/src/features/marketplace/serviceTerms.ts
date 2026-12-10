/**
 * The words the storefront uses for the service vocabulary the API answers with.
 *
 * These live in one file rather than beside each consumer because three views
 * render the same enums — the shelf's filters, the sell form's option lists and
 * the listing detail's job table — and a buyer who sees "By appointment" on a
 * card and "Scheduled" in the form reasonably reads them as two different
 * offer types. The values themselves stay the server's (`backend/src/utils/
 * serviceTaxonomy.js`); only the phrasing is here.
 *
 * Every map falls through to the raw value, so a listing carrying an option from
 * a newer server is shown as that string rather than as "undefined".
 */
import type { ListingKind } from '../../services/marketplaceCatalog';

export const KIND_LABELS: Record<string, string> = { product: 'Product', service: 'Service' };

/**
 * What a service price is quoted against. The same number is a different offer
 * per hour, per visit or for the whole job, so a card that hides the unit is
 * showing a price the buyer cannot compare.
 */
export const SERVICE_UNIT_LABELS: Record<string, string> = {
  fixed: 'fixed price for the job',
  hour: 'per hour',
  day: 'per day',
  visit: 'per visit',
  trip: 'per trip',
  item: 'per item',
  session: 'per session',
  room: 'per room',
  sqm: 'per m²',
};

/** How a job gets started. */
export const SERVICE_SCHEDULING_LABELS: Record<string, string> = {
  on_demand: 'Starts when you order it',
  by_appointment: 'By appointment',
  booked_date: 'A date booked in advance',
};

/** Where the work happens, from the buyer's side. */
export const SERVICE_LOCATION_LABELS: Record<string, string> = {
  onsite: 'At your place',
  remote: 'Remotely',
  at_seller: "At the seller's place",
  pickup_delivery: 'Pickup and return',
};

/** A one-off job or a standing arrangement. */
export const SERVICE_RECURRENCE_LABELS: Record<string, string> = {
  one_off: 'One-off',
  daily: 'Every day',
  weekly: 'Every week',
  monthly: 'Every month',
  on_call: 'On call',
};

/** The option lists the form shows before GET /catalog/service-taxonomy returns.
 *  Same values the API validates against, so an early choice is never refused. */
export const FALLBACK_SERVICE_TERMS = {
  units: Object.keys(SERVICE_UNIT_LABELS),
  scheduling: Object.keys(SERVICE_SCHEDULING_LABELS),
  locations: Object.keys(SERVICE_LOCATION_LABELS),
  recurrence: Object.keys(SERVICE_RECURRENCE_LABELS),
};

export function unitLabel(unit: string): string {
  return SERVICE_UNIT_LABELS[unit] ?? `per ${unit}`;
}

/** How long the job takes, in the unit a reader can add up. Zero means the
 *  seller did not say, which is a different answer from "it takes no time". */
export function durationLabel(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'Not stated';
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

/** How far ahead a buyer must book. */
export function leadTimeLabel(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return 'No notice needed';
  if (hours < 24) return `${hours} h ahead`;
  const days = hours / 24;
  return `${Number.isInteger(days) ? days : days.toFixed(1)} day${days === 1 ? '' : 's'} ahead`;
}

/**
 * The stored form of a job name: lowercase, single underscores, 40 characters.
 *
 * The server lowercases and trims but does not slug — it will store "Deep Clean"
 * if it is sent — while the typeahead filter and the taxonomy census both key on
 * a slug. Normalising here means a seller who types "Borehole Drilling" and one
 * who picks it from the list land on the same `service.type`, which is the whole
 * point of having a filter.
 */
export function slugifyServiceType(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

export function kindLabel(kind: ListingKind | string): string {
  return KIND_LABELS[kind] ?? String(kind);
}
