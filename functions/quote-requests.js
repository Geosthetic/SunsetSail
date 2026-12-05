/**
 * POST /v1/quote-requests
 *
 * 1. Validates the request (consent mandatory, honeypot field "website").
 * 2. Re-derives the price snapshot SERVER-SIDE (cruise or hotel+air): anchor amount and
 *    validity window come from our own data, never from the browser.
 * 3. Delivers it — first configured option wins:
 *      A) Microsoft 365 (Graph sendMail)  env: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET,
 *                                              MS_SENDER (mailbox), QUOTE_TO (optional, defaults to MS_SENDER)
 *      B) Generic webhook                 env: QUOTE_WEBHOOK_URL   (Make / Zapier / Formspree-style endpoint)
 *    If neither is configured, or delivery fails, we answer 503 and script.js falls back to
 *    the visitor's email app — a quote request is never silently lost.
 * 4. Optional visitor acknowledgement (Microsoft 365 only) when
 *    bundles.json -> quoteForm.ackEmail.enabled is true.
 */
const data = require('../generated/functions-data.json');

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
const clip = (v, n = 2000) => (typeof v === 'string' ? v.trim().slice(0, n) : v);
const DIMS = ['homeAirport', 'dateFlexibility', 'airMode', 'cabinCategory', 'occupancy', 'hotelNights'];

function buildSnapshot(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.bundleId || raw.cruiseId;
  const c = data.featuredCruises.find(x => x.id === id);
  if (c) {
    const a = c.anchorPrice;
    const given = (raw.selections && typeof raw.selections === 'object') ? raw.selections : {};
    const sel = {}, assumed = [], unknown = [];
    let serverTotal = a.amount;
    DIMS.forEach(d => {
      const map = (c.priceAdjustments && c.priceAdjustments[d]) || {};
      let v = given[d];
      if (v == null || v === '') { v = Object.keys(map).find(k => map[k] === 0); assumed.push(d); }  // missing → the anchor's default
      else if (!(v in map)) { unknown.push(`${d}=${v}`); return; }
      sel[d] = v;
      if (typeof map[v] === 'number') serverTotal += map[v];
    });
    const gw = c.airProgram && c.airProgram.restrictedGateways;
    const airBlocked = sel.airMode === 'cruise_line_air' && Array.isArray(gw) && sel.homeAirport && !gw.includes(sel.homeAirport);
    if (unknown.length || airBlocked) {
      // Never stamp a price as verified for a trip that cannot be booked as described
      return {
        kind: 'cruise', bundleId: c.id, verified: false,
        reason: unknown.length ? 'unknown_option' : 'air_not_available_from_gateway',
        detail: unknown.length ? unknown : `cruise-line air is offered only from ${gw.join(', ')}`,
        selections: given, visitorSawTotal: Number(raw.estimateTotal) || null,
        anchorAsOf: a.asOf, anchorExpires: a.expires
      };
    }
    return {
      kind: 'cruise', bundleId: c.id, verified: true, ...(assumed.length ? { assumedDefaults: assumed } : {}),
      anchorAmount: a.amount, anchorAsOf: a.asOf, anchorExpires: a.expires, anchorBasis: a.basis,
      selections: sel, serverEstimateTotal: serverTotal,
      visitorSawTotal: Number(raw.estimateTotal) || null,
      matchesWhatVisitorSaw: Number(raw.estimateTotal) === serverTotal,
      priceStaleAtSubmit: now >= Date.parse(a.expires)
    };
  }
  const h = data.hotelAirBundles.find(x => x.id === id);
  if (h) {
    return {
      kind: 'hotel_air', bundleId: h.id, verified: true,
      fromPrice: h.fromPrice, anchorAsOf: h.asOf, anchorExpires: h.expires,
      visitorSawTotal: Number(raw.estimateTotal) || null,
      matchesWhatVisitorSaw: Number(raw.estimateTotal) === h.fromPrice,
      priceStaleAtSubmit: now >= Date.parse(h.expires)
    };
  }
  return { bundleId: String(id || ''), verified: false, reason: 'unknown_bundle' };
}

function emailText(r) {
  const s = r.estimateSnapshot, L = [];
  L.push(`NEW QUOTE REQUEST — ${r.receivedAt}`, '');
  L.push(`Name:   ${r.contact.name}`, `Email:  ${r.contact.email}`, `Phone:  ${r.contact.phone || '—'}`, '');
  L.push(`Interest:        ${r.trip.interest || '—'}`, `Departure:       ${r.trip.departureCity || '—'}`, `Travelers:       ${r.trip.partySize}`,
    `Preferred dates: ${r.trip.preferredDates || '—'}  (${r.trip.dateFlexibility || 'n/a'})`, `Cabin:           ${r.trip.cabinCategory || '—'}`,
    `Air:             ${r.trip.airMode || '—'}`, `Hotel nights:    ${r.trip.hotelNights || '—'}`, '');
  L.push(`LODGING: ${r.lodging.preference || 'no preference'}${r.lodging.required ? '  *** REQUIRED — offer only this type ***' : ''}`, '');
  if (s && s.verified) {
    L.push('PRICE THE VISITOR SAW (verified against our data):');
    if (s.kind === 'cruise') L.push(`  Anchor ${s.anchorAmount} → estimate ${s.serverEstimateTotal}${s.matchesWhatVisitorSaw ? '' : `  (visitor saw ${s.visitorSawTotal})`}`);
    else L.push(`  From ${s.fromPrice}`);
    L.push(`  Valid ${String(s.anchorAsOf).slice(0, 10)} → ${String(s.anchorExpires).slice(0, 10)}${s.priceStaleAtSubmit ? '   *** EXPIRED at submit — re-quote ***' : ''}`);
    if (s.assumedDefaults) L.push(`  (not chosen by the visitor, priced at the default: ${s.assumedDefaults.join(', ')})`);
    L.push('');
  } else if (s && s.verified === false) {
    const why = { unknown_option: 'it used options we do not offer', air_not_available_from_gateway: 'cruise-line air is not offered from that airport', interest_mismatch: 'it belonged to a different bundle', unknown_bundle: 'the bundle is unknown' }[s.reason] || s.reason;
    L.push(`PRICE NOT VERIFIED — ${why}${s.detail ? ` (${Array.isArray(s.detail) ? s.detail.join(', ') : s.detail})` : ''}. Quote from scratch.`, '');
  }
  if (r.travelerInfo) L.push('Traveler info:', r.travelerInfo, '');
  if (r.notes) L.push('Notes:', r.notes, '');
  L.push('— Estimates are not offers. Reply with a written offer. —');
  return L.join('\n');
}

/* ---------- Microsoft 365 (Graph) ---------- */
const graphConfigured = () => ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_SENDER'].every(k => process.env[k]);
async function graphToken() {
  const e = process.env;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(e.MS_TENANT_ID)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: e.MS_CLIENT_ID, client_secret: e.MS_CLIENT_SECRET, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' })
  });
  if (!res.ok) throw new Error(`graph token ${res.status}`);
  return (await res.json()).access_token;
}
async function graphSend(token, { to, subject, text, replyTo }) {
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(process.env.MS_SENDER)}/sendMail`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { subject, body: { contentType: 'Text', content: text }, toRecipients: [{ emailAddress: { address: to } }], ...(replyTo ? { replyTo: [{ emailAddress: { address: replyTo } }] } : {}) }, saveToSentItems: true })
  });
  if (res.status !== 202) throw new Error(`graph sendMail ${res.status}`);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: 'method_not_allowed' });
  if ((event.body || '').length > 20000) return reply(413, { error: 'too_large' });

  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (_) { return reply(400, { error: 'invalid_json' }); }
  if (b.website) return reply(200, { status: 'received' }); // honeypot

  const problems = [];
  if (!clip(b.name)) problems.push('name');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clip(b.email) || '')) problems.push('email');
  if (b.consent !== true && b.consent !== 'on' && b.consent !== 'true') problems.push('consent');
  if (problems.length) return reply(422, { error: 'invalid', fields: problems });

  const now = Date.now();
  const lodgingOk = (data.lodgingOptions.options || []).map(o => o.value);
  const lodgingRequired = b.lodgingRequired === true || b.lodgingRequired === 'true';
  const record = {
    receivedAt: new Date(now).toISOString(),
    contact: { name: clip(b.name, 200), email: clip(b.email, 200), phone: clip(b.phone, 60) },
    trip: {
      interest: clip(b.interest, 80), departureCity: clip(b.departureCity, 120), partySize: Number(b.partySize) || 2,
      preferredDates: clip(b.preferredDates, 60), dateFlexibility: clip(b.dateFlexibility, 40), cabinCategory: clip(b.cabinCategory, 40),
      airMode: clip(b.airMode, 40), hotelNights: clip(b.hotelNights, 40), budgetTier: clip(b.budgetTier, 40)
    },
    lodging: { preference: lodgingOk.includes(b.lodgingPreference) ? b.lodgingPreference : null, required: lodgingRequired },
    travelerInfo: clip(b.travelerInfo), notes: clip(b.notes),
    estimateSnapshot: (() => {
      const s = buildSnapshot(b.estimateSnapshot, now);
      // A snapshot for a different bundle than the one requested is stale context — drop it
      if (s && s.bundleId && b.interest && s.bundleId !== b.interest) return { bundleId: s.bundleId, verified: false, reason: 'interest_mismatch' };
      return s;
    })(),
    serviceFee: { mandatory: data.serviceFee.mandatory, includedInAnchor: data.serviceFee.includedInAnchor },
    consent: { given: true }
  };

  try {
    if (graphConfigured()) {
      const token = await graphToken();
      await graphSend(token, {
        to: process.env.QUOTE_TO || process.env.MS_SENDER,
        subject: `Quote request: ${record.trip.interest || 'general'} — ${record.contact.name}${lodgingRequired ? ' [LODGING REQUIRED]' : ''}`,
        text: emailText(record) + '\n\n--- raw ---\n' + JSON.stringify(record, null, 2),
        replyTo: record.contact.email
      });
      const ack = data.quoteForm && data.quoteForm.ackEmail;
      if (ack && ack.enabled) {
        try { await graphSend(token, { to: record.contact.email, subject: ack.subject, text: ack.body.replace('{name}', record.contact.name) }); }
        catch (e) { console.error('ack failed (request itself was delivered)', e.message); }
      }
    } else if (process.env.QUOTE_WEBHOOK_URL) {
      const res = await fetch(process.env.QUOTE_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(record) });
      if (!res.ok) throw new Error(`webhook ${res.status}`);
    } else {
      console.error('No delivery configured (MS_* or QUOTE_WEBHOOK_URL)');
      return reply(503, { error: 'delivery_unavailable' });
    }
  } catch (e) {
    console.error('quote delivery failed:', e.message);
    return reply(503, { error: 'delivery_unavailable' });
  }
  return reply(200, { status: 'received', reply_within: (data.contact && data.contact.responseTime) || null });
};
