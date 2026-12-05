import json, sys
from playwright.sync_api import sync_playwright
FAKE = sys.argv[1] if len(sys.argv) > 1 else '2026-10-15'
res = []
def ok(name, cond, extra=''):
    res.append((name, bool(cond))); print(('PASS ' if cond else 'FAIL ') + name + (f'  [{extra}]' if extra and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width':1280,'height':900})
    ctx.add_init_script(f"""
      (function(){{ const RealDate = Date; const offset = new RealDate('{FAKE}T12:00:00Z').getTime() - RealDate.now();
        class FakeDate extends RealDate {{ constructor(...a){{ if(a.length) super(...a); else super(RealDate.now()+offset); }} static now(){{ return RealDate.now()+offset; }} }}
        window.Date = FakeDate; }})();""")
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append('console:'+m.text) if m.type=='error' and 'Failed to load resource' not in m.text else None)
    posted = {}
    def handle(route):
        posted['body'] = json.loads(route.request.post_data or '{}')
        route.fulfill(status=200, content_type='application/json', body='{"status":"received"}')
    page.route('**/v1/quote-requests', handle)
    import os as _os
    _here = _os.path.dirname(_os.path.abspath(__file__))
    _dpath = next(x for x in (_os.path.join(_here, '..', 'data', 'bundles.json'), _os.path.join(_os.getcwd(), 'data', 'bundles.json')) if _os.path.exists(x))
    DATA = json.load(open(_dpath, encoding='utf-8'))
    LEAD = next(c['id'] for c in DATA['featuredCruises'] if c.get('lead'))
    PRECRUISE = next(h for h in DATA['hotelAirBundles'] if h['id'] == 'hotel-air-precruise')
    page.goto('http://localhost:8765/')
    page.wait_for_timeout(800)
    ok('no JS errors on load', not errors, errors[:3])
    ok('carousel controls removed', page.locator('.carousel-controls').count() == 0)
    cards = page.locator('article[data-cruise-id]')
    ok('exactly 1 cruise card (the exclusive lead)', cards.count() == 1)
    ok('no Alaska/Mediterranean anywhere on page', not any(x in page.content().lower() for x in ['alaska','mediterr','valiant','barcelona']))
    # ---- switcher
    rail = page.locator('#bundleSwitcher'); btns = rail.locator('[data-switch]')
    ok('switcher visible beside the card', rail.is_visible())
    ok('switcher: cruise + 3 hotel/air buttons', btns.count() == 4, btns.count())
    ok('only lead panel visible at start', page.locator('.featured-panel:visible').count() == 1 and page.locator('#fp-' + LEAD + '').is_visible())
    for i in range(1, 4):
        bid = btns.nth(i).get_attribute('data-switch')
        btns.nth(i).click(); page.wait_for_timeout(100)
        ok(f'switch to {bid}: only that panel shows', page.locator('.featured-panel:visible').count() == 1 and page.locator(f'#fp-{bid}').is_visible())
        ok(f'switch to {bid}: button pressed', btns.nth(i).get_attribute('aria-pressed') == 'true' and btns.nth(0).get_attribute('aria-pressed') == 'false')
    # CTA inside a switched-in hotel panel feeds the form
    page.locator('[data-switch="hotel-air-precruise"]').click(); page.wait_for_timeout(100)
    page.locator('#fp-hotel-air-precruise [data-prefill]').click(); page.wait_for_timeout(150)
    ok('switched-in hotel bundle CTA fills the form', page.locator('#qInterest').input_value() == 'hotel-air-precruise' and page.locator('#qHotelNights').input_value() == '1_night')
    btns.nth(0).click(); page.wait_for_timeout(100)
    ok('switch back to lead cruise', page.locator('#fp-' + LEAD + '').is_visible())

    c = cards.nth(0); cid = c.get_attribute('data-cruise-id')
    ok('cruise card: 6 preference selects', c.locator('[data-dimension]').count() == 6)
    c.locator('.cruise-toggle').click()
    ok('cruise card: preferences open', c.locator('fieldset.cruise-preferences').is_visible())
    ap = c.locator('[data-dimension="homeAirport"]'); opts = ap.locator('option').evaluate_all('o=>o.map(x=>x.value)')
    ap.select_option(opts[2])
    c.locator('[data-dimension="cabinCategory"]').select_option('balcony')
    c.locator('[data-dimension="hotelNights"]').select_option('2_nights')
    c.locator('[data-dimension="dateFlexibility"]').select_option('flexible')
    c.locator('[data-dimension="airMode"]').select_option('independent_air')
    c.locator('[data-dimension="occupancy"]').select_option('3_or_4_guests')
    page.wait_for_timeout(150)
    shown = c.locator('.estimate-total .estimate-value').inner_text()
    c.locator('.cruise-cta').click(); page.wait_for_timeout(200)
    v = lambda s: page.locator(s).input_value()
    label = ap.locator('option:checked').inner_text().replace(' — included','').strip()
    ok(f'{cid}: interest carried', v('#qInterest') == cid)
    ok(f'{cid}: airport carried', v('#qDeparture') == label, v('#qDeparture'))
    ok(f'{cid}: cabin carried', v('#qCabin') == 'balcony')
    ok(f'{cid}: hotel nights carried', v('#qHotelNights') == '2_nights')
    ok(f'{cid}: flexibility carried', v('#qFlexibility') == 'flexible')
    ok(f'{cid}: air mode carried', v('#qAirMode') == 'independent_air')
    ok(f'{cid}: travelers carried', v('#qParty') == '3')
    snap = json.loads(v('#qEstimateSnapshot') or '{}')
    ok(f'{cid}: snapshot equals displayed estimate', snap.get('estimateTotal') == int(shown.replace('$','').replace(',','')), f"{snap.get('estimateTotal')} vs {shown}")
    ok(f'{cid}: prefill note visible', page.locator('#prefillNote').is_visible())

    # ---- air restriction: an airport outside cruise-line air gateways must not leave an impossible combination
    import os
    _here = os.path.dirname(os.path.abspath(__file__))
    _dp = next(p for p in (os.path.join(_here, '..', 'data', 'bundles.json'), os.path.join(_here, 'data', 'bundles.json'), os.path.join(os.getcwd(), 'data', 'bundles.json')) if os.path.exists(p))
    _d = json.load(open(_dp, encoding='utf-8'))
    _c = next(x for x in _d['featuredCruises'] if x['id'] == cid)
    _rg = (_c.get('airProgram') or {}).get('restrictedGateways') or []
    _gws = list(_c['priceAdjustments']['homeAirport'].keys())
    outside = [g for g in _gws if _rg and g not in _rg]
    if outside and 'cruise_line_air' in _c['priceAdjustments']['airMode']:
        c.locator('[data-dimension="homeAirport"]').select_option(_rg[0]); page.wait_for_timeout(80)
        c.locator('[data-dimension="airMode"]').select_option('cruise_line_air'); page.wait_for_timeout(80)
        c.locator('[data-dimension="homeAirport"]').select_option(outside[0]); page.wait_for_timeout(150)
        air_now = c.locator('[data-dimension="airMode"]').input_value()
        ok('air restriction: impossible combo auto-switched', air_now != 'cruise_line_air', air_now)
        ok('air restriction: note explains the switch', 'switched' in c.locator('.field-note').inner_text())
        c.locator('.cruise-cta').click(); page.wait_for_timeout(150)
        snap = json.loads(page.locator('#qEstimateSnapshot').input_value() or '{}')
        shown = int(c.locator('.estimate-total .estimate-value').inner_text().replace('$','').replace(',',''))
        ok('air restriction: snapshot total == shown total', snap.get('estimateTotal') == shown, f"{snap.get('estimateTotal')} vs {shown}")
        ok('air restriction: snapshot/form air mode valid', snap.get('selections', {}).get('airMode') == air_now and page.locator('#qAirMode').input_value() == air_now)

    # ---- hotel + air
    ha = page.locator('#hotel-air article[data-hotel-air-id]')
    ok('3 hotel+air cards', ha.count() == 3)
    page.locator('.lodging-preference label:has-text("Motel")').click()
    ok('lodging syncs radio -> form select', page.locator('#qLodging').input_value() == 'motel')
    ha.nth(1).locator('[data-prefill]').click(); page.wait_for_timeout(150)
    ok('hotel+air: interest carried', page.locator('#qInterest').input_value() == 'hotel-air-precruise')
    ok('hotel+air: lodging carried', page.locator('#qLodging').input_value() == 'motel')
    ok('hotel+air: hotel nights preset (1 night)', page.locator('#qHotelNights').input_value() == '1_night')
    s2 = json.loads(page.locator('#qEstimateSnapshot').input_value() or '{}')
    ok('hotel+air: snapshot kind/price', s2.get('kind') == 'hotel_air' and s2.get('estimateTotal') == PRECRUISE['fromPrice'], s2)
    ha.nth(2).locator('[data-prefill]').click(); page.wait_for_timeout(150)
    ok('hotel+air #3: interest carried', page.locator('#qInterest').input_value() == 'hotel-air-land')
    page.locator('#qLodging').select_option('either')
    ok('lodging syncs form select -> radio', page.locator('.lodging-preference input[value="either"]').is_checked())

    # ---- submit through the form
    page.fill('#qName','Test User'); page.fill('#qEmail','t@example.com')
    page.locator('#qLodgingRequired').check()
    page.locator('#qConsent').check()
    page.locator('#quoteForm button[type="submit"]').click(); page.wait_for_timeout(500)
    bd = posted.get('body', {})
    ok('submit: API payload sent', bool(bd))
    ok('submit: lodgingRequired boolean true', bd.get('lodgingRequired') is True, bd.get('lodgingRequired'))
    ok('submit: hotelNights in payload', bd.get('hotelNights') == '1_night', bd.get('hotelNights'))
    ok('submit: snapshot object in payload', isinstance(bd.get('estimateSnapshot'), dict))
    ok('submit: success message', 'received' in page.locator('#formStatus').inner_text().lower())
    ok('after send: snapshot cleared', page.locator('#qEstimateSnapshot').input_value() == '')
    ok('after send: prefill note hidden', not page.locator('#prefillNote').is_visible())
    ok('after send: no highlighted rows', page.locator('.form-row.prefilled').count() == 0)
    page.locator('#fp-' + LEAD + ' .cruise-cta').evaluate('e=>e.click()'); page.wait_for_timeout(100)
    page.select_option('#qInterest', 'hotel-air-city'); page.wait_for_timeout(80)
    ok('manual sailing change drops old snapshot', page.locator('#qEstimateSnapshot').input_value() == '')

    # ---- spam trap: off-screen, out of tab order; a filled trap sends nothing
    bb = page.locator('#qWebsite').bounding_box()
    ok('spam trap is off-screen and not tabbable', bb and bb['x'] + bb['width'] <= 0 and page.evaluate("document.getElementById('qWebsite').tabIndex") == -1)
    sent_before = len(posted) if isinstance(posted, list) else 0
    page.evaluate("document.getElementById('qWebsite').value='http://spam'")
    page.fill('#qName', 'Bot'); page.fill('#qEmail', 'bot@example.com'); page.check('#qConsent')
    seen = []
    page.on('request', lambda r: seen.append(r.url) if 'quote-requests' in r.url else None)
    page.click('#quoteForm button[type="submit"]'); page.wait_for_timeout(300)
    ok('filled spam trap: nothing sent', not seen)
    page.evaluate("document.getElementById('qWebsite').value=''")

    # ---- server rejection (422) must not open the email app; outage (503) must
    mailto = []
    page.on('request', lambda r: mailto.append(r.url) if r.url.startswith('mailto:') else None)
    page.unroute('**/v1/quote-requests')
    page.route('**/v1/quote-requests', lambda r: r.fulfill(status=422, content_type='application/json', body='{"error":"invalid","fields":["name"]}'))
    page.fill('#qName', 'X'); page.fill('#qEmail', 'x@example.com'); page.check('#qConsent')
    page.click('#quoteForm button[type="submit"]'); page.wait_for_timeout(400)
    ok('422: error shown, no email hand-off', 'check' in page.locator('#formStatus').inner_text().lower() and not mailto)
    page.unroute('**/v1/quote-requests')
    page.route('**/v1/quote-requests', lambda r: r.fulfill(status=503, content_type='application/json', body='{}'))
    page.click('#quoteForm button[type="submit"]'); page.wait_for_timeout(400)
    ok('503: falls back to email hand-off', bool(mailto))
    page.fill('#qEmail', 'jane@localhost')
    ok('email field enforces the server rule', page.evaluate("!document.getElementById('qEmail').checkValidity()"))

    # ---- packing list
    page.locator('#packTrigger').click(); page.wait_for_timeout(400)
    ok('packing: panel open class', 'open' in (page.locator('#packPanel').get_attribute('class') or ''))
    n = page.locator('#packBody input[type="checkbox"]').count()
    ok('packing: all 55 items rendered', n == 55, n)
    page.locator('#packBody label').first.click(); page.locator('#packBody label').nth(3).click()
    ok('packing: progress 2 of 55', '2 of 55' in page.locator('#packProgress').inner_text(), page.locator('#packProgress').inner_text())
    page.locator('[data-action="selectAll"]').click()
    ok('packing: select all', '55 of 55' in page.locator('#packProgress').inner_text())
    page.locator('[data-action="clear"]').click()
    ok('packing: clear', '0 of 55' in page.locator('#packProgress').inner_text())
    page.locator('#packBody label').nth(5).click()
    page.reload(); page.wait_for_timeout(600)
    page.locator('#packTrigger').click(); page.wait_for_timeout(300)
    ok('packing: checks persist after reload', '1 of 55' in page.locator('#packProgress').inner_text())
    escaped = 0
    for _ in range(60):
        page.keyboard.press('Tab')
        if not page.evaluate("document.getElementById('packPanel').contains(document.activeElement)"): escaped += 1
    ok('packing: keyboard focus stays inside the open dialog', escaped == 0, f'{escaped}/60 escaped')
    page.keyboard.press('Escape'); page.wait_for_timeout(400)
    ok('packing: Escape closes', not page.locator('#packPanel').is_visible())
    ok('packing: focus returns to trigger, page not inert', page.evaluate("document.activeElement.id") == 'packTrigger' and not page.evaluate("[...document.body.children].some(e=>e.inert)"))
    b.close()
fails = [n for n,c in res if not c]
print(f'\n{len(res)-len(fails)}/{len(res)} passed'); sys.exit(1 if fails else 0)
