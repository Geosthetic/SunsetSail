# Who does what

## Client (business owner) — edit ONE file: `data/bundles.json`
Everything visitors and AI assistants see is generated from this file. A production build refuses to deploy while any `[…]` placeholder or the `.example` domain remains anywhere in what it publishes. (While the client is reviewing the mock-data site, the developer runs it in private review mode, which switches that check off and hides the site from search engines; see *Private review mode* below. The check applies again at launch.)

| Section | What you enter |
|---|---|
| `mockData` | Set to `false` only when every placeholder below is real |
| `site` | `name`, `tagline` (the headline at the top of the page, also in the media kit), `baseUrl` (your real domain, e.g. `https://www.yourdomain.com`), `description` (one sentence, 20–160 characters; used for search results and AI summaries), `pageTitle`, `socialDescription` and `ogImage` (the preview shown when the site is shared). Changing `baseUrl` updates every link the site publishes |
| `founder` | `name`, `title`, `bio_short` (About section, first paragraph), `approach` (About, second paragraph), `credentials` (host agency, CLIA, seller-of-travel numbers), `experience` (e.g. "12 years planning cruises"), `photoUrl` (a path such as `/assets/founder-headshot.jpg`) + `photoAltText` |
| `contact` | Phone, quote email, privacy email, address, `responseTime` (e.g. "within 1 business day" — printed on the page, the form confirmation and AI files) |
| `organization` | Legal name (e.g. "… LLC"), logo path (e.g. `/assets/logo.png`), price range, social profile links (`sameAs`), languages you actually serve customers in (`contactLanguages`), areas of expertise (`knowsAbout`). `areaServed` stays `["US"]` |
| `serviceFee.amountUsd` | The mandatory advisor fee amount (it is already counted inside every advertised price) |
| `featuredCruises[]` | Per cruise: `anchorPrice.amount`, `asOf`, `expires`, `basis`, the price deltas in `priceAdjustments`, `estimateBreakdownDefault` (must add up to the anchor), `sailDates`, `image`, `summary`, `includes`. Visibility: `active` and `activeWindow` (start/end dates). The cruise with `lead: true` shows first; any other active cruise gets its own switcher button |
| `estimatorLabels` | Display names for every airport, cabin, etc. used in `priceAdjustments` — add a label when you add a new airport, or the build stops |
| `hotelAirBundles[]` | `name`, `summary`, `fromPrice`, `asOf`, `expires` |
| `priceValidity` | `priceDataAsOf`, `priceDataValidTo` (= the earliest expiry above) |
| `packingList` | Categories and items shown in the Packing List drawer |
| `faq` | Questions and answers — rendered on the page and in the search-engine FAQ data from this one place |
| `dataHandling` | Retention days and consent wording |
| `quoteForm.ackEmail` | Turn on the automatic "we received your request" email (`enabled: true`) and approve its wording. Needs the Microsoft 365 setup below |
| `crawlers` | `aiPolicy`: `allow` (AI assistants may read and learn from the site) or `block`. Generates `robots.txt` |
| `build.productionVariant` | `hero`: `band` or `hero`; `airBadge`: `true`/`false` |

**Files you supply (not in `bundles.json`):** the founder photo at the path in `founder.photoUrl` (e.g. `assets/founder-headshot.jpg`), the logo at `organization.logoUrl` (`assets/logo.png`), the share-preview image at `site.ogImage` (`assets/og-featured-cruise.jpg`), and each cruise image at `featuredCruises[].image.src` (e.g. `img/featured/<id>.webp`). Each path must match what `bundles.json` says. Until the files exist the build warns and the page shows placeholders. The mock data currently uses one of the stock photos already in `img/featured/`; replace it with the cruise line's own photo, with rights confirmed.

**Every ~14 days:** the weekly sweep opens/updates one GitHub issue titled "Price refresh due".
Update prices + `asOf` + `expires` in `data/bundles.json`, commit. The site rebuilds itself.
**If you do nothing:** on the expiry date prices disappear and buttons read "Request current pricing". After launch, production builds refuse to deploy with an expired price.
**Featured window ending:** the issue also lists featured cruises whose `activeWindow` closes within 14 days. A static site drops them at its next deploy, so commit (or trigger a deploy) after the window ends.

Client also supplies (outside the code): host-agency / CLIA / seller-of-travel registration details, supplier photo rights, and the decision on the service fee vs. the host agency's exemption rules.

## Developer
| Area | Files |
|---|---|
| Build, gates, variants | `build.js`, `schemas/bundles-v1.json` |
| Page, styles, behaviour | `index.html` (template with `BUILD:` markers), `style.css`, `script.js` |
| API | `functions/bundles.js`, `functions/quote-requests.js`, `netlify.toml` |
| Generated on every build — never hand-edit | `dist/` (page, `llms.txt`, `ai.json`, `media-kit.json`, `robots.txt`, `sitemap.xml`, JSON-LD) and `generated/` (data bundled into the functions) |
| Private review mode | `netlify.toml` has a `[context.production.environment]` block setting `REVIEW_BUILD = "true"`. While it is there, the production build skips the launch gate, and every page is `noindex` with a `robots.txt` that disallows all crawlers, so the client can review mock data at the real address (not password-protected: anyone with the link can open it). **At launch: delete that block**, replace the mock data and set `mockData` to `false`. If the flag is left on after `mockData` is `false`, the build prints a warning |
| Automation | `.github/workflows/ci.yml`, `weekly-sweep.yml`, `scripts/price-status.js` |
| Tests | `tests/e2e.py` (browser test; serve `dist/` on port 8765 and pass a date inside the price window) |
| Audit history | `doc/AUDIT_LOG.md` (40 entries) |
| Guides | `doc/on_Github.odt`, `doc/on_Netlify.odt`, `doc/on_Other_Platforms_and_Software.odt` (setup and workflow), plus the Project Directory Map |
| Secrets / env (Netlify) | Microsoft 365 delivery: `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_SENDER`, optional `QUOTE_TO`. Or generic: `QUOTE_WEBHOOK_URL`. |
| Secrets (GitHub, optional) | `ALERT_WEBHOOK_URL` (urgent price alerts: a Slack incoming-webhook URL, or a Discord webhook URL with `/slack` added to the end, because the alert is sent in Slack's format), `NETLIFY_BUILD_HOOK` (weekly rebuild so departed sailings and closed featured windows drop off without a commit) |

## Commands
- `node build.js` — preview build (warnings only) + all four variants in `dist/variants/`
- `node build.js --mode=production` — launch gate (this is what Netlify runs; with `REVIEW_BUILD=true` set, the gate is off and the site is private)
- `npm run build`, `npm run build:production`, `npm run check`, `npm run price-status` — shortcuts for the commands above and `scripts/price-status.js`
- `node build.js --now=YYYY-MM-DD` — build as if it were that date (testing price windows)

## Microsoft 365 quote delivery (one-time, done by the client's M365 administrator)
1. In Microsoft Entra (Azure AD) register an application; create a client secret.
2. Grant the application permission **Mail.Send** (Microsoft Graph, *Application*) and give admin consent.
3. Restrict it to the one mailbox (e.g. quotes@yourdomain) with an Exchange application access policy, so the app cannot send as anyone else.
4. Give the developer: tenant ID, client ID, client secret, and the mailbox address. They go into Netlify environment variables, never into the repo.
