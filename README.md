# Sunset & Sail Travel — website

A static, AI-readable website for a cruise and travel agency. One data file, `data/bundles.json`, is the single source of truth: `build.js` turns it into the page, the machine-readable files for search engines and AI assistants, and the data behind two small API functions.

"Sunset & Sail Travel" is a working title and the data is currently mock data.

## How it fits together

```
data/bundles.json ─┐
schemas/           ─┼─►  node build.js  ─►  dist/                (the website)
index.html (template)┘                  └►  generated/           (data for the functions)
```

`index.html` is a template: `<!-- BUILD:name -->…<!-- /BUILD:name -->` markers are filled from `bundles.json`. Nothing in `dist/` or `generated/` is edited by hand; both are rebuilt on every build and are not committed.

## What the build produces (`dist/`)

| File | Purpose |
|---|---|
| `index.html`, `style.css`, `script.js` | The page: featured cruise with a switcher for other bundles, price estimator, hotel + air bundles, FAQ, packing list, quote form |
| `robots.txt`, `sitemap.xml` | Crawler rules and sitemap (AI policy comes from `bundles.json` → `crawlers`) |
| `llms.txt`, `ai.json`, `media-kit.json` | Summaries and facts for AI assistants and press |
| `data/bundles.json`, `schemas/` | Public copy of the data (private fields removed) and its schema |
| `variants/` | Not-indexed previews of the other three layouts (hero or hero-band × air badge on or off) |

The live page is the layout named in `bundles.json` → `build.productionVariant`.

## Prices and validity

Every price carries an as-of date and a valid-through date. When a price expires, the page withholds the number and the button reads "Request current pricing"; the API does the same. Cruises can be hidden or shown by `active` and `activeWindow`. The service fee is mandatory and counted inside every advertised price.

## API (Netlify functions in `functions/`)

| Route | Function | What it does |
|---|---|---|
| `GET /v1/bundles`, `/v1/bundles/{id}` | `bundles.js` | Current bundles; expired prices are stripped and departed sail dates dropped at request time |
| `POST /v1/quote-requests` | `quote-requests.js` | Validates a quote request (consent required, honeypot field `website`), re-checks the visitor's price estimate against the data, and delivers it |

Delivery uses Microsoft 365 (`MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_SENDER`, optional `QUOTE_TO`) or, if those are not set, a webhook (`QUOTE_WEBHOOK_URL`). With neither, the function answers 503 and the page falls back to the visitor's email app. Nothing is stored. An optional acknowledgement email to the visitor is configured in `bundles.json` → `quoteForm.ackEmail` and is off by default.

## Repository layout

```
index.html  style.css  script.js     page template, styles, estimator and form
build.js                             builds everything from data/bundles.json
netlify.toml                         build command, API routes, headers
package.json                         command shortcuts
data/bundles.json                    the data (the only file the client edits)
schemas/bundles-v1.json              rules bundles.json must follow
agents/media-kit.json                source for the published media kit
functions/                           the two API functions
scripts/price-status.js              days left on each price window
tests/e2e.py                         browser test
img/featured/                        cruise photos
assets/                              founder photo, logo, share image
.github/workflows/                   ci.yml, weekly-sweep.yml
```

## Commands

```
node build.js                        preview build: warnings only, all four layouts
node build.js --mode=production      launch gate (below)
node build.js --now=2026-12-15       build as if it were that date
node build.js --out=dist --no-variants
npm run build | build:production | check | price-status
```

Node 20 or newer; there are no dependencies. The browser test (`tests/e2e.py`) needs Python with Playwright: build, serve `dist/` on port 8765, then run `python3 tests/e2e.py <a date inside the price window>`.

## Launch gate

`--mode=production` fails while `mockData` is `true`, any `[…]` placeholder or the `.example` domain remains in `bundles.json` or anything published, a price has expired, or `serviceFee.amountUsd` is empty. A failed build writes nothing.

`REVIEW_BUILD=true` (set in `netlify.toml` for private client review) turns the gate off and makes every page `noindex` with a `robots.txt` that disallows all crawlers. Remove it to launch. Any non-production Netlify build (branch deploys and previews) is also `noindex`.
