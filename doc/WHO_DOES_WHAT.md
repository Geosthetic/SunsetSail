# Who does what

## Client (business owner) — edit ONE file: `data/bundles.json`
| Section | What you enter |
|---|---|
| `mockData` | Set to `false` only when every placeholder below is real |
| `founder`, `contact`, `site.baseUrl` | Your name, bio, photo URL, phone, emails, address, real domain |
| `serviceFee.amountUsd` | The mandatory advisor fee amount (it is already counted inside every advertised price) |
| `featuredCruises[]` | For each cruise: `anchorPrice.amount`, `anchorPrice.asOf`, `anchorPrice.expires`, the price deltas, sail dates, image path |
| `hotelAirBundles[]` | `fromPrice`, `asOf`, `expires` |
| `priceValidity` | `priceDataAsOf`, `priceDataValidTo` (= the earliest expiry above) |
| `packingList` | Categories and items shown in the Packing List drawer |
| `faq`, `dataHandling` | Answers, retention days, privacy email |
| `build.productionVariant` | `hero`: `band` or `hero`; `airBadge`: `true`/`false` |

**Every ~14 days:** the weekly sweep opens/updates one GitHub issue titled "Price refresh due".
Update prices + `asOf` + `expires` in `data/bundles.json`, commit. The site rebuilds itself.
**If you do nothing:** on the expiry date prices disappear and buttons read "Request current pricing". Production builds refuse to deploy.

Client also supplies (outside the code): host-agency / CLIA / seller-of-travel registration details, supplier photo rights, and the decision on the service fee vs. the host agency's exemption rules.

## Developer
| Area | Files |
|---|---|
| Build, gates, variants | `build.js`, `schemas/bundles-v1.json` |
| Page, styles, behaviour | `index.html` (template with `BUILD:` markers), `style.css`, `script.js` |
| API | `functions/bundles.js`, `functions/quote-requests.js`, `netlify.toml` |
| AI/SEO outputs (generated) | `llms.txt`, `ai.json`, `media-kit.json`, JSON-LD, `sitemap.xml` — never hand-edit |
| Automation | `.github/workflows/ci.yml`, `weekly-sweep.yml`, `scripts/price-status.js` |
| Secrets / env | `QUOTE_WEBHOOK_URL` (Netlify), `ALERT_WEBHOOK_URL` (GitHub, optional) |

## Commands
- `node build.js` — preview build (warnings only) + all four variants in `dist/variants/`
- `node build.js --mode=production` — launch gate (this is what Netlify runs)
