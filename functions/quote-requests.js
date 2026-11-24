/**
 * POST /v1/quote-requests
 * - Validates the request; consent is mandatory.
 * - estimateSnapshot is re-derived SERVER-SIDE from bundles data: the anchor
 *   amount and validity window stored on the request come from our data, never
 *   from the client. The client's own total is kept only as "seen by visitor".
 * - Delivery: POSTs JSON to QUOTE_WEBHOOK_URL (Slack/Make/Zapier/email relay).
 *   If it is unset or fails we answer 503 so script.js falls back to mailto —
 *   a quote is never silently lost.
 * Not implemented here (needs an email provider): visitor auto-reply.
 */
const data = require('./_data/bundles.public.json');

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
const clip = (v, n = 2000) => (typeof v === 'string' ? v.trim().slice(0, n) : v);
const DIMS = ['homeAirport', 'dateFlexibility', 'airMode', 'cabinCategory', 'occupancy', 'hotelNights'];

function buildSnapshot(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const c = data.featuredCruises.find(x => x.id === raw.cruiseId);
  if (!c) return { cruiseId: String(raw.cruiseId || ''), verified: false, reason: 'unknown_cruise' };
  const a = c.anchorPrice;
  const stale = now >= Date.parse(a.expires);
  let serverTotal = a.amount;
  const sel = (raw.selections && typeof raw.selections === 'object') ? raw.selections : {};
  DIMS.forEach(d => { const delta = c.priceAdjustments && c.priceAdjustments[d] && c.priceAdjustments[d][sel[d]]; if (typeof delta === 'number') serverTotal += delta; });
  return {
    cruiseId: c.id,
    anchorAmount: a.amount, anchorAsOf: a.asOf, anchorExpires: a.expires, anchorBasis: a.basis,
    selections: sel, serverEstimateTotal: serverTotal,
    visitorSawTotal: Number(raw.estimateTotal) || null,
    matchesWhatVisitorSaw: Number(raw.estimateTotal) === serverTotal,
    priceStaleAtSubmit: stale, verified: true
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'method_not_allowed' });
  if ((event.body || '').length > 20000) return reply(413, { error: 'too_large' });

  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (_) { return reply(400, { error: 'invalid_json' }); }

  const problems = [];
  if (!clip(b.name)) problems.push('name');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clip(b.email) || '')) problems.push('email');
  if (b.consent !== true && b.consent !== 'on' && b.consent !== 'true') problems.push('consent');
  if (b.website) return reply(200, { status: 'received' }); // honeypot field, silently dropped
  if (problems.length) return reply(422, { error: 'invalid', fields: problems });

  const now = Date.now();
  const lodgingOk = (data.lodgingOptions.options || []).map(o => o.value);
  const record = {
    receivedAt: new Date(now).toISOString(),
    contact: { name: clip(b.name, 200), email: clip(b.email, 200), phone: clip(b.phone, 60) },
    trip: {
      interest: clip(b.interest, 80), departureCity: clip(b.departureCity, 120), partySize: Number(b.partySize) || 2,
      preferredDates: clip(b.preferredDates, 60), dateFlexibility: clip(b.dateFlexibility, 40), cabinCategory: clip(b.cabinCategory, 40),
      airMode: clip(b.airMode, 40), budgetTier: clip(b.budgetTier, 40)
    },
    lodging: {
      preference: lodgingOk.includes(b.lodgingPreference) ? b.lodgingPreference : null,
      required: b.lodgingRequired === true || b.lodgingRequired === 'true',
      advisorNote: (b.lodgingRequired === true || b.lodgingRequired === 'true') ? 'REQUIRED — offer only this lodging type' : 'Soft preference'
    },
    travelerInfo: clip(b.travelerInfo), notes: clip(b.notes),
    estimateSnapshot: buildSnapshot(b.estimateSnapshot, now),
    serviceFee: { mandatory: data.serviceFee.mandatory, includedInAnchor: data.serviceFee.includedInAnchor },
    consent: { given: true }
  };

  const hook = process.env.QUOTE_WEBHOOK_URL;
  if (!hook) { console.error('QUOTE_WEBHOOK_URL not set'); return reply(503, { error: 'delivery_unavailable' }); }
  try {
    const res = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record) });
    if (!res.ok) throw new Error(`webhook ${res.status}`);
  } catch (e) { console.error('quote delivery failed', e.message); return reply(503, { error: 'delivery_unavailable' }); }

  return reply(200, { status: 'received', reply_within: '1 business day' });
};
