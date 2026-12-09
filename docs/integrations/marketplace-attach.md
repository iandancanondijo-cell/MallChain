# Marketplace integration contract — how another project attaches

Written 2026-12-03. Scope: the marketplace built in #207–#209 (chain-minted listing
codes, products **and** services, escrow released only on recorded fulfilment).

**The rule this document is built around.** Mallchain's own marketplace keeps behaving
exactly as it does today. Nothing here adds a mode, a flag or a second code path through
the storefront: the seams below are the ones the storefront *already* calls, named and
pinned so an external project can call them too. If a change is ever needed to make an
attachment possible, it is listed in §8 as an approval item rather than made silently.

Base URL is whatever origin serves `/api` — locally `http://localhost:4000`, in
production the host your `VITE_API_BASE_URL` resolves to
(`mallchain-os-v14/src/services/config.ts` validates it: absolute http(s), no trailing
slash). Confirm the deployed host before hardcoding it; the repository docs mention
several candidates and none of them is authoritative.

---

## 1. Layer map

| # | Seam | Path / symbol | Anonymous read | Needs a Mallchain session | Needs the node |
|---|------|---------------|----------------|---------------------------|----------------|
| 2 | Catalog browse | `GET /api/marketplace/catalog` | yes | no | no |
| 2 | One listing | `GET /api/marketplace/catalog/:id` | yes | no | no |
| 2 | Shop by address | `GET /api/marketplace/catalog/store/:address` | yes | no | no |
| 2 | Service vocabulary | `GET /api/marketplace/catalog/service-taxonomy` | yes | no | no |
| 2 | Registry health | `GET /api/marketplace/catalog/chain-status` | yes | no | yes |
| 2 | Code lookup | `GET /api/marketplace/catalog/code/:code` | yes | no | yes |
| 2 | Escrow read | `GET /api/marketplace/escrow[/:id]` | yes | no | yes |
| 4 | Receipts | `GET/POST/PATCH /api/marketplace/orders` | no | **yes** | no |
| 4 | List / edit / retire | `POST/PATCH/DELETE /api/marketplace/catalog[/:id]` | no | **yes** | optional |
| 4 | Attach chain codes | `POST /api/marketplace/catalog/:id/chain-code` | no | **yes** (seller only) | yes |
| 3 | Content hash | `backend/src/utils/listingContentHash.js` | — | — | — |
| 5 | Client modules | `src/services/marketplace{Catalog,Api,Orders,Tx,Proto}.ts` | — | — | — |
| 6 | Chain | `/marketplace/marketplace/v1/*` on LCD :1317, `Msg*` on tx | yes | no | — |

Mounted at `backend/src/index.js:566-567` behind `maintenanceGuard('marketplace')`;
`maintenanceGuard` is the one switch that can make the whole surface answer 503 — when it
is on, `/api/marketplace/*` is off for everyone, including an attached project.

---

### 1.1 What answers today (probed 2026-12-03, unauthenticated, against the running backend)

| Call | Result |
|------|--------|
| `GET /catalog?limit=2` | **200** `ok:true`, real rows |
| `GET /catalog/:id` | **200** `ok:true` |
| `GET /catalog/store/:address?limit=1` | **200** `ok:true`, shop + listings |
| `GET /catalog/service-taxonomy` | **200** `ok:true`, 7 units / 3 schedulings / 4 locations / 4 recurrences + typed job list |
| `GET /catalog/chain-status` | **503** `ok:false, reachable:false, error:"Not Implemented"` |
| `GET /catalog/code/MLCP-FOO-000001-AA` | **503** `error.code:"SERVICE_UNAVAILABLE"`, "node did not answer the listing query: Not Implemented" |
| `GET /escrow?limit=1` | **200** `success:true, escrows:[]` |
| `GET /orders` | **401** `error:"missing auth token", code:"missing_token"` |

So the catalog loop (§2) is open and usable right now, and **the on-chain code loop is not**:
the node currently running is the November binary, whose gRPC gateway has no
`/marketplace/marketplace/v1/listing*` routes, so `chain-status` and `code/:code` answer
503 and every listing reports `chain.state: "unregistered"`. The keeper that mints codes
(`x/marketplace/keeper/listing.go`, from #207) is built into
`build/marketplaced-2026-12-03` and is waiting on the binary swap (#62), which needs the
owner's approval because it stops the chain.

**An attached project must therefore treat a code lookup as temporarily unavailable, not as
"this chain has no codes"** — which is exactly the failure direction `chain-status` was
built to expose. Do not cache a 503 as an empty registry.

---

## 2. Seam: the public catalog (the main loop)

Everything a buyer sees is readable without an account, because the storefront itself is
public. This is the seam an external project should build against first.

### `GET /api/marketplace/catalog`

Query parameters — every one is optional, unknown values are ignored rather than rejected
so a stale client cannot 400 a browse:

| Param | Type | Meaning |
|-------|------|---------|
| `page` | int ≥1 | 1-based page |
| `limit` | int 1–50 | `MAX_PAGE_SIZE` is 50 |
| `category` | one of `food, fashion, home, tech, agriculture, health, services, other` | filtered against the server's own `CATEGORIES` list |
| `kind` | `product` \| `service` | one shelf. `product` matches `{ kind: { $ne: 'service' } }`, which is deliberate: `kind` was added after the collection existed and older rows carry no field |
| `service` | slug `/^[a-z0-9_]{1,40}$/` | one job from the taxonomy (`cleaning`, `tailoring`, …) |
| `anchored` | `true` | only listings whose code the chain actually minted (`chain.state === 'active'`) |
| `seller` | full bech32 address | exact match, never a substring |
| `sellerId` | Mongo ObjectId string | exact match |
| `q` | string ≤80 chars | a code-shaped `q` (`/^MLC[LPS]?-[A-Z0-9-]{4,34}$/`) is an **exact** lookup on `chain.listingId`/`chain.sku`; anything else is a literal, regex-escaped substring match on title/description |
| `sort` | `new` (default) \| `oldest` \| `price_asc` \| `price_desc` | |

Response (all fields below are part of the contract):

```jsonc
{
  "ok": true,
  "listings": [ /* CatalogListing, see §2.1 */ ],
  "pagination": { "page": 1, "limit": 24, "total": 31, "pages": 2 },
  "categories": ["food", "…"],
  "conditions": ["", "new", "open_box", "used", "refurbished", "for_parts"],
  "kinds": ["product", "service"],
  "kind_counts": { "product": 24, "service": 7 },
  "currency": { "denom": "stake", "display": "MALL", "decimals": 6 }
}
```

`kind_counts` is a census over the *other* filters (minus `kind`), so a tab switch shows
what each shelf holds rather than what the current page holds. On a fresh chain it is
`{product: 0, service: 0}` — that is a real answer, not a failure.

### 2.1 The listing row — exact wire names

`toPublicListing` (`routes/marketplaceCatalog.js:361-457`) is the serializer, and this is
the literal shape on the wire, verified against the running backend on 2026-12-03. Names
are not uniform in case — the identity block is short camelCase, the `chain` block is
snake_case — so code against these, not against what sounds natural:

| Group | Fields |
|-------|--------|
| identity | `id` (Mongo id as string — the storefront's route key), `name` (the listing's title), `kind` (`"product"` \| `"service"`), `description`, `price`, `quantity`, `status` (`active`/`paused`/`removed`), `createdAt`, `updatedAt` (ISO strings or null) |
| seller | `seller` (best available display name: live shop name → name recorded at posting → account display name, `''` if none), `sellerAddress` (bech32, the escrow counterparty), `sellerProfile` (display name + avatar, or **null** when hidden via `profileVisibility` or the account no longer exists), `shop` (`{ shopName, tagline, location, logoUrl }` or null — summary only, full copy is `GET /store/:address`) |
| product half | `sku` (the seller's **own** shelf reference, `''` when unused — never the chain's code), `brand`, `condition`, `tags[]`, `attributes[]` |
| service half | `service` — an object for a job, **`null` for a product**: `{ type, label, unit, durationMinutes, scheduling, location, recurrence, leadTimeHours, deliverables[], area, glyph }`. `label` is the catalogue's name for the slug, falling back to the raw slug, so an unlisted job like `borehole_drilling` reads honestly. `unit`/`scheduling`/`location`/`recurrence` carry the same defaults the write schema (`utils/serviceTaxonomy.js`) applies |
| media | `media[]` (opaque upload names), `primaryImage`, `img` (chosen photo or default glyph — a service with no picture gets its job's glyph, never a generic box). Resolve through `src/services/assets.ts → resolveAssetUrl()`, not string concatenation |
| chain | `chain: { listing_id, sku, kind, state, content_hash, current_hash, chain_category, register_tx, retire_tx, verified_at, hash_matches }` |

About the `chain` block, which is what an integrator most often gets wrong:

- It is **a cache of a fact read back from a node**, never a field a client wrote. `state`
  is `unregistered` \| `pending` \| `active` and defaults to `unregistered` — on a catalog
  where nothing is registered yet, that is the normal answer, not an error.
- `content_hash` is what was anchored; `current_hash` is what **this copy** hashes to right
  now, computed server-side from the single definition in §4; `hash_matches` is the two
  compared. A stale anchor is reported, not hidden, and any surface showing a Mallchain
  code should carry that distinction.
- `verified_at` is the last moment a node was actually read to confirm the code — the
  difference between "the chain issued this" and "somebody typed this in".
- There is deliberately **no `rating`**: no review model, route or on-chain record anywhere
  produces one, so a number there would be fabricated. Do not synthesize one either.

`CatalogListing` in `mallchain-os-v14/src/services/marketplaceCatalog.ts:141` mirrors this
object and is the quickest way to type it, but the serializer above is authoritative if the
two ever disagree.

### 2.2 The supporting reads

- `GET /catalog/:id` → `{ ok, listing }`. 404 for a removed listing.
- `GET /catalog/store/:address` → one shop's public page:
  `{ ok, shop, sellerAddress, seller, listings, pagination, currency }` (verified live).
  Note `pagination`, not a bare `total`.
- `GET /catalog/service-taxonomy` → the vocabulary **the write schema is built from**, so
  a form that hardcodes its own unit list cannot drift into a 400. Returns
  `{ ok, units, scheduling, locations, recurrence, types[], counts{}, unlisted[] }`.
  `counts` is live listings per job slug; `unlisted` are slugs sellers used that the
  catalogue does not have yet — which is why `service.type` is not an enum.
- `GET /catalog/chain-status` → `{ ok, reachable, codes_minted,
  listings_in_catalog: { chain_anchored, not_anchored } }`, or **503**
  `{ ok: false, reachable: false, error, hint }` when the node did not answer. The
  distinction is the whole point: "nothing registered yet" and "node down" otherwise look
  identical from a Mongo document.
- `GET /catalog/code/:code` → `{ ok, code, chain, listing }`. The node is asked, so a code
  that exists only on chain still resolves, with `listing: null` — the honest "the chain
  knows this, this catalog does not". 404 `the chain has no listing code X`, 503 if the
  node is unreachable, 400 if the string is not code-shaped.

### 2.3 Rate limits, and the five response shapes

Browse routes run on `limiters.lenient`: 1200 requests / 15 min keyed on the account, and
anonymous callers fall back to the global 300-req/900s per-IP floor. A long sync loop must
read `RateLimit-Reset` and back off — those headers, plus `RateLimit`,
`RateLimit-Policy`, `Retry-After`, `X-RateLimit-*`, are in the CORS `exposedHeaders` list
(`backend/src/index.js:209-224`) precisely so a browser client can see them.

**`/api/marketplace` does not have one response shape, it has five, and `error` is sometimes
an object and sometimes a string.** Verified live 2026-12-03; a client that assumes one shape
will crash on another. Branch on `typeof body.error`:

| Where | Success | Failure |
|-------|---------|---------|
| `catalog`, `orders` routes (thrown `AppError`) | `{ ok: true, … }` | `{ error: { code, message, statusCode, timestamp, requestId, details? } }` |
| `GET /catalog/chain-status` **by design** | `{ ok: true, reachable: true, … }` | **503** `{ ok: false, reachable: false, error: "<string>", hint }` — unreachable is data, so it does not go through the error handler |
| `controllers/marketplaceEscrowController.js` (`/escrow`, `/escrow/:id`, `/escrow/broadcast`) | `{ success: true, … }` | `{ success: false, error: "<string>" }` |
| `middleware/requireAuth.js` (any protected route without a token) | — | `{ error: "missing auth token", code: "missing_token" }` (flat; also `bad auth token`/`malformed_auth_header`, `server configuration error`/`server_misconfigured`) |
| `middleware/maintenanceMode.js` (guard on the whole mount) | — | `{ ok: false, error: "maintenance_mode", message }` at **503** |

Never parse a raw driver message — the error handler strips anything that could echo a
document, and a 4xx message names the offending schema field on purpose.

---

## 3. Seam: the chain identifiers (stable across every project)

`x/marketplace/types/keys.go` + `codes.go` and `x/marketplace/keeper/listing.go` own the
namespaces, minted from one monotonic on-chain sequence:

| Code | Built by | Shape | Example |
|------|----------|-------|---------|
| listing id | `ListingID(seq)` | `MLCL-` + `seq` as **6 digits** + `-` + 2 check chars | `MLCL-000042-7Q` |
| product code | `ListingSKU(PRODUCT, category, seq)` | `MLCP-` + 3-letter segment + `-` + 6-digit seq + `-` + 2 check chars | `MLCP-FOO-000008-2M` |
| service code | `ListingSKU(SERVICE, category, seq)` | same, `MLCS-` | `MLCS-CLE-000007-QR` |

Rules an integrator can rely on, straight from the keeper:

- **Both halves of a pair always carry the same sequence number**, so `MLCL-000042-…` and
  `MLCP-FOO-000042-…` are the same listing by construction.
- The 3-letter segment is `CategoryCode(...)`: alphanumerics uppercased, non-alphanumerics
  dropped, first three kept, right-padded, and `GEN` when the input yields nothing. Its
  source is `chainCategoryOf()` (§4) — a **product's** category (`food` → `FOO`), or a
  **service's job slug** (`cleaning` → `CLE`). It is deliberately lossy: the sequence, not
  the letters, is what guarantees uniqueness.
- The 2 check chars come from a position-weighted Crockford-base32 sum, so a single mistyped
  character *and* an adjacent transposition both change the pair. A wrong copy of a quoted
  code fails loudly instead of resolving to someone else's product. `LooksLikeListingCode()`
  validates that shape — prefix, numeric sequence, recomputing check chars — and the keeper
  rejects a mistyped code in the tx rather than failing later as "not found".
- Codes never collide with the backend's order numbers (`MLC-YYMMDD-XXXXXXXX`), which is why
  the prefixes are three letters: a receipt can carry both and you can tell them apart by
  inspection.

Guarantees an attached project may rely on:

1. A code, once minted, is never reissued to another listing and never reused.
2. Either half of the pair resolves to the same record (§2.2).
3. Codes come from chain state, so **any** node — not only ours — answers for them:
   `GET :1317/marketplace/marketplace/v1/listing/{code}`, `/listing` (paged, filterable by
   seller and kind), `/listing_seq`. Those paths are the `google.api.http` annotations in
   `proto/marketplace/marketplace/v1/query.proto` and are part of the module ABI.
4. `listing_seq` is how you tell "the chain has minted zero codes" from "the module is not
   answering" — the same reason §1.1 and §2.2 exist.

The chain stores an opaque 64-hex `content_hash` and only checks its **shape**; it does not
compute it. So the hash is only evidence if both sides derive it the same way → §4.

---

## 4. Seam: the content hash (the verifiable promise)

One definition, shared by the browser that signs and the API that verifies:
`backend/src/utils/listingContentHash.js`, exporting `chainCategoryOf(listing)`,
`canonicalLines(listing)`, `listingContentHash(listing)`. The frontend reaches the same
result through `src/services/marketplaceProto.ts`; there is no third implementation.

Input is a `\n`-joined canonical block over: `kind`, chain category, title, description,
price, the seller's own `sku`, brand, condition, tags, the spec-sheet attributes, and —
for a service — the job terms (unit, duration, location, scheduling, recurrence, lead
time, deliverables, area).

Deliberately **excluded**, because none of it changes what a buyer agreed to: `quantity`
(anchoring a stock counter would un-anchor the listing on every purchase), `status`, the
fallback glyph `image`, `media` upload names (re-exporting the same photograph yields a
new filename), and seller/shop/timestamp bookkeeping.

Consequence for an integrator: re-exporting a photo will not break an anchor; changing a
price after anchoring **will**, and `services/marketplaceListingChain.js` then reports
`hash_matches: false` on the row. That `false` is the correct answer, not a bug to hide,
and any project displaying a Mallchain code should surface it the same way.

---

## 5. Seam: settlement — escrow, fulfilment, release

**Payment is always the buyer's act; release is always the chain's, and only after the
work is recorded.** That is the invariant #208 exists to hold, and an attached project
inherits it rather than re-implementing it.

Chain messages, from `proto/marketplace/marketplace/v1/tx.proto` (type URLs are the
`MSG_*` constants in `src/services/marketplaceProto.ts:49-58`):

| Message | Signer | Fields | Gate |
|---------|--------|--------|------|
| `MsgCreateEscrow` | buyer | `buyer, seller, amount, denom, description, dispute_window_seconds, listing_id, confirm_window_seconds, refund_window_seconds, require_fulfillment` | `require_fulfillment` turns the delivery gate on for this escrow |
| `MsgRegisterListing` | seller | `seller, kind, category, title, content_hash` | returns `listing_id` + `sku` (§3) |
| `MsgUpdateListing` / `MsgRetireListing` | seller | updater + `listing_id` (+`title`, `content_hash`) | re-anchoring is an explicit act |
| `MsgMarkFulfilled` | seller | `escrow_id, seller, note` | the delivery/completion record; `note` is bounded free text (tracking number, job summary) and becomes permanent |
| `MsgReleaseFunds` | **buyer** (`release_by` must be the escrow's buyer, enforced in the keeper) | `escrow_id, release_by` | refused on a gated escrow until fulfilment is recorded |
| `MsgCollectAfterWindow` | seller | `escrow_id, seller` | succeeds only once the buyer's confirm window elapsed with no dispute |
| `MsgRefundBuyer` | `requested_by` — must be the escrow's **seller** (keeper-enforced) | `escrow_id, requested_by` | returns funds to the buyer with the seller's agreement |
| `MsgClaimRefund` | **buyer** | `escrow_id, buyer` | returns funds **without** the seller's agreement, only once the seller let the delivery deadline pass |
| `MsgOpenDispute` | `opener` — the buyer | `escrow_id, opener` | freezes release (there is no `reason` field on the wire) |

Two rules that are not negotiable and that an external front-end must respect:

- **Non-custodial.** The backend never holds a mnemonic. The seller's and buyer's own
  client signs; `POST /api/marketplace/escrow/broadcast` and
  `src/services/marketplaceTx.ts` exist for that path. Any proposal to have the server
  sign instead is a different product and needs an explicit decision (§8).
- **The payout address comes from the account, never the request.** `payoutAddressOf()`
  (`routes/marketplaceCatalog.js:588`) decrypts it off the `User` document, and
  `POST /api/marketplace/orders` 403s if the body's `buyerAddress` differs from the linked
  wallet (`routes/marketplaceOrders.js:362-377`). An attached project cannot settle on
  behalf of a Mallchain account by naming an address — the account holder has to link one.

### 5.1 Receipt routes

`/api/marketplace/orders` (all require a session): `GET /` (own orders, `?status=`),
`GET /:id` by server-issued order number, `POST /` to record a purchase whose escrow
confirmed, `PATCH /:id` for status moves along `TRANSITIONS`:

```
processing → shipped | disputed
shipped    → transit | disputed
transit    → delivered | disputed
disputed   → delivered | cancelled
delivered, cancelled → terminal
```

`POST /` is idempotent three ways — by `createTxHash`, by `escrowId`, and by receipt
fingerprint inside a 10-minute window — so a double-click or a reload between broadcast and
record writes one receipt (`created: false` on a repeat). Amounts are exact integers:
`marketplaceTokenBaseUnits()` gives 6-decimal base units and the server rejects a `total`
that does not equal `Σ price×qty` to the micro-unit, with no tolerance. Read that as:
**compute totals in base units, never in floats.**

---

## 6. Seam: the client modules (import these instead of re-wrapping fetch)

The frontend's service layer is already split by concern — one file per job, which is why an
external project can take the reads without taking the signing.

| Module | Exports | Use for |
|--------|---------|---------|
| `marketplaceCatalog.ts` | `marketplaceCatalog` — `list` `get` `mine` `manage` `create` `update` `remove` `shop` `saveShop` `shopPage` `serviceTaxonomy` `chainStatus` `resolveCode` `attachChainCode`, plus `formatMarketplaceToken`, `marketplaceTokenBaseUnits`, `MARKETPLACE_TOKEN_DECIMALS`, and every response type (`CatalogListing`, `ListingInput`, `ServiceTaxonomyResponse`, `ChainStatusResponse`, `CodeLookupResponse`, …) | catalog reads + typed row definitions |
| `marketplaceApi.ts` | `marketplaceApi.getEscrow/listEscrows`, `ChainEscrow`, `escrowRequiresFulfillment`, `escrowUnix` | escrow reads |
| `marketplaceOrders.ts` | `marketplaceOrders`, `OrderStatus`, `LocalOrder`, `mintLocalOrderId`, `mergeOrders` | receipts, incl. the device-local row used when the order service is unreachable |
| `marketplaceTx.ts` | `createEscrow`, `registerListing`, `updateListing`, `retireListing`, `markFulfilled`, `collectAfterWindow`, `claimRefund`, `releaseFunds`, `openDispute`, `MarketplaceTxError` | signing the messages |
| `marketplaceProto.ts` | the `MSG_*` type URLs, one `Msg*Value` interface each, `LISTING_KIND`, `createMarketplaceRegistry()` | any project signing with its own cosmjs client — this registry is what makes the Amino/proto marshalling correct |

None of the five imports the store, the router or React — that is what makes them reusable.
Their real dependency footprint, so nobody is surprised: `marketplaceCatalog.ts`,
`marketplaceApi.ts` and `marketplaceOrders.ts` import only `./api`; `marketplaceProto.ts`
imports only `@cosmjs/proto-signing` + `@cosmjs/stargate`; `marketplaceTx.ts` additionally
pulls `./config`, `./gasEstimation`, `./broadcastWithRetry`, `./txConfirmation` and
`cosmjs-types` — i.e. take the node/broadcast helpers with it, or re-implement that one file.

That is the cheapest working loop: another TypeScript app can install these five files,
point `api.ts`'s base at the same backend, and get the whole catalog and settlement surface
without copying a component. `ListingKind`, `ServiceDetail` and `ChainAnchor` are exported
from here too, so a product/service split cannot drift.

---

## 7. Seam: the React components — possible, not standalone

The storefront's look is `src/features/marketplace/`
(`Marketplace.tsx`, `ListingDetail.tsx`, `SellerShop.tsx`, `ShopForm.tsx`,
`ListingForm.tsx`, `ProductMedia.tsx/.css`, `serviceTerms.ts`). Import them into a
different app and you inherit four Mallchain-internal dependencies, all of which are real
coupling and worth knowing before planning around them:

> **2026-12-04:** Mallchain's storefront no longer mounts `ShopForm` itself — the "My
> shop" CTA redirects to the marketplace main website (`VITE_MARKETPLACE_SITE_URL` in
> `config.ts`), because shops are created on the storefront side, not in the wallet app.
> The backend `shop`/`saveShop` seams are unchanged and open to a session; `ShopForm.tsx`
> stays in the tree as exactly the vendable shop-management form described below.

- `src/store/store.ts` — the components read and commit to the app's singleton store
  (`useStoreVersion`, cart, auth, wallet).
- `src/components/ui.tsx` — `Modal`, `StatusChip`, `Stepper`, and the toast API
  (`toast`/`toastKind`/`toastAction`, kinds `success | error | info | warning`).
- `src/services/api.ts` + `assets.ts` — session headers and media URL resolution.
- `ProductMedia.css` + `styles/public-pages.css` — the visual system itself.

So: **the same picture is reusable, but as a vendored set (these 7 files + those 4
dependencies), not as a package.** For a project that wants the look without the coupling,
the supported route is to build its own components on §2 and §5 and reuse
`resolveAssetUrl` semantics. No Mallchain behaviour changes either way.

---

## 8. What an external origin still cannot do — and each is an approval item

Stated plainly, because "leave a loop" must not become "open the door":

1. **Server-to-server writes do not exist today for marketplace.**
   `backend/src/middleware/apiKeyAuth.js` is implemented and imported at `index.js:21`,
   but it is mounted only on `/metrics` and `mallwallet/routes/treasury.js`. Every
   marketplace write route uses `middleware/requireAuth.js`, which accepts a session JWT in
   `Authorization: Bearer <jwt>` **or** the auth cookie — cookie-auth'd state-changing calls
   additionally have to clear `csrfProtection`, bearer ones do not (`requireAuth.js:29-37`
   explains why: a header cannot be attached cross-site, a cookie can). So the honest
   options are: the flow runs in the user's own browser with their Mallchain session, or an
   API-key scope gets mounted on these routes. **The second is a security change and needs a
   decision** — which scopes, whose accounts, what IP allowlist (`apiKey.isIpAllowed`), what
   key issuance and rotation — rather than being wired up to make a demo work.
2. **Browser calls from a new origin are blocked by CORS in production.**
   `origin: getAllowedOrigins()` (`config/index.js:478`) = `FRONTEND_URL` +
   `CORS_ORIGINS`, plus any localhost only when `isProduction` is false. Adding a third
   origin is an env/deploy change, not a code change — and it must be paired with a decision
   about `credentials: true`, which is already on. Server-to-server calls are unaffected by
   CORS and work against the routes in §2 right now.
3. **Direct node access from a browser needs a proxy.** LCD `:1317` does not send CORS
   headers, which is why the explorer goes through a backend proxy. An attached front-end
   should read the chain through §2.2 rather than :1317 directly.
4. **Product media uploads are session-scoped.** `POST /api/upload/product` and
   `POST /api/upload/products` (`backend/src/routes/upload.js:187,201`, mounted at
   `index.js:620`) both require `auth`; the files are then served from the same tree under
   `/api/uploads/…` (`index.js:492`) and `/uploads/…`. A third-party catalog that holds its
   own images is fine, but then it owns the URL resolution `assets.ts` normally provides.
5. **KYC/wallet-link prerequisites carry over.** `requireLinkedWallet()` in
   `Marketplace.tsx` gates the sell form and checkout on the account having a linked wallet;
   the API enforces the same thing (§5). An external front-end will see 403s with the
   message "Link a wallet to your account before ordering" and must send the user to
   `/wallet/connect` rather than retry.

---

## 9. Stability promises (what the attach side may rely on)

- Additive only: new optional query params and new response fields may appear; nothing in
  §2.1's field groups, §3's namespaces, §5's message fields, or §5.1's transition map will
  be renamed, retyped or removed without a version bump announced here.
- `currency.denom` stays `stake` with `display: "MALL"` and `decimals: 6` — the denom is
  the chain's, the display is a presentation decision, and the three are sent together so
  no client hardcodes one of them alone.
- Envelopes are frozen **per surface**, as recorded in §2.3: `ok` on the catalog and orders
  routes, `success` on the three escrow routes, flat `error`/`code` from the auth guard.
  Those are existing behaviour an attachment depends on, so none of them will be "unified"
  without notice; if a shape is added it will be listed here first.
- `kind` semantics are frozen as `{ $ne: 'service' }` for products, so pre-`kind` rows keep
  appearing on the product shelf instead of vanishing from history.
- Codes already on a listing stay valid across a node restart; `/catalog/chain-status`'s own
  hint says so, and the read-back in `marketplaceListingChain.js` is the enforcement.

## 10. Do-not-touch list

Anything that would make Mallchain's marketplace behave differently for Mallchain users is
out of scope for an attachment: the guest-browse policy, the fulfilment gate, the
account-linked payout rule, the non-custodial signing path, the idempotency layers, the
maintenance guard, and the CSRF/session model. If an integration needs one of them relaxed,
that is a product decision for the owner — raise it, don't route around it.
