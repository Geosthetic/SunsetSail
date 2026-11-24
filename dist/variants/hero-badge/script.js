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
  if (violation) {
    if (note) {
      note.textContent = `Cruise-line air isn't available from ${selections.homeAirport}. ` +
        `Choose independent air or cruise-only.`;
      note.dataset.reason = 'air-restricted';
    }
    // Hold the last valid estimate rather than showing a bogus total
    return;
  } else if (note && note.dataset.reason === 'air-restricted') {
    note.textContent = note.dataset.defaultText || '';
    delete note.dataset.reason;
  }

  /* Breakdown: anchor line + one line per non-zero delta */
  const lines = [{ label: 'Anchor price', amount: anchor }];
  ESTIMATE_DIMENSIONS.forEach(dim => {
    const delta = cruise.priceAdjustments?.[dim]?.[selections[dim]];
    if (typeof delta === 'number' && delta !== 0) {
      lines.push({ label: dimensionLabel(dim, selections[dim]), amount: delta });
    }
  });

  const breakdown = cardEl.querySelector('.estimate-breakdown');
  if (breakdown) {
    breakdown.innerHTML =
      lines.map(l => `
        <div class="estimate-line">
          <span>${escapeHtml(l.label)}</span>
          <span class="estimate-value">${fmtDelta(l.amount)}</span>
        </div>`).join('') +
      `<div class="estimate-total">
         <span>Your estimated total</span>
         <span class="estimate-value">${money(total)}</span>
       </div>
       <p class="estimate-caveat">Estimate only — your final price is confirmed
       in a written offer from your advisor.</p>`;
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

function dimensionLabel(dim, key) {
  const dict = {
    homeAirport: `From ${key.replace(/_/g, ' ')}`,
    dateFlexibility: 'Date flexibility',
    airMode: key.replace(/_/g, ' '),
    cabinCategory: key.replace(/_/g, ' '),
    occupancy: key.replace(/_/g, ' '),
    hotelNights: key === 'none' ? 'No hotel stay' : `Hotel (${key.replace(/_/g, ' ')})`
  };
  return dict[dim] || key;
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
  const fresh = Date.now() < expiry;
  const dd = cruiseData?.displayDefaults || {};
  const cta = cardEl.querySelector('[data-prefill]');
  if (cta && !cta.dataset.originalText) cta.dataset.originalText = cta.textContent; // cache before first overwrite
  const stale = cardEl.querySelector('.price-stale');

  if (!fresh) {
    cardEl.classList.add('is-stale');
    cardEl.querySelectorAll('[data-dimension]').forEach(el => el.disabled = true);
    cardEl.querySelector('.estimate-breakdown')?.setAttribute('hidden', '');
    if (cta) cta.textContent = dd.staleCta || 'Request current pricing';
    if (stale) { stale.hidden = false; if (dd.staleMessage) stale.textContent = dd.staleMessage; }
  } else if (cardEl.classList.contains('is-stale')) {
    // Data got fresher (API refresh mid-session)
    cardEl.classList.remove('is-stale');
    cardEl.querySelectorAll('[data-dimension]').forEach(el => el.disabled = false);
    cardEl.querySelector('.estimate-breakdown')?.removeAttribute('hidden');
    if (cta && cta.dataset.originalText) cta.textContent = cta.dataset.originalText;
    if (stale) stale.hidden = true;
  }
}

function startStalenessClock() {
  setInterval(() => {
    if (!cruiseData) return;
    document.querySelectorAll('[data-cruise-id]').forEach(cardEl => {
      const cruise = findCruise(cardEl.dataset.cruiseId);
      if (cruise) applyStaleness(cruise, cardEl);
    });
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
      select.addEventListener('change', () => computeEstimate(cruise, cardEl));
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { ok: true };
  } catch (err) {
    console.warn('Quote API unavailable; falling back to mailto handoff.', err);
    return { ok: false, payload };
  }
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

  /* Prefill from any cruise CTA click */
  document.querySelectorAll('[data-prefill]').forEach(cta => {
    cta.addEventListener('click', () => {
      const select = document.getElementById('qInterest');
      if (select) select.value = cta.dataset.prefill;
      const lastSnap = collectSnapshot(cta.dataset);
      if (lastSnap) {
        const snapEl = document.getElementById('qEstimateSnapshot');
        if (snapEl) snapEl.value = JSON.stringify(lastSnap);
      }
    });
  });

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
    formData.partySize = Number(formData.partySize) || 2;
    formData.lodgingRequired = formData.lodgingRequired === 'true';
    formData.submittedAt = new Date().toISOString();
    if (formData.estimateSnapshot) {
      try { formData.estimateSnapshot = JSON.parse(formData.estimateSnapshot); } catch (_) {}
    }

    status.className = '';
    status.textContent = 'Sending your request…';
    const result = await submitQuote(formData);

    if (result.ok) {
      status.className = 'success';
      status.textContent = 'Thanks! Your quote request was received — expect a reply within 1 business day.';
      form.reset();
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
        `Lodging Preference: ${formData.lodgingPreference || 'None'}${formData.lodgingRequired ? ' (REQUIRED — must be met)' : ''}\n` +
        `Budget Tier: ${formData.budgetTier || 'Not specified'}\n` +
        (s.estimateTotal ? `Estimated Total Seen: ${money(s.estimateTotal)} ` +
          `(prices as of ${s.priceAsOf || 'n/a'}, valid through ${s.validThrough || 'n/a'})\n` +
          `Selections: ${JSON.stringify(s.selections)}\n` : '') +
        `Traveler Info: ${formData.travelerInfo || 'Not provided'}\n` +
        `Notes: ${formData.notes}`
      );
      window.location.href = `mailto:quotes@sunsetsailtravel.example?subject=${subject}&body=${body}`;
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
 * CAROUSEL CONTROLS — arrow-key + button scrolling (mobile row)
 * ------------------------------------------------------------------ */
function wireCarouselControls() {
  const track = document.querySelector('.cruise-carousel');
  const controls = document.querySelector('.carousel-controls');
  if (!track || !controls) return;
  const step = () => (track.querySelector('.cruise-card')?.offsetWidth || 320) + 20;
  controls.querySelectorAll('button').forEach(btn => {
    btn.addEventListener('click', () => {
      track.scrollBy({ left: btn.dataset.dir === 'prev' ? -step() : step(), behavior: 'smooth' });
    });
  });
  track.setAttribute('tabindex', '0');
  track.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft')  { e.preventDefault(); track.scrollBy({ left: -step(), behavior: 'smooth' }); }
    if (e.key === 'ArrowRight') { e.preventDefault(); track.scrollBy({ left:  step(), behavior: 'smooth' }); }
  });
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

  function open() {
    lastFocus = document.activeElement;
    overlay.hidden = false; panel.hidden = false;
    requestAnimationFrame(() => { panel.classList.add('open'); overlay.classList.add('show'); });
    trigger.setAttribute('aria-expanded', 'true');
    Sfx.paper(1);
    panel.querySelector('.pack-close')?.focus();
  }
  function close() {
    panel.classList.remove('open'); overlay.classList.remove('show');
    trigger.setAttribute('aria-expanded', 'false');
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
  wirePreferenceToggles();
  wireEstimators();
  wireQuoteForm();
  wireSegmentedControls();
  wireCarouselControls();
  startStalenessClock();
});
