#!/usr/bin/env node
/**
 * Days until each VISIBLE price window expires + escalation level (T-14 / T-7 / T-3 / T-0).
 * Uses the same visibility rule as build.js: a cruise counts only when active !== false and
 * today is inside its activeWindow. Hidden cruises never raise price alerts.
 */
const fs = require('fs'), path = require('path');
const d = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/bundles.json'), 'utf8'));
const now = Date.now();

function inWindow(c) {
  const w = c.activeWindow;
  if (!w) return true;
  const start = w.start ? Date.parse(`${w.start.slice(0, 10)}T00:00:00Z`) : -Infinity;
  const end = w.end ? Date.parse(`${w.end.slice(0, 10)}T23:59:59Z`) : Infinity;
  return now >= start && now <= end;
}

const items = [
  ...d.featuredCruises.filter(c => c.active !== false && inWindow(c)).map(c => ({ id: c.id, expires: c.anchorPrice.expires })),
  ...d.hotelAirBundles.map(h => ({ id: h.id, expires: h.expires }))
].map(i => ({ ...i, daysLeft: Math.ceil((Date.parse(i.expires) - now) / 86400000) })).sort((a, b) => a.daysLeft - b.daysLeft);

// Cruises whose window closes within 14 days: the live page keeps showing them until the next deploy
const windowsClosing = d.featuredCruises
  .filter(c => c.active !== false && inWindow(c) && c.activeWindow && c.activeWindow.end)
  .map(c => ({ id: c.id, windowEnds: c.activeWindow.end, daysLeft: Math.ceil((Date.parse(`${c.activeWindow.end.slice(0, 10)}T23:59:59Z`) - now) / 86400000) }))
  .filter(c => c.daysLeft <= 14);

const min = items.length ? items[0].daysLeft : Infinity;
const level = min <= 0 ? 'T-0' : min <= 3 ? 'T-3' : min <= 7 ? 'T-7' : min <= 14 ? 'T-14' : 'ok';
const out = { level, minDaysLeft: min, items, windowsClosing, mockData: d.mockData === true };
console.log(JSON.stringify(out, null, 2));
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `level=${level}\nmin_days=${min}\n`);
fs.writeFileSync(path.join(process.cwd(), 'price-status.json'), JSON.stringify(out, null, 2));
