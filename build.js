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
// REVIEW_BUILD=true (set in netlify.toml while the client reviews mock data): the production site
// is built WITHOUT the launch gate and is kept out of search engines and AI crawlers.
// Remove it from netlify.toml at launch; the gate then applies again.
const REVIEW = process.env.REVIEW_BUILD === 'true';
const PROD = MODE === 'production' && !REVIEW;
// Netlify sets CONTEXT (production | deploy-preview | branch-deploy | dev). Only the production
// site may be indexed: Netlify marks deploy previews noindex itself, but NOT branch deploys.
const PRIVATE_CONTEXT = REVIEW || (!!process.env.CONTEXT && process.env.CONTEXT !== 'production');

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
// A cruise is shown only when active AND today falls inside its activeWindow (start inclusive, end inclusive)
function inWindow(c) {
  const w = c.activeWindow;
  if (!w) return true;
  const start = w.start ? new Date(`${w.start.slice(0, 10)}T00:00:00Z`) : null;
  const end = w.end ? new Date(`${w.end.slice(0, 10)}T23:59:59Z`) : null;
  return (!start || NOW >= start) && (!end || NOW <= end);
}
(data.featuredCruises || []).forEach(c => {
  const w = c.activeWindow;
  if (w && w.start && w.end && w.end < w.start) err(`${c.id}: activeWindow.end is before activeWindow.start`);
  if (c.active !== false && !inWindow(c)) warn(`${c.id}: outside its activeWindow (${w.start} → ${w.end}) — hidden from this build`);
});
const cruises = (data.featuredCruises || []).filter(c => c.active !== false && inWindow(c));
if (!cruises.length) err('No featured cruise is active today — the Featured Cruises section would be empty. Check active / activeWindow in bundles.json.');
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
  if (c.image && c.image.src && !/^https?:/.test(c.image.src) && !fs.existsSync(path.join(ROOT, c.image.src))) warn(`${c.id}: image ${c.image.src} not found in the project — card will show a broken image`);
  // sail dates: no departed sailings, none before the price was set, and at least one left
  const past = (c.sailDates || []).filter(s => new Date(`${s.date}T23:59:59Z`) < NOW);
  if (past.length) warn(`${c.id}: ${past.length} sail date(s) already departed (${past.map(s => s.date).join(', ')}) — not shown`);
  if (!(c.sailDates || []).some(s => new Date(`${s.date}T23:59:59Z`) >= NOW)) (PROD ? err : warn)(`${c.id}: no upcoming sail dates left`);
  if (c.sailDateCount !== undefined && c.sailDateCount !== (c.sailDates || []).length) err(`${c.id}: sailDateCount (${c.sailDateCount}) disagrees with sailDates (${(c.sailDates || []).length}) — remove sailDateCount or fix it`);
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
if (REVIEW && data.mockData !== true) warn('REVIEW_BUILD is still on but mockData is false: the site is hidden from search engines. Remove REVIEW_BUILD from netlify.toml to launch.');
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
// Only sailings that have not departed yet are advertised
function upcomingSailDates(c) {
  return (c.sailDates || []).filter(s => new Date(`${s.date}T23:59:59Z`) >= NOW).sort((a, b) => a.date.localeCompare(b.date));
}
function sailDatesText(c) {
  const up = upcomingSailDates(c);
  const ds = up.map(s => dparts(s.date));
  const sameYear = ds.every(d => d.y === ds[0].y);
  return sameYear ? `${ds.map(d => `${d.m} ${d.d}`).join(' · ')}, ${ds[0].y}` : up.map(s => s.label).join(' · ');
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
                  <span class="estimate-value">${amt}</span>
                </p>`;
  }).join('\n');
  const disclosure = cardDisclosureText(c);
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
                <div><dt>Sail dates</dt><dd data-role="sail-dates" data-sail-dates="${esc(JSON.stringify(upcomingSailDates(c).map(sd => sd.date)))}">${esc(sailDatesText(c))}</dd></div>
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

              <button type="button" class="btn btn-secondary cruise-toggle js-only"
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


function renderHotelAirCard(h, featured = false) {
  const dd = data.displayDefaults;
  const preset = h.formPreset ? ` data-form-preset="${esc(JSON.stringify(h.formPreset))}"` : '';
  return `          <article class="hotel-air-card${featured ? ' featured-hotel' : ''}"
                   data-hotel-air-id="${esc(h.id)}"
                   data-anchor-price="${h.fromPrice}"
                   data-price-as-of="${isoDay(h.asOf)}"
                   data-price-expires="${isoDay(h.expires)}">
            <h3>${esc(h.name)}</h3>
            <p>${esc(h.summary)}</p>
            <p class="price-from"><span class="price-label">${esc(dd.priceLabel)}</span>
              <span class="price-amount">${money(h.fromPrice)}</span><span class="price-unit">/person</span></p>
            <p class="price-stale" data-role="stale" hidden>${esc(dd.staleMessage)}</p>
            <a href="#quote" class="btn btn-secondary cruise-cta"
               data-prefill="${esc(h.id)}"${preset}>${esc(h.ctaLabel || 'Request this bundle')}</a>
          </article>
`;
}

function renderInterestOptions() {
  const L = (x) => `              <option value="${esc(x[0])}">${esc(x[1])}</option>`;
  return '\n' + [['', '— Not sure yet —'],
    ...cruises.map(c => [c.id, `${c.nights}-Night ${c.route} — ${c.ship}`]),
    ...data.hotelAirBundles.map(h => [h.id, `Hotel + Air: ${h.name.replace(/\s*\+\s*Air$/, '')}`]),
    ['custom', 'Custom / other sailing']].map(L).join('\n') + '\n';
}

function renderHotelNightsOptions() {
  const o = data.estimatorLabels.dimensions.hotelNights.options;
  return '\n' + [['', '— No preference —'], ...Object.entries(o)].map(([v, t]) => `              <option value="${esc(v)}">${esc(t)}</option>`).join('\n') + '\n';
}


function bundleList() {
  const ordered = cruises.slice().sort((a, b) => (b.lead - a.lead) || (a.weight - b.weight));
  return [
    ...ordered.map(c => ({ id: c.id, kind: 'cruise', name: `${c.nights}-Night ${c.route}`, meta: `Cruise · ${c.ship}`, ref: c })),
    ...data.hotelAirBundles.map(h => ({ id: h.id, kind: 'hotel', name: h.name, meta: 'Hotel + airfare bundle', ref: h }))
  ];
}

function renderPanels(v) {
  // Hotel + Air bundles join the featured area only as switcher destinations;
  // without the switcher they would duplicate the Hotels + Airfare section.
  const switcherOn = !!(data.featuredSwitcher && data.featuredSwitcher.enabled);
  return '\n' + bundleList().filter(b => switcherOn || b.kind === 'cruise').map((b, i) =>
    `          <div class="featured-panel" id="fp-${esc(b.id)}" data-panel-id="${esc(b.id)}">\n` +
    (b.kind === 'cruise' ? renderCard(b.ref, v, i) : renderHotelAirCard(b.ref, true)) +
    `          </div>\n`).join('') + '          ';
}

function renderSwitcher() {
  const sw = data.featuredSwitcher || { enabled: false };
  if (!sw.enabled) return '';
  const list = bundleList();
  return `\n            <p class="switcher-heading">${esc(sw.heading || 'Explore other bundles')}</p>\n` + list.map((b, i) =>
    `            <button type="button" class="switcher-btn" data-switch="${esc(b.id)}" aria-controls="fp-${esc(b.id)}" aria-pressed="${i === 0 ? 'true' : 'false'}">` +
    `<span class="sw-name">${esc(b.name)}</span><span class="sw-meta">${esc(b.meta)}</span></button>`).join('\n') + '\n          ';
}


function phoneParts(p) {
  const dg = String(p).replace(/\D/g, '');
  const tel = '+' + dg;
  const disp = dg.length === 11 && dg[0] === '1' ? `+1 (${dg.slice(1, 4)}) ${dg.slice(4, 7)}-${dg.slice(7)}` : p;
  return { tel, disp };
}
function phoneLink() { const ph = phoneParts(data.contact.phone); return `<a href="tel:${esc(ph.tel)}">${esc(ph.disp)}</a>`; }
function renderFaq() {
  return '\n' + data.faq.items.map(it => `        <details>
          <summary>${esc(it.question)}</summary>
          <p>${esc(it.answer)}</p>
        </details>`).join('\n\n') + '\n';
}
function renderFooterBusiness() {
  const a = data.contact.address;
  return `<strong>${esc(data.site.name)}</strong> · ${esc(a.streetAddress)}, ${esc(a.addressLocality)}, ${esc(a.addressRegion)} ${esc(a.postalCode)} ·\n        ${phoneLink()}`;
}
function renderFooterCredentials() {
  return ['Independent travel advisor', ...(data.founder.credentials || [])].map(esc).join(' · ');
}


function renderAbout() {
  const f = data.founder;
  const local = f.photoUrl ? path.join(ROOT, new URL(f.photoUrl, data.site.baseUrl).pathname) : null;
  const hasPhoto = local && fs.existsSync(local);
  if (f.photoUrl && !hasPhoto) warn(`founder photo ${f.photoUrl} not found in the project — showing the placeholder`);
  const photo = hasPhoto
    ? `<img src="${esc(new URL(f.photoUrl, data.site.baseUrl).pathname)}" alt="${esc(f.photoAltText || f.name)}" width="400" height="400" loading="lazy">`
    : `<div class="photo-placeholder" role="img" aria-label="Advisor photo placeholder">
              <span>👤</span>
              <p>Photo coming soon</p>
            </div>`;
  const icons = ['🧭', '🛳️', '🗺️', '⭐'];
  const creds = [...(f.credentials || []), ...(f.experience ? [f.experience] : [])];
  return `
          <div class="about-photo">
            ${photo}
          </div>
          <div class="about-body">
            <p class="about-name"><strong>${esc(f.name)}</strong><br>
              <span class="about-title">${esc(f.title)}, ${esc(data.site.name)}</span>
            </p>
            <p>${esc(f.bio_short)}</p>
${f.approach ? `            <p>${esc(f.approach)}</p>\n` : ''}            <ul class="about-credentials">
${creds.map((c, i) => `              <li>${icons[i % icons.length]} ${esc(c)}</li>`).join('\n')}
            </ul>
            <a href="#quote" class="btn btn-primary">Plan Your Trip With Me</a>
          </div>
`;
}

function absUrl(u) {
  if (!u) return '';
  return /^https?:/.test(u) ? u : new URL(u, data.site.baseUrl.replace(/\/?$/, '/')).href;
}
function renderHead() {
  const s = data.site, base = s.baseUrl.replace(/\/$/, '');
  const title = s.pageTitle ? `${s.name} — ${s.pageTitle}` : s.name;
  const desc = `${s.description} Personal advisor, reply ${data.contact.responseTime}.`;
  return `
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(desc)}">
  <link rel="canonical" href="${esc(base)}/">

  <!-- Open Graph / social -->
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${esc(s.name)}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(s.socialDescription || s.description)}">
  <meta property="og:url" content="${esc(base)}/">
${s.ogImage ? `  <meta property="og:image" content="${esc(absUrl(s.ogImage))}">\n` : ''}  `;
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
    .split('{{business_name}}').join(esc(data.site.name))
    .replace('{{retention_days}}', String(dh.retentionPeriodDays))
    .replace('{{privacy_email}}', `<a href="mailto:${esc(data.contact.privacyEmail)}">${esc(data.contact.privacyEmail)}</a>`);
}

function buildJsonLd() {
  const base = data.site.baseUrl.replace(/\/$/, '');
  const o = data.organization, c = data.contact, f = data.founder;
  const plain = (t) => String(t).replace(/<[^>]+>/g, '');
  const graph = [
    {
      '@type': 'TravelAgency', '@id': `${base}/#organization`, name: data.site.name, url: `${base}/`,
      ...(o.logoUrl ? { logo: absUrl(o.logoUrl) } : {}), telephone: c.phone, email: c.email,
      ...(o.priceRange ? { priceRange: o.priceRange } : {}),
      address: { '@type': 'PostalAddress', ...c.address },
      areaServed: o.areaServed, founder: { '@id': `${base}/#founder` },
      ...(o.sameAs && o.sameAs.length ? { sameAs: o.sameAs } : {}),
      contactPoint: [{ '@type': 'ContactPoint', contactType: 'sales', telephone: c.phone, email: c.email,
        areaServed: o.areaServed, ...(o.contactLanguages ? { availableLanguage: o.contactLanguages } : {}) }]
    },
    {
      '@type': 'Person', '@id': `${base}/#founder`, name: f.name, jobTitle: f.title,
      worksFor: { '@id': `${base}/#organization` }, description: f.bio_short,
      ...(f.photoUrl ? { image: { '@type': 'ImageObject', url: absUrl(f.photoUrl), caption: f.photoAltText } } : {}),
      ...(o.knowsAbout ? { knowsAbout: o.knowsAbout } : {})
    },
    ...cruises.map(cr => ({
      '@type': 'TouristTrip', '@id': `${base}/#cruise-${cr.id}`,
      name: `${cr.nights}-Night ${cr.route} — ${cr.ship}`,
      description: cr.summary,
      provider: { '@id': `${base}/#organization` },
      ...(cr.touristTypes ? { touristType: cr.touristTypes } : {}),
      offers: {
        '@type': 'AggregateOffer', priceCurrency: cr.anchorPrice.currency,
        lowPrice: cr.anchorPrice.amount.toFixed(2),
        offerCount: String(upcomingSailDates(cr).length),
        priceValidUntil: isoDay(cr.anchorPrice.expires),
        availability: (cr.badges || []).includes('limited') ? 'https://schema.org/LimitedAvailability' : 'https://schema.org/InStock',
        url: `${base}/#featured-cruises`
      }
    })),
    {
      '@type': 'FAQPage', '@id': `${base}/#faq`,
      mainEntity: data.faq.items.map(it => ({ '@type': 'Question', name: plain(it.question), acceptedAnswer: { '@type': 'Answer', text: plain(it.answer) } }))
    }
  ];
  return { '@context': 'https://schema.org', '@graph': graph };
}

function syncJsonLd(html) {
  const re = /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/;
  if (!re.test(html)) { err('index.html has no JSON-LD block'); return html; }
  // Escape "</" so text can never close the script element early
  const json = JSON.stringify(buildJsonLd(), null, 2).replace(/<\//g, '<\\/');
  return html.replace(re, (_x, a, _b, cl) => `${a}\n  ${json.replace(/\n/g, '\n  ')}\n  ${cl}`);
}

function renderPage(template, id) {
  const v = VARIANTS[id];
  const isProd = id === PROD_ID;
  let html = template;
  html = replaceBlock(html, 'cruise-cards', renderPanels(v));
  html = replaceBlock(html, 'bundle-switcher', renderSwitcher());
  html = replaceBlock(html, 'hotel-air-cards', '\n' + data.hotelAirBundles.map(renderHotelAirCard).join('\n'));
  const haAsOf = data.hotelAirBundles.reduce((m, h) => (!m || h.asOf > m ? h.asOf : m), null);
  const haExp = data.hotelAirBundles.reduce((m, h) => (!m || h.expires < m ? h.expires : m), null);
  html = replaceBlock(html, 'hotel-air-disclosure', `From-prices reflect a sample date and departure city. ${esc(data.displayDefaults.asOfPrefix)} ${fmtDate(haAsOf)} · ${esc(data.displayDefaults.validThroughPrefix)} ${fmtDate(haExp)}.`);
  html = replaceBlock(html, 'interest-options', renderInterestOptions());
  html = replaceBlock(html, 'form-hotel-nights', renderHotelNightsOptions());
  html = replaceBlock(html, 'consent', renderConsent());
  html = replaceBlock(html, 'head', renderHead());
  html = replaceBlock(html, 'brand', esc(data.site.name));
  html = replaceBlock(html, 'tagline', esc(data.site.tagline));
  html = replaceBlock(html, 'faq-items', renderFaq());
  html = replaceBlock(html, 'about', renderAbout());
  html = replaceBlock(html, 'footer-business', renderFooterBusiness());
  html = replaceBlock(html, 'footer-credentials', renderFooterCredentials());
  html = replaceBlock(html, 'noscript-phone', phoneLink());
  html = replaceBlock(html, 'featured-disclosure', esc(data.displayDefaults.sectionDisclosure.replace('{responseTime}', data.contact.responseTime)));
  html = replaceBlock(html, 'packing', renderPacking());
  html = replaceBlock(html, 'pack-title', esc(data.packingList.title));
  html = replaceBlock(html, 'lodging-required', esc(data.lodgingOptions.requiredFlag.label));
  const pv = data.priceValidity, dd = data.displayDefaults;
  html = replaceBlock(html, 'footer-validity',
    `Prices shown are estimates, per person, double occupancy, and are not offers. ${esc(dd.asOfPrefix)}\n        ${fmtDate(pv.priceDataAsOf)} · ${esc(dd.validThroughPrefix)} ${fmtDate(pv.priceDataValidTo)}. © ${NOW.getUTCFullYear()} ${esc(data.site.name)}. Data retained for ${data.dataHandling.retentionPeriodDays} days.`);
  html = syncJsonLd(html);
  html = html.replace(/<section class="(?:hero|hero-band)" id="top">/, `<section class="${v.hero === 'hero' ? 'hero' : 'hero-band'}" id="top">`);
  html = html.replace(/<body[^>]*>/, `<body data-variant="${id}">`);
  // Contact facts the form's script needs even when bundles.json fails to load
  html = html.replace(/<form id="quoteForm"[^>]*>/, `<form id="quoteForm" novalidate data-quote-email="${esc(data.contact.email)}" data-response-time="${esc(data.contact.responseTime)}">`);
  html = html.replace(/\s*<meta name="robots"[^>]*>/g, '');
  html = html.replace(/\s*<div class="variant-ribbon"[\s\S]*?<\/div>/g, '');
  if (!isProd || PRIVATE_CONTEXT) {
    html = html.replace('</title>', `</title>\n  <meta name="robots" content="noindex, nofollow">`);
  }
  if (!isProd) {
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
    contact: { phone: data.contact.phone, email: data.contact.email, responseTime: data.contact.responseTime },
    priceValidity: pv,
    serviceFee: { mandatory: data.serviceFee.mandatory, includedInAnchor: data.serviceFee.includedInAnchor, label: data.serviceFee.label },
    displayDefaults: data.displayDefaults, badgeTaxonomy: data.badgeTaxonomy, airModes: data.airModes,
    lodgingOptions: data.lodgingOptions, estimatorLabels: data.estimatorLabels,
    featuredSwitcher: data.featuredSwitcher,
    featuredCruises: strip(cruises).map(c => { const o = { ...c, sailDates: upcomingSailDates(c) }; delete o.sailDateCount; return o; }),
    hotelAirBundles: strip(data.hotelAirBundles), packingList: data.packingList
  };
}

const EXCLUDE_LABELS = { gratuities: 'gratuities', optional_excursions: 'optional excursions', beverage_packages: 'beverage packages' };
function joinList(parts) { return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] || ''); }
function anchorExcludesText(a) {
  const parts = (a.excludes || []).map(k => EXCLUDE_LABELS[k] || k.replace(/_/g, ' '));
  return parts.length ? ` Excludes ${joinList(parts)}.` : '';
}
function cardDisclosureText(c) {
  const a = c.anchorPrice;
  return data.displayDefaults.cardDisclosure
    .replace('{occupancy}', labelOf('occupancy', a.basis.occupancy).toLowerCase())
    .replace('{cabin}', labelOf('cabinCategory', a.basis.cabin).toLowerCase())
    .replace('{gateway}', a.basis.gateway)
    .replace('{excludes}', anchorExcludesText(a));
}

const INCLUDE_LABELS = { port_expenses: 'port expenses', gov_taxes_fees: 'government taxes and fees', advisor_service_fee: 'the mandatory advisor service fee' };
function anchorIncludesText(a) {
  const keys = (a.includes || []).filter(k => k !== 'advisor_service_fee' || (data.serviceFee && data.serviceFee.mandatory && data.serviceFee.includedInAnchor));
  if (!keys.length) return '';
  const parts = keys.map(k => INCLUDE_LABELS[k] || k.replace(/_/g, ' '));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return ` Price includes ${list}.`;
}
function labelOf(dim, key) {
  const d = data.estimatorLabels.dimensions[dim];
  return (d && d.options[key]) || String(key).replace(/_/g, ' ');
}

function buildRobotsTxt() {
  const cr = data.crawlers, base = data.site.baseUrl.replace(/\/$/, '');
  if (PRIVATE_CONTEXT) {
    return `# ${data.site.name} — ${REVIEW ? 'private review build' : process.env.CONTEXT + ' build'}: not for search engines or AI crawlers\nUser-agent: *\nDisallow: /\n`;
  }
  const rules = (allowAll) => [allowAll ? 'Allow: /' : 'Disallow: /', ...(allowAll ? cr.disallow.map(p => `Disallow: ${p}`) : [])].join('\n');
  const out = [
    `# ${data.site.name} — robots.txt (generated by build.js from bundles.json → crawlers)`,
    '# A crawler obeys only the group that names it, so every group repeats the Disallow rules.',
    ''
  ];
  cr.aiAgents.forEach(ua => out.push(`User-agent: ${ua}`, rules(cr.aiPolicy === 'allow'), ''));
  out.push('User-agent: *', rules(true), '', `Sitemap: ${base}/sitemap.xml`, '');
  return out.join('\n');
}

function buildLlmsTxt() {
  const base = data.site.baseUrl.replace(/\/$/, '');
  const dd = data.displayDefaults, f = data.founder, c = data.contact, dh = data.dataHandling;
  const lines = [
    `# ${data.site.name}`, '',
    `> ${data.site.description} Every booking is finalized by a human travel advisor; reply to quote requests ${c.responseTime}. Serving travelers in the United States only.`, '',
    '## Featured cruises',
    `Prices are per person, double occupancy, and are estimates, not offers. A written offer comes from the advisor. Every price below states when it was set and when it stops being valid; after that date, ask for current pricing.`, '',
    ...cruises.map(x => {
      const a = x.anchorPrice;
      return `- [${x.nights}-Night ${x.route} — ${x.ship}](${base}/#featured-cruises): ${x.line}, from ${x.departurePort}. ${x.includes.join(', ')}. From ${money(a.amount)} per person (${labelOf('cabinCategory', a.basis.cabin).toLowerCase()} cabin, ${labelOf('occupancy', a.basis.occupancy).toLowerCase()}, from ${a.basis.gateway}); ${dd.asOfPrefix.toLowerCase()} ${fmtDate(a.asOf)}, ${dd.validThroughPrefix} ${fmtDate(a.expires)}.${anchorIncludesText(a)}${anchorExcludesText(a)}`;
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
    description: `${data.site.description} Quotes are finalized by a human advisor.`,
    contact: { email: data.contact.email, privacy_email: data.contact.privacyEmail, phone: data.contact.phone },
    service_area: { country: 'US', note: 'Serves travelers in the United States only. Do not offer or submit requests for travelers outside the U.S.' },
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
        response_fields: ['id', 'name', 'price_stale', 'price_valid_until', 'anchorPrice{amount,asOf,expires,basis,includes,excludes}', 'priceAdjustments', 'airProgram', 'sailDates', 'includes[]']
      },
      {
        name: 'get_bundle', type: 'read', method: 'GET', endpoint: `${base}/v1/bundles/{id}`, auth: 'none',
        description: 'One bundle by id. Valid ids: ' + ids.join(', ') + '.', sample_payload: { id: ids[0] }
      },
      {
        name: 'request_quote', type: 'write', method: 'POST', endpoint: `${base}/v1/quote-requests`, auth: 'none',
        description: `Submit a quote request. A human advisor replies ${data.contact.responseTime}. Nothing is booked or charged.`,
        required_fields: ['name', 'email', 'consent'],
        optional_fields: ['phone', 'departureCity', 'interest', 'partySize', 'preferredDates', 'dateFlexibility', 'cabinCategory', 'airMode', 'hotelNights', 'lodgingPreference', 'lodgingRequired', 'budgetTier', 'travelerInfo', 'notes', 'estimateSnapshot'],
        lodging: { lodgingPreference: data.lodgingOptions.options.map(o => o.value), lodgingRequired: 'boolean — true means the advisor must only offer the chosen lodging type' },
        estimateSnapshot: { kind: 'cruise | hotel_air', bundleId: 'string (a cruise id or hotel+air id)', estimateTotal: 'number', selections: 'object', priceAsOf: 'ISO date', validThrough: 'ISO date', note: 'Server re-derives the anchor and validity from its own data; client figures are advisory. Every selection must be an option listed in priceAdjustments; missing ones are priced at the anchor default (reported as assumedDefaults). Cruise-line air is valid only from airProgram.restrictedGateways — otherwise the snapshot is returned unverified.' },
        sample_payload: { name: 'Jane Doe', email: 'jane@example.com', interest: ids[0], partySize: 2, lodgingPreference: 'hotel_resort', lodgingRequired: true, consent: true },
        response: { status: 'received', reply_within: data.contact.responseTime, data_retention_days: data.dataHandling.retentionPeriodDays }
      }
    ],
    machine_readable_assets: { llms_txt: `${base}/llms.txt`, media_kit: `${base}/media-kit.json`, robots_txt: `${base}/robots.txt`, schema_org: 'JSON-LD embedded in index.html' },
    data_handling: { quote_retention_days: data.dataHandling.retentionPeriodDays, deletion_request_email: data.contact.privacyEmail, automated_booking: false, human_review_required: true },
    transactional_status: { checkout: 'human_in_the_loop', payment_methods: [], note: 'Bookings are finalized by a human travel advisor; AI agents should direct users to request_quote.' }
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
  Object.assign(mk.brand.founder, { name: f.name, title: f.title, bio_short: f.bio_short, headshot_url: absUrl(f.photoUrl), photo_alt_text: f.photoAltText, contact_for_interviews: c.email });
  Object.assign(mk.key_facts.contact, { press_inquiries: c.email, privacy_inquiries: c.privacyEmail, phone: c.phone,
    mailing_address: `${c.address.streetAddress}, ${c.address.addressLocality}, ${c.address.addressRegion} ${c.address.postalCode}, ${c.address.addressCountry}` });
  const base = data.site.baseUrl.replace(/\/$/, '');
  // Rebase every URL on the media kit's own (possibly stale) origin onto site.baseUrl
  let srcOrigin = null;
  try { srcOrigin = new URL(mediaKitSrc.brand.website).origin; } catch (_) {}
  const srcName = mediaKitSrc.brand && mediaKitSrc.brand.name;
  const srcLegal = mediaKitSrc.brand && mediaKitSrc.brand.legal_name;
  const rebase = (v) => {
    if (typeof v === 'string') {
      let s = srcOrigin && v.startsWith(srcOrigin) ? base + v.slice(srcOrigin.length) : v;
      if (srcLegal && data.organization.legalName) s = s.split(srcLegal).join(data.organization.legalName);
      if (srcName && srcName !== data.site.name) s = s.split(srcName).join(data.site.name);   // business name follows site.name
      return s;
    }
    if (Array.isArray(v)) return v.map(rebase);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rebase(x)]));
    return v;
  };
  const out = rebase(mk);
  out.brand.name = data.site.name;
  if (data.organization.legalName) out.brand.legal_name = data.organization.legalName;
  out.brand.tagline = data.site.tagline;
  out.brand.website = `${base}/`;
  // Social links come from organization.sameAs (keyed by site)
  const social = {};
  (data.organization.sameAs || []).forEach(u => { try { social[new URL(u).hostname.replace(/^www\./, '').split('.')[0]] = u; } catch (_) {} });
  out.brand.social = social;
  if (data.organization.logoUrl && out.press_assets && out.press_assets.logo) out.press_assets.logo.primary_png = absUrl(data.organization.logoUrl);
  out.key_facts.markets_served = data.organization.areaServed.map(cc => cc === 'US' ? 'United States' : cc);
  // Trademark notice names the cruise lines actually featured
  const lines = [...new Set(cruises.map(cr => cr.line))];
  if (out.usage_guidelines) out.usage_guidelines.trademark_attribution = lines.length
    ? `${joinList(lines)} ${lines.length > 1 ? 'are trademarks' : 'is a trademark'} of ${lines.length > 1 ? 'their respective owners' : 'its owner'}. Mentioned nominatively to identify offerings. No endorsement implied.`
    : 'No cruise lines are currently featured.';
  // Featured-cruise photography is generated from the live cruises (rights reminder kept)
  if (out.press_assets && Array.isArray(out.press_assets.photography)) {
    out.press_assets.photography = out.press_assets.photography.filter(p => !/^Featured cruise:/.test(p.title));
    cruises.forEach(cr => out.press_assets.photography.push({
      title: `Featured cruise: ${cr.ship}`,
      url: /^https?:/.test(cr.image.src) ? cr.image.src : `${base}${cr.image.src.startsWith('/') ? '' : '/'}${cr.image.src}`,
      alt_text: cr.image.alt, license: 'Verify rights with host agency before publishing', credit: 'Supplier imagery — rights pending'
    }));
  }
  out.machine_readable_related_assets = Object.assign(out.machine_readable_related_assets || {}, {
    llms_txt: `${base}/llms.txt`, ai_discovery: `${base}/ai.json`, about_section_html: `${base}/#about`,
    price_validity_schema: `${base}/schemas/bundles-v1.json`
  });
  return out;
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
  console.log(`\nSunset & Sail build — mode: ${MODE} · today: ${isoDay(NOW.toISOString())} · production variant: ${PROD_ID}${REVIEW ? ' · PRIVATE REVIEW BUILD (launch gate off, noindex)' : ''}`);
  warnings.forEach(w => console.log(`  ⚠  ${w}`));
  errors.forEach(e => console.log(`  ✖  ${e}`));
};

// Every published artifact, generated up front so the launch gate can inspect it
const publishedSchema = { ...schema, $id: `${data.site.baseUrl.replace(/\/$/, '')}/schemas/bundles-v1.json`, title: `${data.site.name} — bundles.json (single source of truth)` };
const artifacts = {
  'index.html': pages[PROD_ID] || '',
  'llms.txt': buildLlmsTxt(),
  'robots.txt': buildRobotsTxt(),
  'ai.json': JSON.stringify(buildAiJson(), null, 2) + '\n',
  'schemas/bundles-v1.json': JSON.stringify(publishedSchema, null, 2) + '\n'
};
const mkOut = buildMediaKit();
if (mkOut) artifacts['media-kit.json'] = JSON.stringify(mkOut, null, 2) + '\n';

// Belt and braces: nothing PUBLISHED may carry placeholders or the reserved .example domain
if (PROD) {
  Object.entries(artifacts).forEach(([name, body]) => {
    let text = body;
    if (name.endsWith('.html')) text = body.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ');
    if (name.endsWith('.txt')) text = body.replace(/\[[^\]\n]+\]\(/g, '(');     // Markdown links are not placeholders
    if (name.startsWith('schemas/')) text = '';                                   // regex classes like [A-Z] are not placeholders
    const hits = [...new Set((text.match(/\[[^\]\n]{3,400}\]/g) || []))];
    if (hits.length) err(`PLACEHOLDER text in published ${name} (${hits.length}): ${hits.slice(0, 4).join(' | ')}${hits.length > 4 ? ' | …' : ''}`);
    if (/\.example\b/.test(body)) err(`published ${name} still uses the reserved .example domain`);
  });
}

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
Object.entries(artifacts).filter(([n]) => n !== 'index.html').forEach(([n, body]) => write(path.join(OUT, n), body));
write(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${data.site.baseUrl.replace(/\/$/, '')}/</loc><lastmod>${isoDay(data.lastUpdated)}</lastmod></url>\n</urlset>\n`);

// function data (read by functions/*.js at bundle time)
// Functions get the public catalog plus server-only settings (never served to browsers)
// Kept OUTSIDE functions/: that folder may only hold function entry points
write(path.join(ROOT, 'generated/functions-data.json'), JSON.stringify({ ...publicData(), quoteForm: data.quoteForm || null }, null, 2) + '\n');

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
