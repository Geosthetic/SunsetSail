#!/usr/bin/env node
/**
 * Sunset & Sail Travel — build.js
 * Single source of truth: data/bundles.json  (the ONLY file the client edits)
 *
 * Usage:
 *   node build.js                       preview build (warnings only) + all 4 variants
 *   node build.js --mode=production     LAUNCH GATE: fails on mockData, placeholders, expired prices
 *   node build.js --no-variants         skip /variants/*
 *   node build.js --out=dist            output folder (default dist)
 *   node build.js --now=2026-11-20      override "today" (testing)
 *
 * Variants (hero style x air badge):
 *   band-nobadge (default production) · band-badge · hero-nobadge · hero-badge
 *   The production variant is chosen by bundles.json -> build.productionVariant.
 *   All others are written to <out>/variants/<id>/ as noindex previews.
 *
 * Zero dependencies. Node >= 20.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const argv = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v === undefined ? true : v];
}));
const MODE = argv.mode === 'production' ? 'production' : 'preview';
const OUT = path.resolve(ROOT, argv.out || 'dist');
const NOW = argv.now ? new Date(`${argv.now}T00:00:00Z`) : new Date();
const PROD = MODE === 'production';

const errors = [];
const warnings = [];
const err = (m) => errors.push(m);
const warn = (m) => { if (!warnings.includes(m)) warnings.push(m); };

/* ------------------------------------------------------------------ helpers */
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dparts = (iso) => { const d = new Date(iso.length <= 10 ? `${iso}T00:00:00Z` : iso); return { m: MONTHS[d.getUTCMonth()], d: d.getUTCDate(), y: d.getUTCFullYear() }; };
const fmtDate = (iso) => { const p = dparts(iso); return `${p.m} ${p.d}, ${p.y}`; };
const money = (n) => `$${Number(n).toLocaleString('en-US')}`;
const slug = (s) => String(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
const isoDay = (iso) => iso.slice(0, 10);
const daysLeft = (iso) => Math.floor((new Date(iso) - NOW) / 86400000);
const write = (p, content) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };

function replaceBlock(html, name, content) {
  const re = new RegExp(`(<!-- BUILD:${name} -->)[\\s\\S]*?(<!-- /BUILD:${name} -->)`);
  if (!re.test(html)) { err(`index.html is missing marker BUILD:${name}`); return html; }
  return html.replace(re, (_m, a, b) => `${a}${content}${b}`);
}

/* ------------------------------------------- minimal JSON-Schema validator */
function validate(data, schema, root, p = '$') {
  const out = [];
  if (schema.$ref) { return validate(data, schema.$ref.replace('#/', '').split('/').reduce((o, k) => o[k], root), root, p); }
  const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  if (schema.type) {
    const types = [].concat(schema.type);
    const t = typeOf(data);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) { return [`${p}: expected ${types.join('|')}, got ${t}`]; }
  }
  if (schema.enum && !schema.enum.includes(data)) out.push(`${p}: must be one of ${schema.enum.join(', ')}`);
  if (typeof data === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 's').test(data)) out.push(`${p}: does not match ${schema.pattern}`);
    if (schema.minLength && data.length < schema.minLength) out.push(`${p}: too short`);
  }
  if (typeof data === 'number') {
    if (schema.minimum !== undefined && data < schema.minimum) out.push(`${p}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && data > schema.maximum) out.push(`${p}: above maximum ${schema.maximum}`);
  }
  if (Array.isArray(data)) {
    if (schema.minItems && data.length < schema.minItems) out.push(`${p}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) data.forEach((v, i) => out.push(...validate(v, schema.items, root, `${p}[${i}]`)));
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    (schema.required || []).forEach(k => { if (!(k in data)) out.push(`${p}.${k}: REQUIRED field is missing`); });
    Object.entries(schema.properties || {}).forEach(([k, s]) => { if (k in data) out.push(...validate(data[k], s, root, `${p}.${k}`)); });
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      Object.keys(data).filter(k => !(schema.properties || {})[k]).forEach(k => out.push(...validate(data[k], schema.additionalProperties, root, `${p}.${k}`)));
    }
  }
  return out;
}

/* ---------------------------------------------------------------- load + gates */
const data = readJson('data/bundles.json');
const schema = readJson('schemas/bundles-v1.json');
const mediaKitSrc = fs.existsSync(path.join(ROOT, 'agents/media-kit.json')) ? readJson('agents/media-kit.json') : null;

validate(data, schema, schema).forEach(m => err(`schema: ${m}`));

const DIM_MAP = { gateway: 'homeAirport', cabin: 'cabinCategory', occupancy: 'occupancy', dateFlexibility: 'dateFlexibility', airMode: 'airMode', hotelNights: 'hotelNights' };
const cruises = (data.featuredCruises || []).filter(c => c.active !== false);
const seen = new Set();
cruises.forEach(c => {
  if (seen.has(c.id)) err(`duplicate cruise id ${c.id}`); seen.add(c.id);
  const a = c.anchorPrice || {};
  if (a.asOf && a.expires && new Date(a.expires) <= new Date(a.asOf)) err(`${c.id}: expires must be after asOf`);
  // arithmetic: breakdown lines sum to the anchor
  const lines = (c.estimateBreakdownDefault || []).filter(l => !l.isTotal);
  const total = (c.estimateBreakdownDefault || []).find(l => l.isTotal);
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  if (total && (sum !== total.amount || total.amount !== a.amount)) err(`${c.id}: breakdown (${sum}) / total (${total && total.amount}) / anchor (${a.amount}) do not reconcile`);
  // defaults must carry a zero delta, else estimate != anchor on first paint
  Object.entries(DIM_MAP).forEach(([bk, dim]) => {
    const key = a.basis && a.basis[bk];
    const map = c.priceAdjustments && c.priceAdjustments[dim];
    if (!map || !(key in map)) return err(`${c.id}: basis.${bk}="${key}" has no entry in priceAdjustments.${dim}`);
    if (map[key] !== 0) err(`${c.id}: default ${dim}="${key}" must have delta 0 (is ${map[key]})`);
    const labels = data.estimatorLabels && data.estimatorLabels.dimensions[dim];
    Object.keys(map).forEach(k => { if (!labels || !labels.options[k]) err(`${c.id}: no label in estimatorLabels.${dim}.options for "${k}"`); });
  });
  if (a.cruiseOnlyBase && a.cruiseOnlyBase > a.amount) err(`${c.id}: cruiseOnlyBase exceeds anchor amount`);
  const gw = c.airProgram && c.airProgram.restrictedGateways;
  if (gw && a.basis && a.basis.airMode === 'cruise_line_air' && !gw.includes(a.basis.gateway)) err(`${c.id}: anchor gateway ${a.basis.gateway} is not an allowed cruise-line-air gateway`);
  (c.badges || []).forEach(b => { if (!data.badgeTaxonomy[b]) err(`${c.id}: badge "${b}" not in badgeTaxonomy`); });
});
if (data.serviceFee && data.serviceFee.mandatory && !data.serviceFee.includedInAnchor) err('serviceFee: a mandatory fee must be included in the advertised price');

// expiry
const expiries = [
  ['priceValidity.priceDataValidTo', data.priceValidity && data.priceValidity.priceDataValidTo],
  ...cruises.map(c => [`${c.id}.anchorPrice.expires`, c.anchorPrice && c.anchorPrice.expires]),
  ...(data.hotelAirBundles || []).map(h => [`${h.id}.expires`, h.expires])
].filter(([, v]) => v);
const expired = expiries.filter(([, v]) => new Date(v) <= NOW);
const earliest = expiries.reduce((m, [, v]) => (!m || v < m ? v : m), null);
if (data.priceValidity && earliest && data.priceValidity.priceDataValidTo > earliest) warn(`priceValidity.priceDataValidTo (${isoDay(data.priceValidity.priceDataValidTo)}) is later than the earliest item expiry (${isoDay(earliest)})`);
if (expired.length) {
  const msg = `${expired.length} price window(s) expired as of ${isoDay(NOW.toISOString())}: ${expired.map(([k, v]) => `${k} (${isoDay(v)})`).join('; ')}`;
  PROD ? err(`EXPIRED PRICES — ${msg}`) : warn(msg);
}

// mock / placeholder
const PLACEHOLDER = /\[[^\]]*(your|name|host agency|optional|placeholder|level|registration|certification|expand|short bio|1 sentence|2[–-]3 sentences)[^\]]*\]|\.example\b|555[-) ]+0?14|555-01\d\d/i;
function walk(v, p, hit) {
  if (typeof v === 'string') { if (PLACEHOLDER.test(v)) hit.push(p); }
  else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`, hit));
  else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => walk(x, p ? `${p}.${k}` : k, hit));
}
if (data.mockData === true) (PROD ? err : warn)('MOCK DATA — bundles.json has mockData: true. Replace every placeholder, then set mockData to false.');
if (mediaKitSrc && mediaKitSrc.mockData === true) (PROD ? err : warn)('MOCK DATA — agents/media-kit.json has mockData: true.');
if (PROD) {
  const hits = [];
  walk(data, '', hits);
  const pub = hits.filter(h => !/^(mockDataNote|complianceOpenItems|serviceFee\.note|build\.note)/.test(h));
  if (pub.length) err(`PLACEHOLDER values remain in bundles.json (${pub.length}): ${pub.slice(0, 12).join(', ')}${pub.length > 12 ? ', …' : ''}`);
  if (data.serviceFee && data.serviceFee.mandatory && (data.serviceFee.amountUsd === null || data.serviceFee.amountUsd === undefined)) err('serviceFee.amountUsd is empty — the client must supply the mandatory fee amount');
}

/* ---------------------------------------------------------------- variants */
const VARIANTS = {
  'band-nobadge': { hero: 'band', airBadge: false },
  'band-badge': { hero: 'band', airBadge: true },
  'hero-nobadge': { hero: 'hero', airBadge: false },
  'hero-badge': { hero: 'hero', airBadge: true }
};
const prodCfg = (data.build && data.build.productionVariant) || { hero: 'band', airBadge: false };
const PROD_ID = Object.keys(VARIANTS).find(id => VARIANTS[id].hero === prodCfg.hero && VARIANTS[id].airBadge === prodCfg.airBadge);

/* ---------------------------------------------------------------- renderers */
function sailDatesText(c) {
  const ds = c.sailDates.map(s => dparts(s.date));
  const sameYear = ds.every(d => d.y === ds[0].y);
  return sameYear ? `${ds.map(d => `${d.m} ${d.d}`).join(' · ')}, ${ds[0].y}` : c.sailDates.map(s => s.label).join(' · ');
}

function renderBadges(c, v) {
  const keys = (c.badges || []).filter(k => v.airBadge || !k.startsWith('air_'));
  if (!keys.length) return '';
  return `
              <figcaption class="cruise-badges">
${keys.map(k => `                <span class="badge badge-${k.replace(/_/g, '-')}">${esc(data.badgeTaxonomy[k].label)}</span>`).join('\n')}
              </figcaption>`;
}

function renderSelect(c, dim) {
  const L = data.estimatorLabels.dimensions[dim];
  const map = c.priceAdjustments[dim];
  const def = Object.keys(map).find(k => map[k] === 0);
  const mark = (data.estimatorLabels.markDefaultIncluded || []).includes(dim);
  const id = `${dim}-${c.id}`.replace(/[A-Z]/g, m => m.toLowerCase());
  const opts = Object.keys(map).sort((a, b) => (a === def ? -1 : b === def ? 1 : 0)).map(k =>
    `                  <option value="${esc(k)}"${k === def ? ' selected' : ''}>${esc(L.options[k])}${k === def && mark ? ' — included' : ''}</option>`).join('\n');
  const note = dim === 'airMode' && c.airProgram && c.airProgram.note
    ? `\n                <p class="field-note" data-role="air-note">${esc(c.airProgram.note)}</p>` : '';
  return `
                <label for="${id}">${esc(L.title)}</label>
                <select id="${id}" data-dimension="${dim}">
${opts}
                </select>${note}`;
}

function renderCard(c, v, idx) {
  const a = c.anchorPrice;
  const dd = data.displayDefaults;
  const lead = c.lead ? ' cruise-card--lead' : '';
  const ctaCls = c.lead ? 'btn-primary' : 'btn-secondary';
  const bd = c.estimateBreakdownDefault.map((l, i) => {
    const cls = l.isTotal ? 'estimate-total' : 'estimate-line';
    const amt = l.isTotal ? money(l.amount) : (i === 0 ? money(l.amount) : `${l.amount < 0 ? '−' : '+'}${money(Math.abs(l.amount))}`);
    return `                <p class="${cls}">
                  <span>${esc(l.label)}</span>
                  <span>${amt}</span>
                </p>`;
  }).join('\n');
  const disclosure = dd.cardDisclosure.replace('{gateway}', a.basis.gateway);
  return `          <!-- ---------- FEATURED CARD ${idx + 1}: ${esc(c.id)} ---------- -->
          <article class="cruise-card${lead}"
                   data-cruise-id="${esc(c.id)}"
                   data-anchor-price="${a.amount}"
                   data-price-as-of="${isoDay(a.asOf)}"
                   data-price-expires="${isoDay(a.expires)}">

            <figure class="cruise-media">
              <img src="${esc(c.image.src)}"
                   alt="${esc(c.image.alt)}"
                   loading="${c.image.loading || 'lazy'}" width="${c.image.width}" height="${c.image.height}">${renderBadges(c, v)}
            </figure>

            <div class="cruise-body">
              <p class="cruise-line">${esc(c.line)} · ${esc(c.ship)}</p>
              <h3 class="cruise-title">${c.nights}-Night ${esc(c.route)}</h3>

              <dl class="cruise-facts">
                <div><dt>Departs</dt><dd>${esc(c.departurePort)}</dd></div>
                <div><dt>Sail dates</dt><dd>${esc(sailDatesText(c))}</dd></div>
                <div><dt>Nights</dt><dd>${c.nights}</dd></div>
              </dl>

              <div class="cruise-price-block">
                <p class="price-from">
                  <span class="price-label">${esc(dd.priceLabel)}</span>
                  <span class="price-amount" data-role="estimate">${money(a.amount)}</span>
                  <span class="price-unit">${esc(dd.priceUnit)}</span>
                </p>
                <p class="price-validity" data-role="validity">
                  ${esc(dd.asOfPrefix)} ${fmtDate(a.asOf)} · ${esc(dd.validThroughPrefix)} ${fmtDate(a.expires)}
                </p>
                <p class="price-stale" data-role="stale" hidden>
                  ${esc(dd.staleMessage)}
                </p>
              </div>

              <button type="button" class="btn btn-secondary cruise-toggle"
                      data-action="toggle-preferences"
                      aria-expanded="false"
                      aria-controls="prefs-${esc(c.id)}">
                Adjust your preferences
              </button>

              <fieldset class="cruise-preferences" id="prefs-${esc(c.id)}" hidden>
                <legend class="sr-only">Preferences affecting your estimate</legend>
${['homeAirport', 'dateFlexibility', 'airMode', 'cabinCategory', 'occupancy', 'hotelNights'].map(d => renderSelect(c, d)).join('\n')}
              </fieldset>

              <!-- Running estimate — aria-live so screen readers hear changes -->
              <div class="estimate-breakdown" data-role="breakdown" aria-live="polite">
${bd}
                <p class="estimate-caveat">
                  ${esc(disclosure)}
                  Final offer in writing within ${esc(data.contact.responseTime.replace(/^within /, ''))}.
                </p>
              </div>

              <a href="#quote" class="btn ${ctaCls} cruise-cta"
                 data-prefill="${esc(c.id)}">Request this sailing</a>
            </div>
          </article>
`;
}

function renderPacking() {
  const pl = data.packingList;
  return '\n' + pl.categories.map(cat => {
    const cs = slug(cat.name);
    return `        <div class="pack-category">
          <h3>${esc(cat.name)}</h3>
${cat.items.map(it => { const id = `pk-${cs}-${slug(it)}`; return `          <div class="pack-item"><input type="checkbox" id="${id}" data-pack-id="${id}"><label for="${id}">${esc(it)}</label></div>`; }).join('\n')}
        </div>`;
  }).join('\n') + '\n';
}

function renderConsent() {
  const dh = data.dataHandling;
  return esc(dh.consentTextTemplate)
    .replace('{{retention_days}}', String(dh.retentionPeriodDays))
    .replace('{{privacy_email}}', `<a href="mailto:${esc(data.contact.privacyEmail)}">${esc(data.contact.privacyEmail)}</a>`);
}

function syncJsonLd(html) {
  const re = /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/;
  const m = html.match(re);
  if (!m) { err('index.html has no JSON-LD block'); return html; }
  let g;
  try { g = JSON.parse(m[2]); } catch (e) { err(`JSON-LD does not parse: ${e.message}`); return html; }
  cruises.forEach(c => {
    const node = g['@graph'].find(n => n['@id'] && n['@id'].endsWith(`#cruise-${c.id}`));
    if (!node || !node.offers) return warn(`JSON-LD: no TouristTrip offer found for ${c.id}`);
    const was = node.offers.lowPrice;
    node.offers.lowPrice = c.anchorPrice.amount.toFixed(2);
    node.offers.priceValidUntil = isoDay(c.anchorPrice.expires);
    node.offers.availability = (c.badges || []).includes('limited') ? 'https://schema.org/LimitedAvailability' : 'https://schema.org/InStock';
    if (was !== node.offers.lowPrice) warn(`JSON-LD lowPrice for ${c.id} was ${was}; corrected to ${node.offers.lowPrice} (bundles.json anchor)`);
  });
  const faqNode = g['@graph'].find(n => n['@type'] === 'FAQPage');
  if (faqNode && data.faq && data.faq.items) {
    data.faq.items.forEach((it, i) => {
      const q = (faqNode.mainEntity || [])[i];
      if (!q || q.acceptedAnswer.text.replace(/<[^>]+>/g, '') !== it.answer.replace(/<[^>]+>/g, '')) warn(`FAQ JSON-LD item ${i + 1} differs from bundles.json faq.items[${i}].answer`);
    });
  }
  return html.replace(re, (_x, a, _b, c) => `${a}\n  ${JSON.stringify(g, null, 2).replace(/\n/g, '\n  ')}\n  ${c}`);
}

function renderPage(template, id) {
  const v = VARIANTS[id];
  const isProd = id === PROD_ID;
  let html = template;
  html = replaceBlock(html, 'cruise-cards', '\n' + cruises.sort((a, b) => (b.lead - a.lead) || (a.weight - b.weight)).map((c, i) => renderCard(c, v, i)).join('\n') + '          ');
  html = replaceBlock(html, 'consent', renderConsent());
  html = replaceBlock(html, 'packing', renderPacking());
  html = replaceBlock(html, 'pack-title', esc(data.packingList.title));
  html = replaceBlock(html, 'lodging-required', esc(data.lodgingOptions.requiredFlag.label));
  const pv = data.priceValidity, dd = data.displayDefaults;
  html = replaceBlock(html, 'footer-validity',
    `Prices shown are estimates, per person, double occupancy, and are not offers. ${esc(dd.asOfPrefix)}\n        ${fmtDate(pv.priceDataAsOf)} · ${esc(dd.validThroughPrefix)} ${fmtDate(pv.priceDataValidTo)}. © ${NOW.getUTCFullYear()} ${esc(data.site.name)}. Data retained for ${data.dataHandling.retentionPeriodDays} days.`);
  html = syncJsonLd(html);
  html = html.replace(/<section class="(?:hero|hero-band)" id="top">/, `<section class="${v.hero === 'hero' ? 'hero' : 'hero-band'}" id="top">`);
  html = html.replace(/<body[^>]*>/, `<body data-variant="${id}">`);
  html = html.replace(/\s*<meta name="robots"[^>]*>/g, '');
  html = html.replace(/\s*<div class="variant-ribbon"[\s\S]*?<\/div>/g, '');
  if (!isProd) {
    html = html.replace('</title>', `</title>\n  <meta name="robots" content="noindex, nofollow">`);
    html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${data.site.baseUrl.replace(/\/$/, '')}/">`);
    html = html.replace(/<body[^>]*>/, m => `${m}\n  <div class="variant-ribbon" aria-hidden="true">Preview variant: ${id} (not indexed)</div>`);
  }
  return html;
}

/* -------------------------------------------------- public / AI artefacts */
function publicData() {
  const strip = (o) => JSON.parse(JSON.stringify(o));
  const pv = strip(data.priceValidity); delete pv.notificationLadder; delete pv.operatorSurfaces; delete pv.stalenessPolicy;
  return {
    version: data.version, lastUpdated: data.lastUpdated, currency: data.currency, site: data.site,
    priceValidity: pv,
    serviceFee: { mandatory: data.serviceFee.mandatory, includedInAnchor: data.serviceFee.includedInAnchor, label: data.serviceFee.label },
    displayDefaults: data.displayDefaults, badgeTaxonomy: data.badgeTaxonomy, airModes: data.airModes,
    lodgingOptions: data.lodgingOptions, estimatorLabels: data.estimatorLabels,
    featuredCruises: strip(cruises), hotelAirBundles: strip(data.hotelAirBundles), packingList: data.packingList
  };
}

function buildLlmsTxt() {
  const base = data.site.baseUrl.replace(/\/$/, '');
  const dd = data.displayDefaults, f = data.founder, c = data.contact, dh = data.dataHandling;
  const lines = [
    `# ${data.site.name}`, '',
    `> Vacation bundles built around a cruise: round-trip air, pre-cruise hotel, transfers and travel insurance priced as one estimate per person. Every booking is finalized by a human travel advisor; reply to quote requests ${c.responseTime}.`, '',
    '## Featured cruises',
    `Prices are per person, double occupancy, and are estimates, not offers. A written offer comes from the advisor. Every price below states when it was set and when it stops being valid; after that date, ask for current pricing.`, '',
    ...cruises.map(x => {
      const a = x.anchorPrice;
      return `- [${x.nights}-Night ${x.route} — ${x.ship}](${base}/#featured-cruises): ${x.line}, from ${x.departurePort}. ${x.includes.join(', ')}. From ${money(a.amount)} per person (${a.basis.cabin} cabin, from ${a.basis.gateway}); ${dd.asOfPrefix.toLowerCase()} ${fmtDate(a.asOf)}, ${dd.validThroughPrefix} ${fmtDate(a.expires)}. Includes port expenses, taxes/fees and the mandatory advisor service fee.`;
    }), '',
    '## Hotel + airfare bundles',
    ...data.hotelAirBundles.map(h => `- [${h.name}](${base}/#hotel-air): ${h.summary} From ${money(h.fromPrice)} per person; ${dd.asOfPrefix.toLowerCase()} ${fmtDate(h.asOf)}, ${dd.validThroughPrefix} ${fmtDate(h.expires)}.`), '',
    '## Lodging preference',
    `- Visitors can state a lodging preference (${data.lodgingOptions.options.map(o => o.label).join('; ')}). It does not change the displayed estimate. If the visitor marks it as a requirement, the advisor will only offer that lodging type.`, '',
    '## How it works',
    `- [Request a quote](${base}/#quote): share dates, departure city and preferences; your estimate updates as you adjust options.`,
    `- Advisor reviews and replies ${c.responseTime} with a written offer. No automatic booking or charging.`, '',
    '## About the advisor',
    `${f.name}, ${f.title}. ${f.bio_short}`, `Learn more: ${base}/#about`, '',
    '## Policies and contact',
    `- Quote data retained ${dh.retentionPeriodDays} days; deletion requests: ${c.privacyEmail}.`,
    `- Contact: ${c.email} · ${c.phone} · ${c.address.addressLocality}, ${c.address.addressRegion}.`, '',
    '## Machine-readable',
    `- [ai.json](${base}/ai.json): endpoints, fields and price-freshness contract`,
    `- [media-kit.json](${base}/media-kit.json): brand facts and press assets`,
    `- [Bundles API](${base}/v1/bundles): list_bundles — returns price_stale per item; expired prices are never served`, ''
  ];
  return lines.join('\n');
}

function buildAiJson() {
  const base = data.site.baseUrl.replace(/\/$/, '');
  const ids = cruises.map(c => c.id).concat(data.hotelAirBundles.map(h => h.id));
  return {
    name: data.site.name, version: data.version, last_updated: isoDay(data.lastUpdated),
    description: 'Destination travel specialist packaging air, pre-cruise hotels, transfers and insurance into cruise vacation bundles. Quotes are finalized by a human advisor.',
    contact: { email: data.contact.email, privacy_email: data.contact.privacyEmail, phone: data.contact.phone },
    data_freshness: {
      price_data_as_of: data.priceValidity.priceDataAsOf, price_data_valid_to: data.priceValidity.priceDataValidTo,
      refresh_cadence_days: data.priceValidity.refreshCadenceDays,
      stale_policy: 'Items past their expiry return price_stale: true and omit all price figures. Never quote a price from a stale item.'
    },
    pricing_model: {
      display: 'anchor price + signed preference deltas = estimate', per: 'person', occupancy: 'double',
      service_fee: { mandatory: data.serviceFee.mandatory, included_in_advertised_price: data.serviceFee.includedInAnchor },
      estimate_is_offer: false
    },
    capabilities: [
      {
        name: 'list_bundles', type: 'read', method: 'GET', endpoint: `${base}/v1/bundles`, auth: 'none',
        description: 'Active featured cruises and hotel+air bundles with per-item price validity.',
        response_fields: ['id', 'name', 'price_stale', 'price_valid_until', 'anchorPrice{amount,asOf,expires,basis}', 'priceAdjustments', 'airProgram', 'sailDates', 'includes[]']
      },
      {
        name: 'get_bundle', type: 'read', method: 'GET', endpoint: `${base}/v1/bundles/{id}`, auth: 'none',
        description: 'One bundle by id. Valid ids: ' + ids.join(', ') + '.', sample_payload: { id: ids[0] }
      },
      {
        name: 'request_quote', type: 'write', method: 'POST', endpoint: `${base}/v1/quote-requests`, auth: 'none',
        description: `Submit a quote request. A human advisor replies ${data.contact.responseTime}. Nothing is booked or charged.`,
        required_fields: ['name', 'email', 'consent'],
        optional_fields: ['phone', 'departureCity', 'interest', 'partySize', 'preferredDates', 'dateFlexibility', 'cabinCategory', 'airMode', 'lodgingPreference', 'lodgingRequired', 'budgetTier', 'travelerInfo', 'notes', 'estimateSnapshot'],
        lodging: { lodgingPreference: data.lodgingOptions.options.map(o => o.value), lodgingRequired: 'boolean — true means the advisor must only offer the chosen lodging type' },
        estimateSnapshot: { cruiseId: 'string', estimateTotal: 'number', selections: 'object', priceAsOf: 'ISO date', validThrough: 'ISO date', note: 'Server re-derives the anchor and validity from its own data; client figures are advisory.' },
        sample_payload: { name: 'Jane Doe', email: 'jane@example.com', interest: ids[0], partySize: 2, lodgingPreference: 'hotel_resort', lodgingRequired: true, consent: true },
        response: { status: 'received', reply_within: data.contact.responseTime, data_retention_days: data.dataHandling.retentionPeriodDays }
      }
    ],
    machine_readable_assets: { llms_txt: `${base}/llms.txt`, media_kit: `${base}/media-kit.json`, robots_txt: `${base}/robots.txt`, schema_org: 'JSON-LD embedded in index.html' },
    data_handling: { quote_retention_days: data.dataHandling.retentionPeriodDays, deletion_request_email: data.contact.privacyEmail, automated_booking: false, human_review_required: true },
    transactional_status: { checkout: 'human_in_the_loop', payment_methods: [], note: 'Bookings are finalized by a licensed travel advisor; AI agents should direct users to request_quote.' }
  };
}

function buildMediaKit() {
  if (!mediaKitSrc) return null;
  const mk = JSON.parse(JSON.stringify(mediaKitSrc));
  mk.last_updated = isoDay(data.lastUpdated);
  mk.mockData = data.mockData; if (!data.mockData) { delete mk.mockData; delete mk.mockDataNote; }
  mk.data_freshness = Object.assign(mk.data_freshness || {}, {
    price_data_as_of: data.priceValidity.priceDataAsOf, price_data_valid_to: data.priceValidity.priceDataValidTo, refresh_cadence_days: data.priceValidity.refreshCadenceDays
  });
  mk.key_facts.featured_bundles = cruises.map(c => ({
    id: c.id, name: `${c.nights}-Night ${c.route} — ${c.ship}`,
    from_price_usd_per_person: c.anchorPrice.amount, price_valid_to: isoDay(c.anchorPrice.expires),
    availability: (c.badges || []).includes('limited') ? 'Limited Availability' : 'In Stock', highlights: c.includes
  }));
  mk.key_facts.hotel_air_bundles = data.hotelAirBundles.map(h => ({ id: h.id, name: h.name, from_price_usd_per_person: h.fromPrice, price_valid_to: isoDay(h.expires) }));
  mk.key_facts.contact = Object.assign(mk.key_facts.contact || {}, { response_time: data.contact.responseTime.replace(/^within /, ''), data_retention_days: data.dataHandling.retentionPeriodDays });
  const f = data.founder, c = data.contact;
  Object.assign(mk.brand.founder, { name: f.name, title: f.title, bio_short: f.bio_short, headshot_url: f.photoUrl, photo_alt_text: f.photoAltText });
  Object.assign(mk.key_facts.contact, { press_inquiries: c.email, privacy_inquiries: c.privacyEmail, phone: c.phone,
    mailing_address: `${c.address.streetAddress}, ${c.address.addressLocality}, ${c.address.addressRegion} ${c.address.postalCode}, ${c.address.addressCountry}` });
  mk.machine_readable_related_assets = Object.assign(mk.machine_readable_related_assets || {}, { price_validity_schema: `${data.site.baseUrl.replace(/\/$/, '')}/schemas/bundles-v1.json` });
  return mk;
}

/* --------------------------------------------------------------------- run */
function copyStatic(dest) {
  fs.mkdirSync(dest, { recursive: true });
  ['style.css', 'script.js'].forEach(f => fs.existsSync(path.join(ROOT, f)) && fs.copyFileSync(path.join(ROOT, f), path.join(dest, f)));
  ['assets', 'img'].forEach(d => fs.existsSync(path.join(ROOT, d)) && fs.cpSync(path.join(ROOT, d), path.join(dest, d), { recursive: true }));
  write(path.join(dest, 'data/bundles.json'), JSON.stringify(publicData(), null, 2) + '\n');
}

const template = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
if (!PROD_ID) err(`build.productionVariant (${JSON.stringify(prodCfg)}) does not match any variant`);

const pages = {};
Object.keys(VARIANTS).forEach(id => { pages[id] = renderPage(template, id); });

const report = () => {
  console.log(`\nSunset & Sail build — mode: ${MODE} · today: ${isoDay(NOW.toISOString())} · production variant: ${PROD_ID}`);
  warnings.forEach(w => console.log(`  ⚠  ${w}`));
  errors.forEach(e => console.log(`  ✖  ${e}`));
};

if (errors.length) {
  report();
  console.log(`\nBUILD FAILED (${errors.length} error${errors.length > 1 ? 's' : ''}). Nothing was written.`);
  process.exit(1);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// production site
copyStatic(OUT);
write(path.join(OUT, 'index.html'), pages[PROD_ID]);
write(path.join(OUT, 'llms.txt'), buildLlmsTxt());
write(path.join(OUT, 'ai.json'), JSON.stringify(buildAiJson(), null, 2) + '\n');
const mk = buildMediaKit(); if (mk) write(path.join(OUT, 'media-kit.json'), JSON.stringify(mk, null, 2) + '\n');
write(path.join(OUT, 'schemas/bundles-v1.json'), JSON.stringify(schema, null, 2) + '\n');
if (fs.existsSync(path.join(ROOT, 'robots.txt'))) fs.copyFileSync(path.join(ROOT, 'robots.txt'), path.join(OUT, 'robots.txt'));
write(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${data.site.baseUrl.replace(/\/$/, '')}/</loc><lastmod>${isoDay(data.lastUpdated)}</lastmod></url>\n</urlset>\n`);

// function data (read by functions/*.js at bundle time)
write(path.join(ROOT, 'functions/_data/bundles.public.json'), JSON.stringify(publicData(), null, 2) + '\n');

// preview variants
let variantCount = 0;
if (!argv['no-variants']) {
  Object.keys(VARIANTS).filter(id => id !== PROD_ID).forEach(id => {
    const dest = path.join(OUT, 'variants', id);
    copyStatic(dest);
    write(path.join(dest, 'index.html'), pages[id]);
    variantCount++;
  });
}

report();
console.log(`\nBUILD OK → ${path.relative(ROOT, OUT) || '.'}/  (production: ${PROD_ID}${variantCount ? `; ${variantCount} preview variants in /variants/` : ''})`);
