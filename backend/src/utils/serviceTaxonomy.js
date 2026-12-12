/**
 * The catalogue of services a seller can offer on Mallchain, and the vocabulary
 * that describes how one is billed and performed.
 *
 * Why this is a server-side file and not something the storefront hardcodes: the
 * same three answers ("what does the price cover", "where does the work happen",
 * "how far ahead must I book") have to agree between the seller's form, the
 * buyer's filters, the listing document, and the admin moderation view. Kept in
 * one place, a new service type appears everywhere at once. Kept in the client,
 * the API would accept a `unit` nobody renders and the filters would silently
 * drop it.
 *
 * What this is NOT: a gate on `service.type`. The model stores a free lowercase
 * slug (see models/MarketplaceListing.js) rather than an enum over these slugs,
 * because a seller who bores wells or repairs solar inverters is offering a real
 * service the platform has not thought of yet. Rejecting them would push
 * legitimate work off the marketplace to keep a tidy form. This list is what the
 * form *offers*; it is not what the marketplace *allows*.
 *
 * The chain cares about one field here. x/marketplace's MsgRegisterListing takes
 * a category string and folds it into the SKU's middle segment
 * (types.CategoryCode -> first three alphanumerics, uppercased), so for a
 * service the code is minted from `type` rather than the coarse `category`:
 *
 *   plumbing  -> MLCS-PLU-000007-QR      (not MLCS-SER-…, which says nothing)
 *   laundry   -> MLCS-LAU-000008-2M
 *   empty     -> MLCS-SER-…              (falls back to the listing's category)
 *
 * Products keep using `category`, which is already the most specific thing a
 * product record declares. That rule lives in utils/listingContentHash.js
 * `chainCategoryOf`, which the registration payload and the anchor hash both
 * read, so the string that is hashed and the string that is minted into the SKU
 * cannot drift apart.
 */

/** What one unit of `price` buys. */
const SERVICE_UNITS = ['fixed', 'hour', 'day', 'visit', 'trip', 'item', 'session', 'room', 'sqm'];

/** How a job gets started: walk in, book a slot, or fix a date. */
const SERVICE_SCHEDULING = ['on_demand', 'by_appointment', 'booked_date'];

/** Where the work happens. */
const SERVICE_LOCATIONS = ['onsite', 'remote', 'at_seller', 'pickup_delivery'];

/** A one-off job or a standing arrangement. */
const SERVICE_RECURRENCE = ['one_off', 'daily', 'weekly', 'monthly', 'on_call'];

/**
 * Everyday jobs, each carrying what the seller's form pre-fills and the
 * storefront displays. `category` is the listing's coarse bucket, so the
 * existing food/fashion/home/tech/health filters keep working for services too.
 *
 * `durationMinutes` and `recurrence` are suggestions a seller edits, not terms
 * the platform enforces: what gates a payout is the seller's MsgMarkFulfilled
 * (x/marketplace/keeper/escrow.go), which records the work as done and starts the
 * buyer's confirmation window — a duration claimed here has no effect on it.
 */
const SERVICE_TYPES = [
  { slug: 'plumbing', label: 'Plumbing', category: 'home', unit: 'visit', durationMinutes: 90, location: 'onsite', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '🔧' },
  { slug: 'electrical', label: 'Electrical work', category: 'home', unit: 'visit', durationMinutes: 90, location: 'onsite', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '⚡' },
  { slug: 'solar', label: 'Solar installation & repair', category: 'home', unit: 'day', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '☀️' },
  { slug: 'cleaning', label: 'Home or office cleaning', category: 'home', unit: 'session', durationMinutes: 180, location: 'onsite', scheduling: 'by_appointment', recurrence: 'weekly', glyph: '🧹' },
  { slug: 'laundry', label: 'Laundry and pressing', category: 'home', unit: 'item', durationMinutes: 240, location: 'pickup_delivery', scheduling: 'on_demand', recurrence: 'one_off', glyph: '🧺' },
  { slug: 'pest_control', label: 'Pest control', category: 'home', unit: 'visit', durationMinutes: 60, location: 'onsite', scheduling: 'booked_date', recurrence: 'monthly', glyph: '🐜' },
  { slug: 'painting', label: 'Painting and decorating', category: 'home', unit: 'sqm', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🎨' },
  { slug: 'carpentry', label: 'Carpentry and furniture repair', category: 'home', unit: 'item', durationMinutes: 240, location: 'at_seller', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🪚' },
  { slug: 'masonry', label: 'Masonry and tiling', category: 'home', unit: 'day', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🧱' },
  { slug: 'appliance_repair', label: 'Appliance repair', category: 'home', unit: 'visit', durationMinutes: 90, location: 'onsite', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '🔌' },
  { slug: 'waste_removal', label: 'Waste and junk removal', category: 'home', unit: 'trip', durationMinutes: 90, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🗑️' },
  { slug: 'garden_care', label: 'Garden and lawn care', category: 'agriculture', unit: 'visit', durationMinutes: 120, location: 'onsite', scheduling: 'by_appointment', recurrence: 'weekly', glyph: '🌿' },
  { slug: 'farm_labour', label: 'Farm labour and harvesting', category: 'agriculture', unit: 'day', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🌾' },
  { slug: 'equipment_hire', label: 'Equipment and tool hire', category: 'agriculture', unit: 'day', durationMinutes: 480, location: 'pickup_delivery', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '⚙️' },
  { slug: 'tailoring', label: 'Tailoring and alterations', category: 'fashion', unit: 'item', durationMinutes: 120, location: 'at_seller', scheduling: 'on_demand', recurrence: 'one_off', glyph: '🧵' },
  { slug: 'hair_beauty', label: 'Hair and beauty', category: 'fashion', unit: 'session', durationMinutes: 60, location: 'at_seller', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '💇' },
  { slug: 'makeup', label: 'Makeup and styling', category: 'fashion', unit: 'session', durationMinutes: 90, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '💄' },
  { slug: 'phone_repair', label: 'Phone and tablet repair', category: 'tech', unit: 'item', durationMinutes: 60, location: 'at_seller', scheduling: 'on_demand', recurrence: 'one_off', glyph: '📱' },
  { slug: 'computer_repair', label: 'Computer repair and support', category: 'tech', unit: 'hour', durationMinutes: 60, location: 'remote', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '💻' },
  { slug: 'web_design', label: 'Website and app work', category: 'tech', unit: 'item', durationMinutes: 1440, location: 'remote', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🌐' },
  { slug: 'graphic_design', label: 'Graphic design', category: 'tech', unit: 'item', durationMinutes: 240, location: 'remote', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '✏️' },
  { slug: 'catering', label: 'Catering', category: 'food', unit: 'item', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🍲' },
  { slug: 'nursing_care', label: 'Home nursing care', category: 'health', unit: 'visit', durationMinutes: 120, location: 'onsite', scheduling: 'by_appointment', recurrence: 'daily', glyph: '🩺' },
  { slug: 'physiotherapy', label: 'Physiotherapy and massage', category: 'health', unit: 'session', durationMinutes: 60, location: 'at_seller', scheduling: 'by_appointment', recurrence: 'weekly', glyph: '💆' },
  { slug: 'lab_tests', label: 'Lab tests and screening', category: 'health', unit: 'item', durationMinutes: 30, location: 'at_seller', scheduling: 'on_demand', recurrence: 'one_off', glyph: '🧪' },
  { slug: 'photography', label: 'Photography and video', category: 'services', unit: 'session', durationMinutes: 240, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '📷' },
  { slug: 'printing', label: 'Printing and binding', category: 'services', unit: 'item', durationMinutes: 20, location: 'at_seller', scheduling: 'on_demand', recurrence: 'one_off', glyph: '🖨️' },
  { slug: 'transport', label: 'Transport and moving', category: 'services', unit: 'trip', durationMinutes: 120, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🚚' },
  { slug: 'courier', label: 'Courier and deliveries', category: 'services', unit: 'trip', durationMinutes: 45, location: 'pickup_delivery', scheduling: 'on_demand', recurrence: 'one_off', glyph: '📦' },
  { slug: 'driving_lessons', label: 'Driving lessons', category: 'services', unit: 'session', durationMinutes: 60, location: 'onsite', scheduling: 'by_appointment', recurrence: 'weekly', glyph: '🚗' },
  { slug: 'tutoring', label: 'Tutoring and lessons', category: 'services', unit: 'hour', durationMinutes: 60, location: 'remote', scheduling: 'by_appointment', recurrence: 'weekly', glyph: '📚' },
  { slug: 'training', label: 'Training and workshops', category: 'services', unit: 'day', durationMinutes: 480, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🎓' },
  { slug: 'event_planning', label: 'Event planning', category: 'services', unit: 'day', durationMinutes: 600, location: 'onsite', scheduling: 'booked_date', recurrence: 'one_off', glyph: '🎉' },
  { slug: 'bookkeeping', label: 'Bookkeeping and tax', category: 'services', unit: 'fixed', durationMinutes: 240, location: 'remote', scheduling: 'by_appointment', recurrence: 'monthly', glyph: '🧾' },
  { slug: 'legal', label: 'Legal advice', category: 'services', unit: 'hour', durationMinutes: 60, location: 'remote', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '⚖️' },
  { slug: 'translation', label: 'Translation and interpretation', category: 'services', unit: 'session', durationMinutes: 120, location: 'remote', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '🈺' },
  { slug: 'writing', label: 'Writing and editing', category: 'services', unit: 'item', durationMinutes: 180, location: 'remote', scheduling: 'by_appointment', recurrence: 'one_off', glyph: '🖊️' },
  { slug: 'security', label: 'Security and guarding', category: 'services', unit: 'day', durationMinutes: 720, location: 'onsite', scheduling: 'by_appointment', recurrence: 'on_call', glyph: '🛡️' },
];

const BY_SLUG = new Map(SERVICE_TYPES.map((entry) => [entry.slug, entry]));

/** The catalogue entry for a slug, or null when a seller named their own job. */
function serviceType(slug) {
  return BY_SLUG.get(String(slug ?? '').trim().toLowerCase()) ?? null;
}

/** Slugs only — what a form's datalist or a filter chip needs. */
const SERVICE_TYPE_SLUGS = SERVICE_TYPES.map((entry) => entry.slug);

/**
 * What GET /api/marketplace/catalog/service-taxonomy returns: the vocabularies
 * the create/update schemas validate against, plus the catalogue. Shipped whole
 * so the seller's form and the buyer's filters cannot offer an option the API
 * would reject.
 */
function taxonomyPayload() {
  return {
    units: SERVICE_UNITS,
    scheduling: SERVICE_SCHEDULING,
    locations: SERVICE_LOCATIONS,
    recurrence: SERVICE_RECURRENCE,
    types: SERVICE_TYPES,
  };
}

module.exports = {
  SERVICE_UNITS,
  SERVICE_SCHEDULING,
  SERVICE_LOCATIONS,
  SERVICE_RECURRENCE,
  SERVICE_TYPES,
  SERVICE_TYPE_SLUGS,
  serviceType,
  taxonomyPayload,
};
