/**
 * GET /v1/bundles        → all active bundles
 * GET /v1/bundles/{id}   → one bundle   (netlify.toml rewrites {id} to ?id=)
 *
 * RULE: an expired price is NEVER served. Items past their expiry come back
 * with price_stale: true and every price figure removed.
 * Source: functions/_data/bundles.public.json (written by build.js).
 */
const data = require('./_data/bundles.public.json');

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'public, max-age=300, s-maxage=300'
};
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });

function stripCruise(c) {
  const a = c.anchorPrice || {};
  const { amount, cruiseOnlyBase, ...keep } = a;           // drop every number
  const out = { ...c, anchorPrice: keep, price_stale: true, price_valid_until: a.expires };
  delete out.priceAdjustments;
  delete out.estimateBreakdownDefault;
  return out;
}
function stripHotelAir(h) {
  const { fromPrice, ...keep } = h;
  return { ...keep, price_stale: true, price_valid_until: h.expires };
}

function annotate(now = Date.now()) {
  const fc = data.featuredCruises.map(c => {
    const fresh = now < Date.parse(c.anchorPrice.expires);
    return fresh ? { ...c, price_stale: false, price_valid_until: c.anchorPrice.expires } : stripCruise(c);
  });
  const ha = data.hotelAirBundles.map(h => now < Date.parse(h.expires) ? { ...h, price_stale: false, price_valid_until: h.expires } : stripHotelAir(h));
  return { fc, ha };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'GET') return reply(405, { error: 'method_not_allowed' });

  const { fc, ha } = annotate();
  const meta = {
    priceDataAsOf: data.priceValidity.priceDataAsOf,
    priceDataValidTo: data.priceValidity.priceDataValidTo,
    serviceFee: data.serviceFee,
    estimateNotOffer: true,
    price_stale: [...fc, ...ha].every(x => x.price_stale)
  };
  const id = event.queryStringParameters && event.queryStringParameters.id;
  if (id) {
    const one = [...fc, ...ha].find(x => x.id === id);
    return one ? reply(200, { ...meta, bundle: one }) : reply(404, { error: 'not_found', id });
  }
  return reply(200, {
    ...meta,
    displayDefaults: data.displayDefaults, badgeTaxonomy: data.badgeTaxonomy,
    estimatorLabels: data.estimatorLabels, lodgingOptions: data.lodgingOptions,
    featuredCruises: fc, hotelAirBundles: ha
  });
};
