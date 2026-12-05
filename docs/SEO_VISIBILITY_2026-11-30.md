# Search visibility for mallchain.network — 2026-11-30

## What was observed before the changes

- `https://mallchain.network/` served the app shell only: a `<div id="root">` with no text. Google can
  render JavaScript, but Bing, DuckDuckGo, Yandex and most link-preview crawlers do not.
- DuckDuckGo (Bing index) already returned `mallchain.network` first for `mallchain network`, so the
  domain is not blocked; the gap was content depth and product-term coverage.
- The same search for `mallcoin` returned only unrelated exchange pages (Binance, Bitget, Etherscan
  tokens named "Mallcoin"); the same for `mallpoints` returned nothing from this site.
- `sitemap.xml` listed five URLs that were all hash routes (`/#/landing`, `/#/help`, …). Search engines
  drop the fragment, so all five collapsed to `/` — a low-quality sitemap.
- `https://www.mallchain.network/` answered **522** from Cloudflare: the hostname is proxied but the
  origin has no usable `www` vhost, so every `www` visit is an error page.
- The apex is Cloudflare-proxied (`cf-cache-status: HIT`, `cache-control: max-age=0, must-revalidate`),
  so HTML changes can sit in the edge cache until it is purged.

## Hosting state change — 2026-11-30, 20:19 UTC (re-measured)

The site is **not served from Namecheap any more, and it is not served from anywhere else yet**. Every
probe of the apex returns the same empty 404:

```
https://mallchain.network/            404  content-length: 0
https://mallchain.network/index.html  404  content-length: 0
https://mallchain.network/sitemap.xml 404  content-length: 0
https://mallchain.network/mallcoin/   404  content-length: 0
server: cloudflare   cf-ray: …-MRS
```

- `https://api.mallchain.network/api/health` is **200**, so the Cloudflare Tunnel (`cloudflared`, root
  systemd unit, token-based remote config) is up. An empty-body 404 for every path is the tunnel's
  `http_status:404` catch-all: the tunnel has a public hostname for `api` but none for the apex.
- The local nginx on this machine still serves an **Aug-27 build** at `/var/www/mallchain` (title
  "Mallchain Mission Control", `index-BCYH81LI.js`) — but nothing routes the apex to it, and the
  directory is owned by `www-data`, so it cannot be updated without sudo.
- Cloudflare now answers `/robots.txt` with its own managed content-signals policy (no `Sitemap:`
  line), overriding the `robots.txt` in the build.
- Cloudflare Analytics (owner screenshot, 23:19–23:26 EAT) shows the apex rows with **Cache status
  `None`** while `api` is `Dynamic`. `None` means edge-generated: the request never reaches a DNS
  origin, so the tunnel is not the apex handler. Workers & Pages lists exactly one application —
  a Worker named `shiny-flower-9cd2` with routes `mallchain.network` + one other and no assets
  deployed. That Worker is what returns the empty 404.
- `www.mallchain.network` still answers **522**; it is not pointed at the tunnel either.

So the remaining step is not "upload to cPanel" — it is "give the apex an origin". Two supported ways,
in order of preference.

## What this build changes

1. **The home page now contains real, visible text before JavaScript runs** — headline, ecosystem
   sections, and a visible FAQ about Mallchain, Mallcoin (MLCNS), Mallpoints (MLPTS), accounts and the
   app. React mounts into `#root` and replaces this shell on first paint, so JavaScript users see the
   normal app. Nothing is hidden from users: the text is what a visitor without JS (or a crawler)
   actually reads.
2. **Two permanent pages exist for the product names**, with real URLs rather than hash routes:
   - `/mallcoin/` — MLCNS vs MALL vs MLPTS, where the live rate is shown, buying and conversion.
   - `/mallpoints/` — earning, the configured peg, conversion windows, spending on campaigns.
   Both are plain HTML + one shared stylesheet (`/learn.css`), no JavaScript.
3. **Structured data** now includes Organization (with support contact), WebSite, WebPage and FAQPage
   on the home page, and WebPage + BreadcrumbList + FAQPage on each product page. FAQ answers match the
   visible text exactly.
4. **Title and description** mention Mallcoin and Mallpoints, not just the network name.
5. **`sitemap.xml` lists only real, canonical URLs**: `/`, `/mallcoin/`, `/mallpoints/`, with `lastmod`.
6. **A 1200×630 PNG social card** (`/og-image.png`) replaces the SVG in `og:image` / `twitter:image`,
   because most social crawlers do not render SVG previews.
7. **IndexNow** key file (`/40a122af5254fe9bcc4b299f760cafad.txt`) and `scripts/indexnow-ping.mjs` for
   Bing, Yandex, Seznam and Naver. Google does not use IndexNow.

## Deploy checklist (owner actions)

### Path A — Cloudflare Pages (recommended: no server on this PC, nothing to keep running)

1. Cloudflare dashboard → **Workers & Pages** → Create → Pages → **Upload assets**. Drop
   `mallchain-frontend-production-<timestamp>.zip`. The zip already has `index.html` at its root, plus
   `_headers` (MIME-sniffing off, hashed assets immutable, `sw.js` no-cache), `/mallcoin/`,
   `/mallpoints/`, `robots.txt`, `sitemap.xml`, `og-image.png` and the IndexNow key.
2. Project → **Custom domains** → add `mallchain.network`. Cloudflare asks whether to move the DNS
   record — accept; the proxied record then points at Pages instead of the old origin.
3. Add `www.mallchain.network` as a second custom domain, or add the 301 Redirect Rule from the
   section below so `www` never reaches an origin.
4. Zone `mallchain.network` → Caching → Configuration → **Purge Everything** (the apex is proxy-cached
   and currently returns a cached 404).
5. Optionally disable Cloudflare's managed `robots.txt` (Security → Bots / AI Crawl Control) so the
   build's `robots.txt`, which carries the `Sitemap:` line, is served instead.
6. Verify:
   - `curl -s https://mallchain.network/ | grep "Mallchain is a blockchain network"` returns text.
   - `curl -sI https://mallchain.network/og-image.png` is 200 and `image/png`.
   - `curl -s https://mallchain.network/sitemap.xml` shows the three real URLs.
   - `curl -s https://mallchain.network/40a122af5254fe9bcc4b299f760cafad.txt` returns the key.
7. Run `node scripts/indexnow-ping.mjs` once the key file is reachable. It refuses to submit if the key
   is not live and prints the HTTP status from api.indexnow.org.

### Path B — keep the tunnel, add an apex hostname (works today, depends on this PC being on)

1. Zero Trust → Networks → Tunnels → the running tunnel → Public Hostnames → **Add**:
   hostname `mallchain.network`, service `http://localhost:8080`.
2. Serve the new build on that port from the repo, e.g.
   `python3 -m http.server 8080 --bind 127.0.0.1 --directory mallchain-os-v14/dist`
   (a user-space process; do not reuse `/var/www/mallchain`, which is the stale Aug-27 build and needs
   sudo to change).
3. Do **not** also switch the apex DNS record to a Pages project — pick one origin.
4. The tunnel's catch-all stops returning 404 as soon as the public hostname exists; then purge the
   edge cache and run the same verification curls as Path A step 6.

## Google Search Console (required; cannot be done from this machine)

Google only re-crawls quickly when the domain is verified and URLs are submitted.

1. Open `https://search.google.com/search-console` → Add property → **Domain** → `mallchain.network`.
2. Verify with a DNS TXT record in Cloudflare DNS (recommended), or upload the HTML verification file
   to the site root (it is a static file, so it can ship in the Pages deployment).
3. Sitemaps → submit `https://mallchain.network/sitemap.xml`.
4. URL Inspection → paste each of `https://mallchain.network/`, `/mallcoin/`, `/mallpoints/` →
   **Request indexing**.
5. Expect days to weeks for new URLs; brand-name ranking improves fastest once the home page is
   indexed with the brand in the title.

## Bing Webmaster Tools

1. `https://www.bing.com/webmasters` → Add site (import from Google Search Console is fastest).
2. Submit the sitemap; IndexNow submissions arrive through the same console.

## Fix the www 522

`www.mallchain.network` is proxied and points at an origin that does not serve that hostname (currently
522). Once the apex has a working origin (Path A or B), do one of:

- **Redirect Rule (recommended, no second origin)**: Cloudflare → Rules → Redirect Rules → new rule,
  `Hostname equals www.mallchain.network` → static redirect to `https://mallchain.network` +
  path/query, status 301, preserve query string.
- Or add `www` as a second custom domain on the Pages project (Path A) and let Pages answer it.

Search engines treat `www` and apex as one site only when one redirects to the other; a 522 on `www`
wastes crawl budget and shows an error page to anyone who types it.

## Honest expectations

- Ranking for the bare word **mallcoin** is contested by exchanges quoting unrelated tokens with the
  same name. The reachable targets are "Mallcoin Mallchain", "Mallchain Mallcoin", "MLCNS",
  "Mallpoints Mallchain" and the brand itself.
- Search position also depends on backlinks and profile links. The Organization structured data
  currently lists `https://x.com/mallchain` in `sameAs`; if the project uses other official profiles
  (X, GitHub, LinkedIn), add them there and to the footer so crawlers can connect the identities.
- No amount of metadata guarantees ranking; the deterministic improvements here are crawlability
  (real HTML, valid sitemap), index requests, and correct canonical/redirect behavior.
