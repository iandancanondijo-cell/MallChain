/**
 * Reading the chain's listing registry from the backend.
 *
 * The reason this is a separate module rather than inline `axios.get` calls in
 * routes/marketplaceCatalog.js: the only thing that makes a chain code worth
 * displaying is that the backend confirmed it on a node. A route that stored
 * whatever a client posted would be a form with extra steps — anyone could
 * attach a code to a listing that was never theirs, and the storefront would
 * print an on-chain identifier for a product the chain has never heard of.
 * So every write of `listing.chain` goes through verifyListingRecord here, and
 * this is the one place that decides what "the node says" means.
 *
 * Field casing is tolerated both ways (`content_hash` / `contentHash`) because
 * the gRPC-gateway's enum/message JSON rendering has differed across SDK
 * patch versions, and routes/marketplaceOrders.js already reads escrow fields
 * the same defensive way for the same reason. A strict reader here would report
 * a live, correct chain record as "not found" — the worst possible failure for
 * a verification step, because it fails closed on real data.
 */

const chainClient = require('../utils/chainClient');
const { config } = require('../config');
const { listingContentHash, chainCategoryOf } = require('../utils/listingContentHash');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
const QUERY_BASE = `${CHAIN_REST}/marketplace/marketplace/v1`;

/** A node that answers with a gRPC status envelope instead of a listing. */
function isStatusEnvelope(payload) {
  return Boolean(payload)
    && typeof payload === 'object'
    && payload.listing == null
    && Number.isFinite(payload.code)
    && typeof payload.message === 'string';
}

function field(obj, ...names) {
  for (const name of names) {
    if (obj?.[name] !== undefined && obj?.[name] !== null) return obj[name];
  }
  return undefined;
}

/**
 * Fetch one chain listing by either code (id or sku).
 *
 * Three answers, not two, because "the chain does not know this code" and "the
 * chain could not be reached" must not be reported the same way: the first is a
 * reason to reject a request, the second is a reason to defer it. Collapsing
 * them would let a node restart wipe sellers' on-chain identities out of the
 * catalog as unverified.
 */
async function readChainListing(code) {
  const wanted = String(code ?? '').trim();
  if (!wanted) return { state: 'invalid', reason: 'no code given' };
  try {
    const { data } = await chainClient.get(`${QUERY_BASE}/listing/${encodeURIComponent(wanted)}`);
    if (isStatusEnvelope(data)) {
      // The gateway maps gRPC errors onto HTTP 500 regardless of kind, so the
      // message is the only thing that says "no such listing".
      if (/not found/i.test(data.message)) return { state: 'not_found', code: wanted, message: data.message };
      return { state: 'unreachable', reason: data.message };
    }
    const record = data?.listing ?? data;
    if (!record || !field(record, 'id')) return { state: 'not_found', code: wanted };
    return { state: 'found', code: wanted, listing: normaliseListing(record) };
  } catch (err) {
    const message = err?.response?.data?.message || err?.message;
    if (/not found/i.test(String(message))) return { state: 'not_found', code: wanted, message };
    return { state: 'unreachable', reason: String(message) };
  }
}

/** Wire shape → one flat, casing-agnostic record. */
function normaliseListing(record) {
  const kind = field(record, 'kind');
  const state = field(record, 'state');
  return {
    id: String(field(record, 'id') ?? ''),
    sku: String(field(record, 'sku') ?? ''),
    kind: kindName(kind),
    category: String(field(record, 'category') ?? ''),
    seller: String(field(record, 'seller') ?? ''),
    title: String(field(record, 'title') ?? ''),
    contentHash: String(field(record, 'content_hash', 'contentHash') ?? '').toLowerCase(),
    state: stateName(state),
    createdAt: Number(field(record, 'created_at', 'createdAt') ?? 0) || 0,
    updatedAt: Number(field(record, 'updated_at', 'updatedAt') ?? 0) || 0,
    retiredAt: Number(field(record, 'retired_at', 'retiredAt') ?? 0) || 0,
  };
}

/** ListingKind arrives as an enum name or its number; either way → 'product'/'service'. */
function kindName(kind) {
  if (typeof kind === 'number') return kind === 2 ? 'service' : kind === 1 ? 'product' : '';
  const text = String(kind ?? '').toUpperCase();
  if (text.includes('SERVICE')) return 'service';
  if (text.includes('PRODUCT')) return 'product';
  return '';
}

function stateName(state) {
  if (typeof state === 'number') return state === 2 ? 'retired' : state === 1 ? 'active' : '';
  const text = String(state ?? '').toUpperCase();
  if (text.includes('RETIRED')) return 'retired';
  if (text.includes('ACTIVE')) return 'active';
  return '';
}

/**
 * Does the chain's record actually describe this catalog listing?
 *
 * Checks, in the order the answers matter to whoever is being told "no":
 *   seller   — the code was minted by MsgRegisterListing signed by the seller
 *              key, so a record naming a different wallet is somebody else's
 *              listing (or a code typed in by hand).
 *   kind     — the chain's kind letter is baked into the sku (MLCP/MLCS); a
 *              product listing claiming a service code would make the code a
 *              lie about what is being sold.
 *   category — same reason: the middle three letters of the sku are this string.
 *   title    — a cheap, human legible check that the code was minted for the
 *              copy on this shelf and not for an older, unrelated one.
 *
 * `ok` answers only that identity question. Lifecycle (`state`) and staleness
 * (`hash_matches`) are reported beside it rather than folded into it, because
 * they are not reasons to reject an attach: a retired code is still *this*
 * listing's code, and an anchor older than the current copy is a fact the
 * storefront should show instead of a request to refuse.
 */
function verifyListingRecord(doc, record) {
  const problems = [];
  const chainSeller = String(record?.seller ?? '');
  const docSeller = String(doc?.sellerAddress ?? '');
  if (!chainSeller || chainSeller !== docSeller) {
    problems.push(`the code is registered to ${chainSeller || 'no seller'}, not to this listing's seller`);
  }
  if (record?.kind && record.kind !== (doc?.kind === 'service' ? 'service' : 'product')) {
    problems.push(`the chain has this code as a ${record.kind}, the listing is a ${doc?.kind || 'product'}`);
  }
  if (record?.category && record.category !== chainCategoryOf(doc)) {
    problems.push(`the code's category segment is ${record.category}, the listing's is ${chainCategoryOf(doc)}`);
  }
  if (record?.title && String(record.title).trim() !== String(doc?.title ?? '').trim()) {
    problems.push('the title anchored on the chain differs from the listing title');
  }

  const expected = listingContentHash(doc);
  const anchored = String(record?.contentHash ?? '');

  return {
    ok: problems.length === 0,
    problems,
    record,
    // 'active' | 'retired' | '' when the node did not say.
    state: record?.state ?? '',
    hash_matches: anchored !== '' && anchored === expected,
    expected_hash: expected,
    anchored_hash: anchored,
  };
}

/** How many codes the chain has minted — "is the registry alive" for the storefront. */
async function readListingSeq() {
  try {
    const { data } = await chainClient.get(`${QUERY_BASE}/listing_seq`);
    const raw = field(data, 'seq');
    if (raw === undefined) return { state: 'unreachable', reason: 'no seq in response' };
    // uint64 renders as a string over JSON.
    return { state: 'found', seq: Number(raw) || 0 };
  } catch (err) {
    return { state: 'unreachable', reason: String(err?.response?.data?.message || err?.message) };
  }
}

module.exports = {
  QUERY_BASE,
  readChainListing,
  readListingSeq,
  normaliseListing,
  verifyListingRecord,
};
