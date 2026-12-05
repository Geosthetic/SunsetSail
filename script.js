/**
 * Sunset & Sail Travel — script.js
 * Version: 3.0 · 2026-10-17
 *
 * Responsibilities:
 *  1. Enhance the Featured Cruises module with a live
 *     estimate engine (anchor price + preference deltas)
 *  2. Enforce price freshness (expires → stale fallback UI)
 *  3. Handle the quote request form (incl. estimate snapshot)
 *  4. Packing checklist drawer (unchanged feature set)
 *
 * PRICING MODEL:
 *  - Anchor price ships in index.html (static, crawlable, honest)
 *  - data/bundles.json supplies the adjustment deltas
 *  - Estimate = anchor + Σ(signed deltas for 6 dimensions)
 *  - Estimates are labelled "estimate"; only the advisor's written
 *    offer is firm.
 *
 * CHANGES v3.0:
 *  - REMOVED: tiered FALLBACK_BUNDLES catalog + renderBundles()
 *    (budget ranges retired as display mechanism)
 *  - ADDED:   estimator engine, staleness clock, air-restriction
 *             combinatorics, quote snapshot, segmented-control
 *             fallback, print-checklist class gate
 */

document.documentElement.classList.remove('no-js'); // JS-only controls may now show

/* ------------------------------------------------------------------
 * CONFIG
 * ------------------------------------------------------------------ */
const API_CONFIG = {
  baseUrl: '/v1', // same-origin; netlify.toml redirects /v1/* to functions
  endpoints: {
    bundles: '/bundles',        // GET  → { price_stale, featuredCruises, ... }
    quotes:  '/quote-requests'  // POST → quote request
  },
  timeoutMs: 6000,
  localCatalog: 'data/bundles.json' // relative, so preview variants load their own copy
};

/* Dimensions of the estimate, in display/breakdown order */
const ESTIMATE_DIMENSIONS = [
  'homeAirport',
  'dateFlexibility',
  'airMode',
  'cabinCategory',
  'occupancy',
  'hotelNights'
];

const STALE_POLL_MS = 60 * 60 * 1000; // re-check expiry hourly

/* ------------------------------------------------------------------
 * STATE
 * ------------------------------------------------------------------ */
let cruiseData = null; // parsed bundles.json (or API response)

/* ------------------------------------------------------------------
 * DATA LOADING
 *  Try API → fall back to local data/bundles.json → stay static.
 *  Static HTML already carries anchor prices, so total failure
 *  degrades gracefully (estimator simply never initializes).
 * ------------------------------------------------------------------ */
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_CONFIG.timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function loadCruiseData() {
  try {
    const res = await fetchWithTimeout(`${API_CONFIG.baseUrl}${API_CONFIG.endpoints.bundles}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json && Array.isArray(json.featuredCruises)) return json;
    throw new Error('Unexpected API shape');
  } catch (err) {
    console.info('Bundles API unavailable, trying local catalog.', err.message);
    try {
      const res = await fetch(API_CONFIG.localCatalog);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && Array.isArray(json.featuredCruises)) return json;
      throw new Error('Local catalog missing featuredCruises');
    } catch (err) {
      console.warn('Estimator disabled — static anchor prices remain.', err.message);
      return null;
    }
  }
}

/* ------------------------------------------------------------------
 * ESTIMATOR ENGINE
 * ------------------------------------------------------------------ */

/** Parse an ISO-ish timestamp leniently ('2026-10-31', full ISO, etc.) */
function parseTs(value) {
  if (!value) return NaN;
  const t = Date.parse(String(value).length <= 10 ? `${value}T00:00:00Z` : value);
  return t;
}

/** Anchor defaults: explicit in data, else infer (delta 0 key, else first). */
function anchorDefaults(cruise) {
  const explicit = cruise.anchorDefaults || cruise.anchorPrice?.defaults;
  const out = {};
  ESTIMATE_DIMENSIONS.forEach(dim => {
    if (explicit && explicit[dim]) { out[dim] = explicit[dim]; return; }
    const map = cruise.priceAdjustments?.[dim];
    if (!map) return;
    const zero = Object.keys(map).find(k => map[k] === 0);
    out[dim] = zero || Object.keys(map)[0];
  });
  return out;
}

/** Is cruise-line air selectable from this gateway? */
function airAllowed(cruise, dim, key, selections) {
  const program = cruise.airProgram;
  if (!program || dim !== 'airMode') return true;
  if (key !== 'cruise_line_air') return true;
  const gateway = selections.homeAirport;
  if (!gateway || !program.restrictedGateways) return true;
  return program.restrictedGateways.includes(gateway);
}

/** Recompute the estimate for one cruise card and repaint its UI. */
function computeEstimate(cruise, cardEl) {
  const defaults = anchorDefaults(cruise);
  const selections = {};
  let anchor = cruise.anchorPrice?.amount ?? null;
  if (typeof anchor !== 'number') { disableEstimator(cardEl, cruise); return; }

  let violation = null;
  let total = anchor;

  ESTIMATE_DIMENSIONS.forEach(dim => {
    const select = cardEl.querySelector(`[data-dimension="${dim}"]`);
    const val = select ? select.value : defaults[dim];
    selections[dim] = val;
    const delta = cruise.priceAdjustments?.[dim]?.[val];
    if (typeof delta !== 'number') {
      if (val != null) console.warn(`Missing delta: ${cruise.id}.${dim}.${val}`);
    } else {
      total += delta;
    }
    // Air-program combinatorics
    if (dim === 'airMode' && !airAllowed(cruise, dim, val, selections)) {
      violation = val;
    }
  });

  const note = cardEl.querySelector('.field-note');
  const airSelect = cardEl.querySelector('[data-dimension="airMode"]');
  if (airSelect) {
    const badOpt = airSelect.querySelector('option[value="cruise_line_air"]');
    if (badOpt) {
      badOpt.disabled = !airAllowed(cruise, 'airMode', 'cruise_line_air', selections);
    }
  }
  if (violation && airSelect) {
    // Never leave an impossible combination selected: the estimate, the quote
    // snapshot and the form would disagree. Switch to the next allowed air
    // option, explain why, and recompute.
    const fallback = [...airSelect.options].find(o => o.value !== 'cruise_line_air' && !o.disabled);
    if (fallback) {
      airSelect.value = fallback.value;
      const airport = cardEl.querySelector('[data-dimension="homeAirport"]');
      const where = airport ? airport.options[airport.selectedIndex].text.replace(/\s+—\s+included$/, '') : selections.homeAirport;
      if (note) {
        note.textContent = `Cruise-line air isn't offered from ${where}, so we switched to ` +
          `${fallback.text.toLowerCase()}. You can pick another air option.`;
        note.dataset.reason = 'air-switched';
      }
      computeEstimate(cruise, cardEl);
      return;
    }
  }
  if (violation) {
    if (note) {
      note.textContent = `Cruise-line air isn't available from ${selections.homeAirport}. ` +
        `Choose independent air or cruise-only.`;
      note.dataset.reason = 'air-restricted';
    }
    // No valid alternative exists: hold the last valid estimate and block the snapshot
    const cta = cardEl.querySelector('[data-prefill]');
    if (cta) delete cta.dataset.estimate;
    return;
  } else if (note && note.dataset.reason === 'air-restricted') {
    note.textContent = note.dataset.defaultText || '';
    delete note.dataset.reason;
  }

  /* Breakdown: one line per non-zero adjustment from the starting price */
  const adjustments = [];
  ESTIMATE_DIMENSIONS.forEach(dim => {
    const delta = cruise.priceAdjustments?.[dim]?.[selections[dim]];
    if (typeof delta === 'number' && delta !== 0) {
      adjustments.push({ label: dimensionLabel(dim, selections[dim]), amount: delta });
    }
  });

  const breakdown = cardEl.querySelector('.estimate-breakdown');
  if (breakdown) {
    // Keep the server-rendered, itemised breakdown (and its data-driven caveat)
    // until the visitor actually changes something.
    if (breakdown.dataset.serverHtml === undefined) breakdown.dataset.serverHtml = breakdown.innerHTML;
    if (!adjustments.length) {
      breakdown.innerHTML = breakdown.dataset.serverHtml;
    } else {
      const tpl = document.createElement('template'); tpl.innerHTML = breakdown.dataset.serverHtml;
      const caveat = tpl.content.querySelector('.estimate-caveat')?.textContent.trim() || '';
      const b = cruise.anchorPrice?.basis || {};
      const basis = [dimensionValue('cabinCategory', b.cabin).toLowerCase(), dimensionValue('occupancy', b.occupancy).toLowerCase(), b.gateway && `from ${b.gateway}`]
        .filter(Boolean).join(', ');
      breakdown.innerHTML =
        `<p class="estimate-line"><span>Starting price${basis ? ` (${escapeHtml(basis)})` : ''}</span><span class="estimate-value">${money(anchor)}</span></p>` +
        adjustments.map(l => `
        <p class="estimate-line"><span>${escapeHtml(l.label)}</span><span class="estimate-value">${fmtDelta(l.amount)}</span></p>`).join('') +
        `<p class="estimate-total"><span>Your estimated total, per person</span><span class="estimate-value">${money(total)}</span></p>` +
        (caveat ? `<p class="estimate-caveat">${escapeHtml(caveat)}</p>` : '');
    }
    breakdown.setAttribute('aria-live', 'polite');
  }

  /* Snapshot onto the CTA so the quote form captures selections */
  const cta = cardEl.querySelector('[data-prefill]');
  if (cta) {
    cta.dataset.estimate = total;
    cta.dataset.selections = JSON.stringify(selections);
    cta.dataset.priceAsOf = cruise.anchorPrice?.asOf || '';
    cta.dataset.validThrough = cruise.anchorPrice?.expires || '';
  }
}

/* Human labels come from bundles.json → estimatorLabels (same names as the dropdowns) */
function dimensionValue(dim, key) {
  if (key == null) return '';
  return cruiseData?.estimatorLabels?.dimensions?.[dim]?.options?.[key] || String(key).replace(/_/g, ' ');
}
function dimensionLabel(dim, key) {
  const title = cruiseData?.estimatorLabels?.dimensions?.[dim]?.title || dim;
  return `${title}: ${dimensionValue(dim, key)}`;
}

function money(n) { return `$${Number(n).toLocaleString()}`; }
function fmtDelta(n) { return (n >= 0 ? '+' : '−') + `$${Math.abs(Number(n)).toLocaleString()}`; }

function disableEstimator(cardEl, cruise) {
  console.warn(`No anchor price for ${cruise?.id} — estimator hidden.`);
  cardEl.querySelectorAll('[data-dimension]').forEach(el => el.disabled = true);
  const bd = cardEl.querySelector('.estimate-breakdown');
  if (bd) bd.hidden = true;
}

/* ------------------------------------------------------------------
 * STALENESS
 *  Past expires: hide figures, swap CTA, disable controls.
 *  script-side gate mirrors the build.js/CI server-side gate —
 *  belt and braces for a tab left open overnight.
 * ------------------------------------------------------------------ */
function applyStaleness(cruise, cardEl) {
  const expiry = parseTs(cruise?.anchorPrice?.expires);
  if (Number.isNaN(expiry)) return;
  const fresh = Date.now() < expiry && cardEl.dataset.noDepartures !== 'true';
  const dd = cruiseData?.displayDefaults || {};
  const cta = cardEl.querySelector('[data-prefill]');
  if (cta && !cta.dataset.originalText) cta.dataset.originalText = cta.textContent; // cache before first overwrite
  const stale = cardEl.querySelector('.price-stale');

  if (!fresh) {
    cardEl.classList.add('is-stale');
    cardEl.querySelectorAll('[data-dimension]').forEach(el => el.disabled = true);
    cardEl.querySelector('.estimate-breakdown')?.setAttribute('hidden', '');
    // No dead controls: the preferences can't change an expired price
    const toggle = cardEl.querySelector('.cruise-toggle');
    if (toggle) { toggle.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
    const prefs = cardEl.querySelector('.cruise-preferences');
    if (prefs) prefs.hidden = true;
    if (cta) cta.textContent = dd.staleCta || 'Request current pricing';
    if (stale) { stale.hidden = false; if (dd.staleMessage) stale.textContent = dd.staleMessage; }
  } else if (cardEl.classList.contains('is-stale')) {
    // Data got fresher (API refresh mid-session)
    cardEl.classList.remove('is-stale');
    cardEl.querySelectorAll('[data-dimension]').forEach(el => el.disabled = false);
    cardEl.querySelector('.estimate-breakdown')?.removeAttribute('hidden');
    const toggle = cardEl.querySelector('.cruise-toggle');
    if (toggle) toggle.hidden = false;
    if (cta && cta.dataset.originalText) cta.textContent = cta.dataset.originalText;
    if (stale) stale.hidden = true;
  }
}

/* ------------------------------------------------------------------
 * SAIL DATES — the page is static, so a sailing that departs between
 * deploys would stay listed. Re-check against today in the browser;
 * when no departures remain, the card degrades like an expired price.
 * ------------------------------------------------------------------ */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function refreshSailDates() {
  let anyGone = false;
  document.querySelectorAll('[data-role="sail-dates"]').forEach(dd => {
    let dates = [];
    try { dates = JSON.parse(dd.dataset.sailDates || '[]'); } catch (_) { return; }
    const left = dates.filter(d => Date.parse(`${d}T23:59:59Z`) >= Date.now());
    if (left.length === dates.length) return;
    dd.dataset.sailDates = JSON.stringify(left);
    const card = dd.closest('[data-cruise-id]');
    if (!left.length) {
      dd.textContent = 'New dates coming soon';
      if (card) card.dataset.noDepartures = 'true';
      anyGone = true;
      return;
    }
    const parts = left.map(d => { const t = new Date(`${d}T00:00:00Z`); return { m: MONTHS[t.getUTCMonth()], d: t.getUTCDate(), y: t.getUTCFullYear() }; });
    dd.textContent = parts.every(x => x.y === parts[0].y)
      ? `${parts.map(x => `${x.m} ${x.d}`).join(' · ')}, ${parts[0].y}`
      : parts.map(x => `${x.m} ${x.d}, ${x.y}`).join(' · ');
  });
  return anyGone;
}

function applyHotelAirStaleness() {
  if (!cruiseData) return;
  const dd = cruiseData.displayDefaults || {};
  document.querySelectorAll('[data-hotel-air-id]').forEach(card => {
    const item = (cruiseData.hotelAirBundles || []).find(h => h.id === card.dataset.hotelAirId);
    const expiry = parseTs(item?.expires);
    if (Number.isNaN(expiry)) return;
    const cta = card.querySelector('[data-prefill]');
    if (cta && !cta.dataset.originalText) cta.dataset.originalText = cta.textContent;
    const stale = card.querySelector('.price-stale');
    if (Date.now() >= expiry) {
      card.classList.add('is-stale');
      if (cta) cta.textContent = dd.staleCta || 'Request current pricing';
      if (stale) stale.hidden = false;
    } else if (card.classList.contains('is-stale')) {
      card.classList.remove('is-stale');
      if (cta && cta.dataset.originalText) cta.textContent = cta.dataset.originalText;
      if (stale) stale.hidden = true;
    }
  });
}

function startStalenessClock() {
  setInterval(() => {
    refreshSailDates();
    if (!cruiseData) return;
    document.querySelectorAll('[data-cruise-id]').forEach(cardEl => {
      const cruise = findCruise(cardEl.dataset.cruiseId);
      if (cruise) applyStaleness(cruise, cardEl);
    });
    applyHotelAirStaleness();
  }, STALE_POLL_MS);
}

function findCruise(id) {
  return (cruiseData?.featuredCruises || []).find(c => c.id === id);
}

/* ------------------------------------------------------------------
 * WIRING — estimator per card
 * ------------------------------------------------------------------ */
function wirePreferenceToggles() {
  document.querySelectorAll('[data-action="toggle-preferences"]').forEach(btn => {
    const panel = document.getElementById(btn.getAttribute('aria-controls'));
    if (!panel) return;
    btn.addEventListener('click', () => {
      const open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!open));
      panel.hidden = open;
    });
  });
}

function wireEstimators() {
  document.querySelectorAll('[data-cruise-id]').forEach(cardEl => {
    const cruise = findCruise(cardEl.dataset.cruiseId);
    if (!cruise) return;
    applyStaleness(cruise, cardEl);

    const note = cardEl.querySelector('.field-note');
    if (note) note.dataset.defaultText = note.textContent;

    cardEl.querySelectorAll('[data-dimension]').forEach(select => {
      select.addEventListener('change', () => {
        // A visitor's own change clears the "we switched your air option" notice
        if (note && note.dataset.reason === 'air-switched') {
          note.textContent = note.dataset.defaultText || '';
          delete note.dataset.reason;
        }
        computeEstimate(cruise, cardEl);
      });
    });
    computeEstimate(cruise, cardEl); // initial paint (should equal anchor)
  });
}

/* ------------------------------------------------------------------
 * QUOTE FORM
 *  Submits to API; falls back to mailto. Attaches a snapshot of the
 *  visitor's estimate context (cruise, selections, total, validity
 *  window) so the advisor rebuilds the exact figure they saw.
 * ------------------------------------------------------------------ */
async function submitQuote(payload) {
  try {
    const res = await fetchWithTimeout(
      `${API_CONFIG.baseUrl}${API_CONFIG.endpoints.quotes}`,
      { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) }
    );
    if (res.ok) return { ok: true };
    // A 4xx means the server understood and REJECTED the request — the visitor must fix it.
    // Only outages (network errors, 5xx) fall back to the email hand-off.
    if (res.status >= 400 && res.status < 500) {
      let body = {};
      try { body = await res.json(); } catch (_) {}
      return { ok: false, rejected: true, status: res.status, fields: body.fields || [] };
    }
    throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.warn('Quote API unavailable; falling back to mailto handoff.', err);
    return { ok: false, payload };
  }
}

const FIELD_INPUTS = { name: 'qName', email: 'qEmail', consent: 'qConsent' };
const FIELD_NAMES = { name: 'your name', email: 'a valid email address (e.g. name@example.com)', consent: 'the privacy consent' };

/* ------------------------------------------------------------------
 * PREFILL — every "Request this sailing" / bundle button carries the
 * visitor's choices into the quote form (all stay editable).
 * ------------------------------------------------------------------ */
const OCCUPANCY_TO_PARTY = { solo: 1, '2_adults': 2, '3_or_4_guests': 3 };

function setField(id, value) {
  const el = document.getElementById(id);
  if (!el || value == null || value === '') return false;
  if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === value)) return false;
  el.value = value;
  el.closest('.form-row')?.classList.add('prefilled');
  return true;
}

function readCardSelections(card) {
  const out = {};
  card.querySelectorAll('[data-dimension]').forEach(s => {
    out[s.dataset.dimension] = s.value;
    out[`${s.dataset.dimension}Label`] = (s.options[s.selectedIndex]?.text || '').replace(/\s+—\s+included$/, '').trim();
  });
  return out;
}

function applyPrefill(cta) {
  const form = document.getElementById('quoteForm');
  if (!form) return;
  form.querySelectorAll('.prefilled').forEach(r => r.classList.remove('prefilled'));
  const carried = [];
  const id = cta.dataset.prefill;
  let snapshot = null;
  if (setField('qInterest', id)) carried.push('sailing or bundle');

  const card = cta.closest('[data-cruise-id]');
  const hotelCard = cta.closest('[data-hotel-air-id]');

  if (card) {
    const sel = readCardSelections(card);
    if (setField('qDeparture', sel.homeAirportLabel)) carried.push('departure airport');
    if (setField('qFlexibility', sel.dateFlexibility)) carried.push('date flexibility');
    if (setField('qAirMode', sel.airMode)) carried.push('air arrangement');
    if (setField('qCabin', sel.cabinCategory)) carried.push('cabin');
    if (setField('qHotelNights', sel.hotelNights)) carried.push('hotel nights');
    const party = OCCUPANCY_TO_PARTY[sel.occupancy];
    const partyEl = document.getElementById('qParty');
    if (party && partyEl) { partyEl.value = party; partyEl.closest('.form-row')?.classList.add('prefilled'); carried.push('travelers'); }

    // Only snapshot a total the estimator actually computed for THESE selections
    if (!card.classList.contains('is-stale') && cta.dataset.estimate) {
      const picked = {};
      ESTIMATE_DIMENSIONS.forEach(dim => { picked[dim] = sel[dim]; });
      snapshot = {
        kind: 'cruise', bundleId: id, cruiseId: id,
        estimateTotal: Number(cta.dataset.estimate),
        selections: picked,
        priceAsOf: cta.dataset.priceAsOf || card.dataset.priceAsOf || '',
        validThrough: cta.dataset.validThrough || card.dataset.priceExpires || ''
      };
    }
  } else if (hotelCard) {
    let preset = {};
    try { preset = JSON.parse(cta.dataset.formPreset || '{}'); } catch (_) {}
    if (setField('qHotelNights', preset.hotelNights)) carried.push('hotel nights');
    const lodge = document.querySelector('.lodging-preference input[name="lodgingPreference"]:checked');
    if (lodge && setField('qLodging', lodge.value)) carried.push('lodging preference');
    if (!hotelCard.classList.contains('is-stale')) {
      snapshot = {
        kind: 'hotel_air', bundleId: id,
        estimateTotal: Number(hotelCard.dataset.anchorPrice) || null,
        selections: { lodgingPreference: lodge ? lodge.value : null },
        priceAsOf: hotelCard.dataset.priceAsOf || '',
        validThrough: hotelCard.dataset.priceExpires || ''
      };
    }
  }

  const snapEl = document.getElementById('qEstimateSnapshot');
  if (snapEl) snapEl.value = snapshot ? JSON.stringify(snapshot) : '';

  const note = document.getElementById('prefillNote');
  if (note) {
    const stale = (card || hotelCard)?.classList.contains('is-stale');
    note.textContent = stale
      ? 'Pricing for this option has expired — your advisor will confirm current pricing in your written offer.'
      : `Carried over from your selections: ${carried.join(', ')}. You can change anything below.`;
    note.hidden = !carried.length && !stale;
  }
}

/* Forget the carried-over price context (after sending, or when the visitor
   picks a different sailing by hand) so it can never ride along with an
   unrelated request. */
function clearPrefill() {
  const snapEl = document.getElementById('qEstimateSnapshot');
  if (snapEl) { snapEl.value = ''; snapEl.defaultValue = ''; }
  document.querySelectorAll('#quoteForm .prefilled').forEach(r => r.classList.remove('prefilled'));
  const note = document.getElementById('prefillNote');
  if (note) { note.hidden = true; note.textContent = ''; }
}

function wirePrefill() {
  document.querySelectorAll('[data-prefill]').forEach(cta => {
    cta.addEventListener('click', () => applyPrefill(cta));
  });
  const interest = document.getElementById('qInterest');
  if (interest) interest.addEventListener('change', () => {
    let snap = null;
    try { snap = JSON.parse(document.getElementById('qEstimateSnapshot')?.value || 'null'); } catch (_) {}
    if (snap && snap.bundleId !== interest.value) clearPrefill();
  });
}

/* Lodging: the segmented control in "Hotels + Airfare" and the form's
   dropdown are one preference — keep them in step both ways. */
function wireLodgingSync() {
  const sel = document.getElementById('qLodging');
  const radios = document.querySelectorAll('.lodging-preference input[name="lodgingPreference"]');
  if (!sel || !radios.length) return;
  radios.forEach(r => r.addEventListener('change', () => {
    if (!r.checked) return;
    sel.value = r.value;
    sel.closest('.form-row')?.classList.add('prefilled');
  }));
  sel.addEventListener('change', () => {
    radios.forEach(r => { r.checked = (r.value === sel.value); });
    radios.forEach(r => { if (r.checked) r.dispatchEvent(new Event('change', { bubbles: true })); });
  });
}

function collectSnapshot(ctaData) {
  if (!ctaData?.estimate) return null;
  return {
    cruiseId: ctaData.prefill,
    estimateTotal: Number(ctaData.estimate),
    selections: JSON.parse(ctaData.selections || '{}'),
    priceAsOf: ctaData.priceAsOf,
    validThrough: ctaData.validThrough
  };
}

function wireQuoteForm() {
  const form = document.getElementById('quoteForm');
  const status = document.getElementById('formStatus');
  if (!form) return;

  wirePrefill();
  wireLodgingSync();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;

    const consentCheckbox = document.getElementById('qConsent');
    if (!consentCheckbox || !consentCheckbox.checked) {
      status.className = 'error';
      status.textContent = 'Please accept the privacy consent to continue.';
      consentCheckbox.focus();
      return;
    }

    const formData = Object.fromEntries(new FormData(form));
    if (formData.website) {            // spam trap filled: pretend success, send nothing anywhere
      status.className = 'success'; status.textContent = 'Thanks! Your quote request was received.'; form.reset(); return;
    }
    delete formData.website;
    formData.partySize = Number(formData.partySize) || 2;
    formData.lodgingRequired = formData.lodgingRequired === 'true';
    formData.submittedAt = new Date().toISOString();
    if (formData.estimateSnapshot) {
      try { formData.estimateSnapshot = JSON.parse(formData.estimateSnapshot); } catch (_) {}
    }

    status.className = '';
    status.textContent = 'Sending your request…';
    const result = await submitQuote(formData);

    if (result.rejected) {
      status.className = 'error';
      const f = (result.fields || []).filter(x => FIELD_NAMES[x]);
      status.textContent = f.length
        ? `Please check ${f.map(x => FIELD_NAMES[x]).join(' and ')}, then send again.`
        : (result.status === 413 ? 'Your message is too long — please shorten the notes and send again.' : 'Please check the form and send again.');
      const first = f.length && document.getElementById(FIELD_INPUTS[f[0]]);
      if (first) { first.setAttribute('aria-invalid', 'true'); first.focus(); first.addEventListener('input', () => first.removeAttribute('aria-invalid'), { once: true }); }
      return;
    }

    if (result.ok) {
      status.className = 'success';
      const reply = form.dataset.responseTime || cruiseData?.contact?.responseTime || 'soon';
      status.textContent = `Thanks! Your quote request was received — expect a reply ${reply}.`;
      form.reset();
      clearPrefill(); // reset() does not clear hidden inputs
      document.querySelectorAll('.lodging-preference input[name="lodgingPreference"]').forEach(r => { r.checked = false; });
      document.querySelectorAll('.segmented').forEach(g => g.dispatchEvent(new Event('change')));
    } else {
      const s = formData.estimateSnapshot || {};
      const subject = encodeURIComponent(
        `Quote request: ${formData.interest || s.cruiseId || 'vacation bundle'} (${formData.partySize} travelers)`);
      const body = encodeURIComponent(
        `Name: ${formData.name}\n` +
        `Email: ${formData.email}\n` +
        `Phone: ${formData.phone || 'Not provided'}\n` +
        `Departure: ${formData.departureCity}\n` +
        `Bundle Interest: ${formData.interest || 'Not specified'}\n` +
        `Travelers: ${formData.partySize}\n` +
        `Preferred Dates: ${formData.preferredDates || 'Flexible'}\n` +
        `Pre-cruise hotel nights: ${formData.hotelNights || 'Not specified'}\n` +
        `Lodging Preference: ${formData.lodgingPreference || 'None'}${formData.lodgingRequired ? ' (REQUIRED — must be met)' : ''}\n` +
        `Budget Tier: ${formData.budgetTier || 'Not specified'}\n` +
        (s.estimateTotal ? `Estimated Total Seen: ${money(s.estimateTotal)} ` +
          `(prices as of ${s.priceAsOf || 'n/a'}, valid through ${s.validThrough || 'n/a'})\n` +
          `Selections: ${JSON.stringify(s.selections)}\n` : '') +
        `Traveler Info: ${formData.travelerInfo || 'Not provided'}\n` +
        `Notes: ${formData.notes}`
      );
      const to = form.dataset.quoteEmail || cruiseData?.contact?.email;
      if (!to) {
        status.className = 'error';
        status.textContent = 'Sorry — we couldn\'t send your request. Please call us or try again shortly.';
        return;
      }
      window.location.href = `mailto:${to}?subject=${subject}&body=${body}`;
      status.textContent = 'Opening your email app to finish sending the request…';
    }
  });
}

/* ------------------------------------------------------------------
 * SEGMENTED CONTROL — .is-checked fallback for engines without :has()
 * ------------------------------------------------------------------ */
function wireSegmentedControls() {
  document.querySelectorAll('.segmented').forEach(group => {
    const labels = group.querySelectorAll('label');
    const sync = () => labels.forEach(l => {
      const input = l.querySelector('input[type="radio"]');
      if (input) l.classList.toggle('is-checked', input.checked);
    });
    group.addEventListener('change', sync);
    sync();
  });
}

/* ------------------------------------------------------------------
 * BUNDLE SWITCHER — one featured panel visible at a time; the rail
 * beside it swaps to any other bundle. Without JS every panel simply
 * stacks (the rail stays hidden), so nothing is lost.
 * ------------------------------------------------------------------ */
function wireBundleSwitcher() {
  const rail = document.getElementById('bundleSwitcher');
  const panels = [...document.querySelectorAll('.featured-panel')];
  if (!rail || panels.length < 2) return;
  const buttons = [...rail.querySelectorAll('[data-switch]')];
  if (!buttons.length) return;
  const show = (id) => {
    panels.forEach(p => { p.hidden = p.dataset.panelId !== id; });
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.switch === id)));
  };
  buttons.forEach(b => b.addEventListener('click', () => show(b.dataset.switch)));
  show(buttons[0].dataset.switch);
  rail.hidden = false;
}

/* ------------------------------------------------------------------
 * UTILITIES
 * ------------------------------------------------------------------ */
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = String(str ?? '');
  return div.innerHTML;
}

function capitalize(str) {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
}

/* ------------------------------------------------------------------
 * PAPER SFX — generated with WebAudio (no audio asset to host).
 * Skipped when the visitor prefers reduced motion; only ever fires
 * from a user gesture, so autoplay policies are never an issue.
 * ------------------------------------------------------------------ */
const Sfx = (() => {
  let ctx;
  function paper(strength = 1) {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
      const dur = 0.16 + 0.08 * strength;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        const env = Math.pow(1 - i / d.length, 2.4);
        d[i] = (Math.random() * 2 - 1) * env * (Math.random() > 0.55 ? 1 : 0.3);
      }
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 3000; f.Q.value = 0.6;
      const g = ctx.createGain(); g.gain.value = 0.16 * strength;
      src.connect(f); f.connect(g); g.connect(ctx.destination); src.start();
    } catch (_) { /* audio is a nicety, never a dependency */ }
  }
  return { paper };
})();

/* ------------------------------------------------------------------
 * PACKING CHECKLIST DRAWER
 *  Content lives in data/bundles.json -> packingList (client-editable).
 *  build.js pre-renders it into #packBody; if that is empty (raw,
 *  unbuilt page) hydrate() renders it from the loaded JSON instead.
 *  Markup contract (matches style.css):
 *    .pack-panel.open · .pack-overlay.show · .pack-category > h3
 *    .pack-item > input[data-pack-id] + label
 * ------------------------------------------------------------------ */
const PackList = (() => {
  const STORE_KEY = 'ss_packlist_v2';
  let trigger, overlay, panel, body, progress, lastFocus, ready = false;

  const load = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (_) { return {}; } };
  const save = (s) => { try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (_) {} };
  const slug = (s) => String(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  const boxes = () => [...body.querySelectorAll('input[data-pack-id]')];

  function renderFromData(pl) {
    body.innerHTML = pl.categories.map(cat => {
      const cs = slug(cat.name);
      return `<div class="pack-category"><h3>${escapeHtml(cat.name)}</h3>` +
        cat.items.map(it => {
          const id = `pk-${cs}-${slug(it)}`;
          return `<div class="pack-item"><input type="checkbox" id="${id}" data-pack-id="${id}"><label for="${id}">${escapeHtml(it)}</label></div>`;
        }).join('') + '</div>';
    }).join('');
  }

  function restore() {
    const state = load();
    boxes().forEach(b => {
      b.checked = !!state[b.dataset.packId];
      b.closest('.pack-item')?.classList.toggle('checked', b.checked);
    });
    updateProgress();
  }

  function updateProgress() {
    const all = boxes();
    progress.textContent = all.length ? `${all.filter(b => b.checked).length} of ${all.length} packed` : '';
  }

  /* aria-modal is a promise: while open, the rest of the page is inert and
     Tab / Shift+Tab cycle inside the panel. */
  const background = () => [...document.body.children].filter(el => el !== panel && el !== overlay && el.tagName !== 'SCRIPT');
  const focusables = () => [...panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.disabled && el.offsetParent !== null);
  function trapTab(e) {
    if (e.key !== 'Tab' || !panel.classList.contains('open')) return;
    const f = focusables(); if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (!panel.contains(document.activeElement)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function open() {
    lastFocus = document.activeElement;
    overlay.hidden = false; panel.hidden = false;
    background().forEach(el => { el.inert = true; });
    requestAnimationFrame(() => { panel.classList.add('open'); overlay.classList.add('show'); });
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', trapTab);
    Sfx.paper(1);
    panel.querySelector('.pack-close')?.focus();
  }
  function close() {
    panel.classList.remove('open'); overlay.classList.remove('show');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', trapTab);
    background().forEach(el => { el.inert = false; });
    Sfx.paper(0.7);
    setTimeout(() => { overlay.hidden = true; panel.hidden = true; }, 260);
    (lastFocus || trigger).focus();
  }

  function setAll(val) {
    const state = {};
    boxes().forEach(b => {
      b.checked = val; b.closest('.pack-item')?.classList.toggle('checked', val);
      if (val) state[b.dataset.packId] = true;
    });
    save(state); updateProgress(); Sfx.paper(1.2);
  }

  function download() {
    const lines = [panel.querySelector('#packTitle').textContent.trim(), ''];
    body.querySelectorAll('.pack-category').forEach(cat => {
      lines.push(cat.querySelector('h3').textContent.toUpperCase());
      cat.querySelectorAll('.pack-item').forEach(it => {
        lines.push(`[${it.querySelector('input').checked ? 'x' : ' '}] ${it.querySelector('label').textContent}`);
      });
      lines.push('');
    });
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'packing-checklist.txt' });
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  }

  function print() {
    Sfx.paper(1.2);
    document.body.classList.add('print-checklist');
    window.addEventListener('afterprint', () => document.body.classList.remove('print-checklist'), { once: true });
    window.print();
  }

  function init() {
    trigger  = document.getElementById('packTrigger');
    overlay  = document.getElementById('packOverlay');
    panel    = document.getElementById('packPanel');
    body     = document.getElementById('packBody');
    progress = document.getElementById('packProgress');
    if (!trigger || !overlay || !panel || !body || !progress) return;

    trigger.addEventListener('click', open);
    overlay.addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.classList.contains('open')) close(); });

    body.addEventListener('change', (e) => {
      const b = e.target.closest('input[data-pack-id]');
      if (!b) return;
      b.closest('.pack-item')?.classList.toggle('checked', b.checked);
      const state = load();
      if (b.checked) state[b.dataset.packId] = true; else delete state[b.dataset.packId];
      save(state); updateProgress(); Sfx.paper(0.35);
    });

    panel.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      ({ close, print, download, selectAll: () => setAll(true), clear: () => setAll(false) })[btn.dataset.action]?.();
    });

    ready = true;
    if (boxes().length) restore();
    else trigger.hidden = true; // nothing to show until data arrives (hydrate) — never a dead button
  }

  /** Called after bundles.json loads; only acts on an unbuilt page. */
  function hydrate(pl) {
    if (!ready || boxes().length || !pl || !pl.categories) return;
    renderFromData(pl); restore(); trigger.hidden = false;
  }

  return { init, hydrate };
})();

/* ------------------------------------------------------------------
 * INIT
 * ------------------------------------------------------------------ */
document.addEventListener('DOMContentLoaded', async () => {
  PackList.init(); // works from pre-rendered markup, independent of data load
  cruiseData = await loadCruiseData();
  PackList.hydrate(cruiseData && cruiseData.packingList);
  refreshSailDates();
  wireBundleSwitcher();
  wirePreferenceToggles();
  wireEstimators();
  applyHotelAirStaleness();
  wireQuoteForm();
  wireSegmentedControls();
  startStalenessClock();
});
