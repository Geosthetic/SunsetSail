#!/usr/bin/env node
/** Days until each price window expires + escalation level (T-14 / T-7 / T-3 / T-0). */
const fs = require('fs'), path = require('path');
const d = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/bundles.json'), 'utf8'));
const now = Date.now();
const items = [
  ...d.featuredCruises.map(c => ({ id: c.id, expires: c.anchorPrice.expires })),
  ...d.hotelAirBundles.map(h => ({ id: h.id, expires: h.expires }))
].map(i => ({ ...i, daysLeft: Math.ceil((Date.parse(i.expires) - now) / 86400000) })).sort((a, b) => a.daysLeft - b.daysLeft);
const min = items.length ? items[0].daysLeft : Infinity;
const level = min <= 0 ? 'T-0' : min <= 3 ? 'T-3' : min <= 7 ? 'T-7' : min <= 14 ? 'T-14' : 'ok';
const out = { level, minDaysLeft: min, items, mockData: d.mockData === true };
console.log(JSON.stringify(out, null, 2));
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `level=${level}\nmin_days=${min}\n`);
fs.writeFileSync(path.join(process.cwd(), 'price-status.json'), JSON.stringify(out, null, 2));
