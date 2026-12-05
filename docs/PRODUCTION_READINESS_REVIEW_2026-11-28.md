# Mallchain production-readiness review — 28 November 2026

## Result

The public frontend was corrected where it overstated current capabilities. This is not a production-launch sign-off: source review found settlement, payment and trust gaps that copy alone cannot fix. No Mallchain application service was started, no transaction was broadcast, Vault was not unsealed, and nothing was deployed or published during this review.

## Changes made

- The marketplace is guest-browsable, including public shops, while checkout, orders, seller listings, uploads, release and disputes require an account. Local cart and wishlist use remains available to guests. Account-owned actions share one guard (`mallchain-os-v14/src/features/marketplace/Marketplace.tsx:224`), and protected panels close after session lapse.
- Marketplace prices use exact six-decimal MALL arithmetic. Cards, details, shops and cart totals show the settleable amount; checkout sums integer base units, and frontend, API and model validation reject finer or non-positive prices. Cart line totals avoid floating-point multiplication and retain at least two decimal places. Legacy incompatible rows remain visible and are refused before mnemonic or signature access (`marketplaceCatalog.ts:119-157`; `backend/src/utils/marketplaceAmount.js`).
- Checkout validates the whole basket before requesting a mnemonic. Unavailable products, invalid quantities, incompatible prices and missing seller addresses stop the purchase. If a later seller fails after an earlier escrow is locked, completed orders remain visible and only their cart lines are removed; retrying cannot duplicate those escrows. Success copy now says funds remain in escrow until buyer release or seller-approved refund (`Marketplace.tsx:416-560`).
- Listing details distinguish a token price from escrow custody: checkout escrows the displayed per-unit amount, and escrow is created at checkout rather than implied to exist while browsing (`ListingDetail.tsx:89-117`).
- Disputed orders explain that nothing resolves automatically. The explicit buyer release action reads chain status and `ReleaseTime` before requesting a mnemonic, refuses released/refunded/wrong-buyer escrows, and blocks a future release time without signing. The chain independently enforces the same window (`Marketplace.tsx:645-710`; `x/marketplace/keeper/escrow.go:133-224,243-276`). Gas remains separate from escrow.
- Order receipts are account-owned records, not custody. Dedupe by public escrow ID or create transaction no longer discloses another account's receipt; it returns 403. Receipt totals must equal the line items in integer base units, and escrow amounts are checked exactly. A receipt cannot become `delivered` without a successful on-chain `MsgReleaseFunds` for that escrow and buyer; RPC unavailability fails closed (`backend/src/routes/marketplaceOrders.js:204-267,391-433,542-597`).
- Shared Terms, Privacy, Tokenomics, Documentation and Security content backs public routes, acceptance dialogs and direct landing-page links. Static HTML metadata no longer promises “instant M-Pesa top-up” or advertises an unverified GitHub profile.
- MLCNS, MLPTS and MALL are distinguished across the marketplace, shared configuration and whitepaper. MLPTS uses a configured platform peg, not a live market quote. Automatic shopping rewards, merchant fee discounts, USSD, checkout plugins, low-bandwidth checkout and direct MLPTS-to-KES redemption are not advertised as available.
- Browser WASM deployment and execution fail closed with `WASM_CLIENT_INCOMPATIBLE` (`wasmTx.ts:11`). The former standard-CosmWasm client did not match this chain's custom `marketplace.wasm.types.v1` messages or `_instantiate`/`_execute`/`_query` ABI. The remaining lab only inspects local files. It checks the actual 256 KiB limit and custom host signatures (`wasmInspect.ts:386-394`; `x/wasm/keeper/wasm_vm.go:15-16`). The unused memory-page constant is not described as an enforced cap.
- Contract offers are described as off-chain Mallchain records, not on-chain permissions. The command palette no longer offers deployment. Public documentation no longer advertises an upload workbench.
- Node downloads report each artifact independently, identify combined-bundle fallback, use `SHA256SUMS.txt`, disclose committed-genesis fallback, and state that no stable public peer is currently available. Validator instructions put `CREATE_VALIDATOR.sh` before operator application.
- Economy fallback responses preserve the chain-read error. The stale countdown fixture now supplies circulating supply and asserts issuable headroom, not lifetime supply minus a monthly counter (`backend/src/routes/economy.js:145-201`).

## Evidence-backed limitations

MLCNS purchase crediting is blocked in production as written. `creditMlcns()` rejects when the faucet is disabled in production (`backend/src/services/faucetService.js:253-258`); confirmed fiat buys call it at `backend/src/routes/buy.js:475`, and Mallpoints conversion calls it at `backend/src/routes/mallpoints.js:309`. The faucet is explicitly hard-disabled in production (`faucetService.js:49-56`). These flows must not be described as production-verified until an authorized production settlement path exists and is tested.

Source review found no evidence of an independent audit, paid public bug bounty, ODPC certification, verified private security mailbox, canonical public source repository, public verified-seller badge/filter, automatic purchase reward or merchant fee benefit. Liquidity is a reconciled off-chain net-margin ledger, not an AMM, segregated bank reserve or independently audited fund. No claims of those properties are made on the reviewed pages.

## Verification completed

- Frontend suite: **113 passed, 1 skipped; 1,974 tests passed, 8 skipped, 8 todo**.
- Final backend suite: **150 passed; 1,724 tests passed**. It ran with `--runInBand --forceExit` because of known lingering Jest handles; all tests were reported before forced termination.
- Focused receipt/emission regressions: **3 suites / 83 tests passed**. The marketplace component suite passed **26 tests**.
- `npm run build`, including `tsc --noEmit`, passed. Chunk-size warnings remain: **829.29 kB** for `index` and **1,053.01 kB** for `txConfirmation`.
- The rebuilt bundle contains the corrected checkout and dispute phrases and no legacy denomination labels or browsing-time escrow claim. Reviewed source and documentation were checked for the same stale terms.
- `git diff --check` passed for the reviewed files. A repository-wide check still reports an unrelated pre-existing blank line at EOF in `backend/src/__tests__/adminReconciliationWithdrawals.test.js`.
- Final network-isolated `file://` checks with mocked APIs and reviewed screenshots confirmed guest listing details, checkout-created escrow, disputed-order release, and the eight-second warning blocking future chain `ReleaseTime` before signing. Earlier screenshots covered landing, commerce, tokenomics, security and marketplace routes. Guest “Sell an item” redirects to sign-in without a listing dialog. Expected local asset/API/websocket errors were not production defects.
- Live-load tests remain skipped because `LOAD_TEST_API_URL` is unset and services are intentionally stopped. No live chain, API, payment or settlement success is claimed.

## Operational caveat

All user-owned Mallchain application processes are stopped, and both health-guard cron entries remain commented out. Root-owned system MongoDB on 27017 and Cloudflared remain active because passwordless sudo was unavailable. Stopping them requires an authorized operator to run:

```sh
sudo systemctl stop mongod.service cloudflared.service
```

They must also be disabled if the stop must survive reboot. No commit or push was made.
