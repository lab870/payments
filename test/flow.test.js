// Run with: npm test     (uses a pretend Stripe and a pretend Jobber; nothing real is charged or created)
const test = require('node:test');
const assert = require('node:assert');
process.env.THE_LAB_STRIPE_WEBHOOK_SECRET = 'whsec_test';
process.env.ALLOWED_ORIGINS = 'https://lancedorfi.com';
process.env.BOOKING_BUFFER_MINUTES = '0';   // most tests below are about exact times; the travel gap has its own tests
process.env.JOBBER_CLIENT_ID = 'cid'; process.env.JOBBER_CLIENT_SECRET = 'csecret'; process.env.JOBBER_REFRESH_TOKEN = 'rtoken';
const { createApp, priceOrder } = require('../server');
const { buildDays, slotIsOpen, zonedToUtc, rules } = require('../availability');
const { areaForZip, areasCompatible } = require('../zones');

// Saturday 5 Dec 2026, 11:00 AM Eastern
const NOW = Date.parse('2026-12-05T16:00:00Z');
const at = (date, hhmm) => { const [h, m] = hhmm.split(':').map(Number); return zonedToUtc(date, h * 60 + m).toISOString(); };

function fakeStripe() {
  const store = new Map(); let n = 0;
  return {
    store,
    paymentIntents: {
      create: async (p) => { const id = `pi_T${++n}`; const pi = { id, client_secret: `${id}_secret_abc`, status: 'requires_payment_method', ...p, metadata: { ...p.metadata } }; store.set(id, pi); return pi; },
      retrieve: async (id) => store.get(id),
      update: async (id, p) => { const pi = store.get(id); Object.assign(pi, { ...p, metadata: { ...pi.metadata, ...(p.metadata || {}) } }); return pi; },
    },
    webhooks: { constructEvent: (body, sig) => { if (sig !== 'good') throw new Error('bad signature'); return JSON.parse(body.toString()); } },
  };
}
async function start(opts) {
  const app = createApp({ now: () => NOW, calendar: async () => ({ busy: [], allDayEvents: [] }), ...opts });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const get = (path) => fetch(base + path, { redirect: 'manual' });
  return { server, base, post, get };
}
const contact = { firstName: 'Pat', lastName: 'Example', email: 'pat@example.com', phone: '914-555-0100', address: { street1: '1 Main St', city: 'Bedford', state: 'NY', zip: '10506' } };
const paidEvent = (id) => ({ type: 'payment_intent.succeeded', data: { object: { id } } });
const SLOT = at('2026-12-08', '09:00');

test('prices come from the server table, never the browser', () => {
  assert.equal(priceOrder('air', 1).amountCents, 19500);
  assert.equal(priceOrder('air+water', 1).amountCents, 39500);
  assert.equal(priceOrder('mailin', 3).amountCents, 22500);
  assert.equal(priceOrder('mailin', 999).qty, 20);
  assert.equal(priceOrder('free', 1), null);
  assert.equal(priceOrder('mailin+air', 1), null);
});

test('appointment times: weekdays 9 to 4 on the half hour, a full day of notice, never on a blocked day', () => {
  const days = buildDays({ now: NOW, r: rules() });
  const by = Object.fromEntries(days.map((d) => [d.date, d.slots.map((s) => s.label)]));
  assert.deepEqual(by['2026-12-05'], []);                                   // Saturday
  assert.deepEqual(by['2026-12-06'], []);                                   // Sunday
  assert.equal(by['2026-12-07'][0], '9:00 AM');                             // Monday: more than 24 hours away
  assert.equal(by['2026-12-07'].length, 15);                                // 9:00, 9:30 ... 4:00
  assert.equal(by['2026-12-07'][14], '4:00 PM');
  assert.deepEqual(by['2026-12-25'], []);                                   // Christmas Day is blocked
  assert.deepEqual(by['2027-01-01'], []);
  assert.equal(days[days.length - 1].date, '2027-02-03');                   // 60 days out
  // 9:00 AM Eastern is 14:00 UTC in winter
  assert.equal(days.find((d) => d.date === '2026-12-07').slots[0].start, '2026-12-07T14:00:00.000Z');
});

test('appointment times: the notice period cuts off times that are too soon', () => {
  const friday2pm = Date.parse('2026-12-04T19:00:00Z');
  const days = buildDays({ now: friday2pm, r: rules() });
  assert.deepEqual(days.find((d) => d.date === '2026-12-04').slots, []);    // same day: too soon
  assert.deepEqual(days.find((d) => d.date === '2026-12-07').slots[0].label, '9:00 AM');
  const monday10 = Date.parse('2026-12-07T15:00:00Z');
  const tue = buildDays({ now: monday10, r: rules() }).find((d) => d.date === '2026-12-08').slots.map((s) => s.label);
  assert.equal(tue[0], '10:00 AM');                                         // 24 hours from Monday 10:00
});

test('appointment times: anything overlapping the tester\'s calendar is left out', () => {
  const busy = [{ start: Date.parse(at('2026-12-08', '09:30')), end: Date.parse(at('2026-12-08', '10:30')) }];
  const tue = buildDays({ now: NOW, busy, r: rules() }).find((d) => d.date === '2026-12-08').slots.map((s) => s.label);
  assert.ok(!tue.includes('9:00 AM'));                                      // 9:00-10:00 overlaps 9:30-10:30
  assert.ok(!tue.includes('9:30 AM'));
  assert.ok(!tue.includes('10:00 AM'));
  assert.equal(tue[0], '10:30 AM');                                         // starts exactly when the other ends
  const off = buildDays({ now: NOW, blockedDays: ['2026-12-09'], r: rules() }).find((d) => d.date === '2026-12-09').slots;
  assert.deepEqual(off, []);                                                // an all-day event takes the day out
});

test('appointment times: clocks changing in March are handled', () => {
  const march = Date.parse('2027-03-10T16:00:00Z');
  const days = buildDays({ now: march, r: rules() });
  assert.equal(days.find((d) => d.date === '2027-03-12').slots[0].start, '2027-03-12T14:00:00.000Z');   // Friday before: EST
  assert.equal(days.find((d) => d.date === '2027-03-15').slots[0].start, '2027-03-15T13:00:00.000Z');   // Monday after: EDT
  assert.equal(slotIsOpen('2027-03-15T13:00:00.000Z', { now: march, r: rules() }).label, '9:00 AM');
  assert.equal(slotIsOpen('2027-03-15T13:10:00.000Z', { now: march, r: rules() }), null);              // not a time we offer
});

test('travel time: 30 minutes are kept free either side of anything on the calendar, unless set otherwise', () => {
  const saved = process.env.BOOKING_BUFFER_MINUTES; delete process.env.BOOKING_BUFFER_MINUTES;
  try {
    assert.equal(rules().bufferMinutes, 30);
    const busy = [{ start: Date.parse(at('2026-12-08', '11:00')), end: Date.parse(at('2026-12-08', '12:00')) }];
    const tue = buildDays({ now: NOW, busy, r: rules() }).find((d) => d.date === '2026-12-08').slots.map((s) => s.label);
    assert.deepEqual(tue.slice(0, 4), ['9:00 AM', '9:30 AM', '12:30 PM', '1:00 PM']);     // 9:30-10:30 leaves 30 minutes before 11:00; 10:00 would not
  } finally { process.env.BOOKING_BUFFER_MINUTES = saved; }
});

test('areas: ZIP codes land in the right area, and only sensible pairs share a day', () => {
  assert.equal(areaForZip('10701'), 'lower-westchester');      // Yonkers
  assert.equal(areaForZip('10601'), 'lower-westchester');      // White Plains
  assert.equal(areaForZip('10576'), 'upper-westchester');      // Pound Ridge
  assert.equal(areaForZip('10512'), 'upper-westchester');      // Carmel (Putnam)
  assert.equal(areaForZip('06830'), 'lower-fairfield');        // Greenwich
  assert.equal(areaForZip('06840'), 'lower-fairfield');        // New Canaan
  assert.equal(areaForZip('06604'), 'east-fairfield');         // Bridgeport
  assert.equal(areaForZip('06484'), 'east-fairfield');         // Shelton
  assert.equal(areaForZip('06810'), 'upper-fairfield');        // Danbury
  assert.equal(areaForZip('06470'), 'upper-fairfield');        // Newtown
  assert.equal(areaForZip('06784'), 'upper-fairfield');        // Sherman
  assert.equal(areaForZip('12572'), 'hudson-valley');          // Rhinebeck
  assert.equal(areaForZip('10960'), 'rockland');               // Nyack
  assert.equal(areaForZip('06759'), 'litchfield');             // Litchfield
  assert.equal(areaForZip('90210'), null); assert.equal(areaForZip(''), null); assert.equal(areaForZip('1057'), null);
  assert.equal(areasCompatible('hudson-valley', 'lower-fairfield'), false);         // Rhinebeck and Greenwich: not in one day
  assert.equal(areasCompatible('lower-fairfield', 'hudson-valley'), false);
  assert.equal(areasCompatible('hudson-valley', 'upper-westchester'), true);
  assert.equal(areasCompatible('lower-westchester', 'east-fairfield'), false);      // Yonkers and Bridgeport
  assert.equal(areasCompatible('lower-westchester', 'upper-fairfield'), false);     // Yonkers and Danbury
  assert.equal(areasCompatible('upper-westchester', 'east-fairfield'), false);      // Peekskill and Stratford
  assert.equal(areasCompatible('lower-westchester', 'lower-fairfield'), true);      // Rye and Greenwich
  assert.equal(areasCompatible('upper-westchester', 'upper-fairfield'), true);      // North Salem and Ridgefield
  assert.equal(areasCompatible('lower-fairfield', 'lower-fairfield'), true);
  assert.equal(areasCompatible(null, 'east-fairfield'), true);                       // somewhere unknown never rules a day out
});

test('areas: a day the tester is already due far away is not offered; nearby and empty days are', () => {
  const located = [{ date: '2026-12-08', area: 'hudson-valley' }, { date: '2026-12-09', area: 'lower-westchester' }, { date: '2026-12-10', area: 'lower-fairfield' }, { date: '2026-12-10', area: 'east-fairfield' }];
  const days = (area) => Object.fromEntries(buildDays({ now: NOW, located, area, r: rules() }).map((d) => [d.date, d]));
  const greenwich = days('lower-fairfield');
  assert.equal(greenwich['2026-12-08'].slots.length, 0); assert.equal(greenwich['2026-12-08'].otherArea, true);    // Rhinebeck day
  assert.equal(greenwich['2026-12-09'].slots.length, 15);                                                         // southern Westchester day: neighbours
  assert.equal(greenwich['2026-12-10'].slots.length, 15);
  assert.equal(greenwich['2026-12-11'].slots.length, 15); assert.equal(greenwich['2026-12-11'].otherArea, undefined);   // empty day
  const yonkers = days('lower-westchester');
  assert.equal(yonkers['2026-12-08'].slots.length, 0);
  assert.equal(yonkers['2026-12-10'].slots.length, 0);                    // near Greenwich but not near Bridgeport: must be near everything that day
  const bedford = days('upper-westchester');
  assert.equal(bedford['2026-12-08'].slots.length, 15);                   // Dutchess day is fine from northern Westchester
  assert.equal(days(null)['2026-12-08'].slots.length, 15);                // no ZIP given: nothing is ruled out
});

test('the website gets the free times from the tester\'s calendar', async () => {
  const asked = [];
  const { server, get } = await start({ stripe: fakeStripe(), calendar: async (from, to) => { asked.push([from, to]); return { busy: [{ start: Date.parse(at('2026-12-08', '09:00')), end: Date.parse(at('2026-12-08', '17:00')) }], allDayEvents: [at('2026-12-09', '00:00')] }; } });
  try {
    const r = await get('/api/availability'); assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.durationMinutes, 60);
    assert.deepEqual(data.days.find((d) => d.date === '2026-12-08').slots, []);          // fully booked
    assert.deepEqual(data.days.find((d) => d.date === '2026-12-09').slots, []);          // all-day event
    assert.equal(data.days.find((d) => d.date === '2026-12-10').slots.length, 15);
    assert.equal(data.days.find((d) => d.date === '2026-12-10').label, 'Thursday, December 10, 2026');
    await get('/api/availability');
    assert.equal(asked.length, 1);                                                       // remembered for a minute
  } finally { server.close(); }
});

test('with Jobber not connected, no times are offered and an appointment cannot be paid for', async () => {
  const stripe = fakeStripe();
  const { server, get, post } = await start({ stripe, jobberReady: () => false });
  try {
    assert.equal((await get('/api/availability')).status, 503);
    const r = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: SLOT });
    assert.equal(r.status, 503);
    assert.equal(stripe.store.size, 0);
    const kit = await post('/api/create-payment-intent', { testId: 'mailin', quantity: 2, contact });   // a mail-in kit needs no appointment
    assert.equal(kit.status, 200);
  } finally { server.close(); }
});

test('paid booking reaches Jobber once: client, address, line items and the appointment time', async () => {
  const stripe = fakeStripe(); const calls = []; const alerts = [];
  const { server, post } = await start({ stripe, createRequest: async (b) => { calls.push(b); return { requestId: 'REQ1', noteAdded: true, scheduled: true, itemsAdded: true }; }, alert: async (s, d) => { alerts.push([s, d]); } });
  try {
    const r = await post('/api/create-payment-intent', { testId: 'air+water', contact, slotStart: SLOT, purpose: 'Buying the house' });
    assert.equal(r.status, 200);
    const body = await r.json(); const id = body.clientSecret.split('_secret_')[0];
    assert.equal(body.amountCents, 39500);
    assert.equal(body.slotLabel, 'Tuesday, December 8, 2026 at 9:00 AM (Eastern)');
    assert.equal(stripe.store.get(id).amount, 39500);
    assert.deepEqual(stripe.store.get(id).payment_method_types, ['card']);   // cards only
    assert.equal(stripe.store.get(id).automatic_payment_methods, undefined);
    assert.equal(stripe.store.get(id).metadata.name, 'Pat Example');
    assert.equal(stripe.store.get(id).metadata.slotStart, SLOT);
    assert.equal(calls.length, 0);                                           // nothing in Jobber before payment
    stripe.store.get(id).status = 'succeeded';
    const w = await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' });
    assert.equal(w.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'Pat Example');
    assert.deepEqual(calls[0].address, { street1: '1 Main St', street2: '', city: 'Bedford', state: 'NY', zip: '10506' });
    assert.deepEqual(calls[0].appointment, { start: SLOT, end: at('2026-12-08', '10:00') });
    assert.deepEqual(calls[0].lineItems.map((l) => [l.name, l.unitPrice]), [['Certified Radon Air Testing', 195], ['Certified Radon Water Test', 200]]);
    assert.match(calls[0].summary, /1 Main St, Bedford, NY 10506/);
    assert.match(calls[0].summary, /\$395\.00/);
    assert.match(calls[0].summary, /Tuesday, December 8, 2026 at 9:00 AM/);
    assert.match(calls[0].summary, /Buying the house/);
    assert.equal(stripe.store.get(id).metadata.jobber_request_id, 'REQ1');
    assert.equal(stripe.store.get(id).metadata.jobber_calendar, 'scheduled');
    // Stripe re-sends the same event: nothing is created twice
    const again = await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' });
    assert.equal((await again.json()).jobber, 'already');
    assert.equal(calls.length, 1);
    assert.equal(alerts.length, 0);
  } finally { server.close(); }
});

test('a time one customer is paying for is not offered to the next, and frees up if they change their booking', async () => {
  const stripe = fakeStripe();
  const { server, post, get } = await start({ stripe });
  try {
    const a = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: SLOT });
    assert.equal(a.status, 200);
    const secretA = (await a.json()).clientSecret;
    const b = await post('/api/create-payment-intent', { testId: 'air', contact: { ...contact, email: 'sam@example.com' }, slotStart: SLOT });
    assert.equal(b.status, 409);
    assert.equal((await b.json()).error, 'slot_taken');
    const tue = (await (await get('/api/availability')).json()).days.find((d) => d.date === '2026-12-08').slots.map((s) => s.label);
    assert.ok(!tue.includes('9:00 AM') && !tue.includes('9:30 AM'));
    assert.equal(tue[0], '10:00 AM');
    // the first customer picks another time: the new payment replaces the old one and 9:00 is free again
    const c = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: at('2026-12-08', '13:00'), replaces: secretA });
    assert.equal(c.status, 200);
    const d = await post('/api/create-payment-intent', { testId: 'air', contact: { ...contact, email: 'sam@example.com' }, slotStart: SLOT });
    assert.equal(d.status, 200);
  } finally { server.close(); }
});

test('areas on the website: the ZIP code decides the days, a far-away day cannot be paid for, and a booking in progress counts too', async () => {
  const stripe = fakeStripe();
  // Tuesday: a job in Rhinebeck at 1 PM. Wednesday: an "anytime" visit in Bridgeport (no set time, but he will be there).
  const cal = { busy: [{ start: Date.parse(at('2026-12-08', '13:00')), end: Date.parse(at('2026-12-08', '14:00')) }], allDayEvents: [],
    located: [{ start: Date.parse(at('2026-12-08', '13:00')), zip: '12572' }, { start: Date.parse(at('2026-12-09', '00:00')), zip: '06604' }] };
  const { server, get, post } = await start({ stripe, calendar: async () => cal });
  try {
    const day = async (zip, date) => (await (await get('/api/availability' + (zip ? '?zip=' + zip : ''))).json()).days.find((d) => d.date === date);
    assert.equal((await day('06830', '2026-12-08')).slots.length, 0);            // Greenwich customer: not on the Rhinebeck day
    assert.equal((await day('06830', '2026-12-08')).otherArea, true);
    assert.ok((await day('10506', '2026-12-08')).slots.length > 0);              // Bedford customer: fine
    assert.equal((await day('10701', '2026-12-09')).slots.length, 0);            // Yonkers customer: not on the Bridgeport day
    assert.equal((await day('06880', '2026-12-09')).slots.length, 15);           // Westport customer: fine, and the anytime visit blocks no times
    assert.ok((await day('', '2026-12-08')).slots.length > 0);                   // no ZIP yet: nothing ruled out
    // a Greenwich address cannot pay for a time on the Rhinebeck day, even by asking for it directly
    const greenwich = { ...contact, address: { street1: '1 Field Point Rd', city: 'Greenwich', state: 'CT', zip: '06830' } };
    assert.equal((await post('/api/create-payment-intent', { testId: 'air', contact: greenwich, slotStart: at('2026-12-08', '09:00') })).status, 409);
    // a Danbury customer starts paying for Thursday: while they pay, a Yonkers customer is not offered Thursday
    const danbury = { ...contact, email: 'dan@example.com', address: { street1: '5 Main St', city: 'Danbury', state: 'CT', zip: '06810' } };
    assert.equal((await post('/api/create-payment-intent', { testId: 'air', contact: danbury, slotStart: at('2026-12-10', '09:00') })).status, 200);
    assert.equal((await day('10701', '2026-12-10')).slots.length, 0);
    assert.ok((await day('06877', '2026-12-10')).slots.length > 0);              // Ridgefield: same area, still offered (minus the held time)
  } finally { server.close(); }
});

test('a time that is not on offer is refused: too soon, weekend, already booked, or made up', async () => {
  const stripe = fakeStripe();
  const { server, post } = await start({ stripe, calendar: async () => ({ busy: [{ start: Date.parse(at('2026-12-08', '11:00')), end: Date.parse(at('2026-12-08', '12:00')) }], allDayEvents: [] }) });
  try {
    for (const bad of [at('2026-12-05', '15:00'), at('2026-12-06', '10:00'), at('2026-12-08', '11:30'), at('2026-12-08', '09:10'), at('2026-12-08', '18:00'), 'nonsense', at('2027-06-01', '09:00')]) {
      const r = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: bad });
      assert.equal(r.status, 409, bad);
    }
    assert.equal((await post('/api/create-payment-intent', { testId: 'air', contact })).status, 400);       // no time chosen
    assert.equal(stripe.store.size, 0);
  } finally { server.close(); }
});

test('missing details are refused before any payment is started', async () => {
  const stripe = fakeStripe();
  const { server, post } = await start({ stripe });
  try {
    for (const c of [{ ...contact, email: 'nope' }, { ...contact, phone: '12' }, { ...contact, firstName: '', lastName: '' }, { ...contact, address: { street1: '', city: 'Bedford', state: 'NY', zip: '10506' } }, { ...contact, address: { street1: '1 Main St', city: 'Bedford', state: 'NY', zip: '' } }]) {
      const r = await post('/api/create-payment-intent', { testId: 'air', contact: c, slotStart: SLOT });
      assert.equal(r.status, 400);
    }
    assert.equal(stripe.store.size, 0);
  } finally { server.close(); }
});

test('mail-in kits: no appointment, right total, kit count reaches Jobber', async () => {
  const stripe = fakeStripe(); const calls = [];
  const { server, post } = await start({ stripe, createRequest: async (b) => { calls.push(b); return { requestId: 'REQ2', noteAdded: true, scheduled: false, itemsAdded: true }; }, alert: async () => { throw new Error('no alert expected'); } });
  try {
    const r = await post('/api/create-payment-intent', { testId: 'mailin', quantity: 3, contact });
    const id = (await r.json()).clientSecret.split('_secret_')[0];
    assert.equal(stripe.store.get(id).amount, 22500);
    stripe.store.get(id).status = 'succeeded';
    assert.equal((await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' })).status, 200);
    assert.equal(calls[0].appointment, null);
    assert.deepEqual(calls[0].lineItems.map((l) => [l.name, l.quantity, l.unitPrice]), [['Certified Mail-in Radon Test', 3, 75]]);
    assert.match(calls[0].summary, /Mail-in kit: ship to the address below/);
  } finally { server.close(); }
});

test('Jobber down after payment: Stripe is told to retry, a person is alerted, and the retry succeeds once', async () => {
  const stripe = fakeStripe(); const alerts = []; let down = true; const calls = [];
  const { server, post } = await start({ stripe, createRequest: async (b) => { if (down) throw new Error('Jobber error (503)'); calls.push(b); return { requestId: 'REQ3', noteAdded: true, scheduled: true, itemsAdded: true }; }, alert: async (s, d) => { alerts.push([s, d]); } });
  try {
    const r = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: SLOT });
    const id = (await r.json()).clientSecret.split('_secret_')[0];
    stripe.store.get(id).status = 'succeeded';
    const w = await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' });
    assert.equal(w.status, 500);                                             // makes Stripe try again
    assert.equal(alerts.length, 1);
    assert.match(alerts[0][0], /paid online but the booking is not in Jobber/);
    assert.match(alerts[0][1], /Pat Example/); assert.match(alerts[0][1], /914-555-0100/); assert.match(alerts[0][1], /9:00 AM/);
    assert.equal(stripe.store.get(id).metadata.jobber_status, 'failed');
    down = false;
    assert.equal((await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' })).status, 200);
    assert.equal(calls.length, 1);
    assert.equal(stripe.store.get(id).metadata.jobber_request_id, 'REQ3');
  } finally { server.close(); }
});

test('paid but Jobber would not put it on the calendar: someone is told to schedule it by hand', async () => {
  const stripe = fakeStripe(); const alerts = [];
  const { server, post } = await start({ stripe, createRequest: async () => ({ requestId: 'REQ4', noteAdded: true, scheduled: false, scheduleError: 'Schedule is invalid', itemsAdded: true }), alert: async (s, d) => { alerts.push([s, d]); } });
  try {
    const r = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: SLOT });
    const id = (await r.json()).clientSecret.split('_secret_')[0];
    stripe.store.get(id).status = 'succeeded';
    assert.equal((await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' })).status, 200);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0][0], /NOT on the Jobber calendar/);
    assert.match(alerts[0][1], /Schedule is invalid/);
    assert.equal(stripe.store.get(id).metadata.jobber_calendar, 'not_scheduled');
  } finally { server.close(); }
});

test('something else was put on the calendar while the customer was paying: booked anyway, and flagged', async () => {
  const stripe = fakeStripe(); const alerts = []; let taken = false;
  const { server, post } = await start({ stripe, calendar: async () => ({ busy: taken ? [{ start: Date.parse(SLOT), end: Date.parse(SLOT) + 3600000 }] : [], allDayEvents: [] }), createRequest: async () => ({ requestId: 'REQ5', noteAdded: true, scheduled: true, itemsAdded: true }), alert: async (s, d) => { alerts.push([s, d]); } });
  try {
    const r = await post('/api/create-payment-intent', { testId: 'air', contact, slotStart: SLOT });
    const id = (await r.json()).clientSecret.split('_secret_')[0];
    taken = true; stripe.store.get(id).status = 'succeeded';
    assert.equal((await post('/api/webhook', paidEvent(id), { 'stripe-signature': 'good' })).status, 200);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0][0], /may overlap/);
  } finally { server.close(); }
});

test('forged or unrelated webhook calls do nothing', async () => {
  const stripe = fakeStripe(); const calls = [];
  const { server, post } = await start({ stripe, createRequest: async (b) => { calls.push(b); return { requestId: 'X', noteAdded: true, scheduled: true }; } });
  try {
    assert.equal((await post('/api/webhook', paidEvent('pi_T1'), { 'stripe-signature': 'forged' })).status, 400);
    assert.equal((await post('/api/webhook', { type: 'charge.refunded', data: { object: { id: 'pi_T1' } } }, { 'stripe-signature': 'good' })).status, 200);
    assert.equal(calls.length, 0);
  } finally { server.close(); }
});

test('only the website may call the booking endpoints from a browser', async () => {
  const { server, base } = await start({ stripe: fakeStripe() });
  try {
    const ok = await fetch(base + '/api/health', { headers: { Origin: 'https://lancedorfi.com' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://lancedorfi.com');
    const other = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await ok.json(), { ok: true, jobber: true, webhook: true });
  } finally { server.close(); }
});

test('the one-time Jobber connection pages switch off once the server is connected', async () => {
  const { server, get } = await start({ stripe: fakeStripe() });
  try {
    const c = await get('/api/jobber/connect'); assert.equal(c.status, 200); assert.match(await c.text(), /already connected/);
    const cb = await get('/api/jobber/callback?code=abc'); assert.match(await cb.text(), /already connected/);
  } finally { server.close(); }
});

test('connecting to Jobber: the sign-in link goes to Jobber and the token is shown once for saving', async () => {
  const saved = process.env.JOBBER_REFRESH_TOKEN; delete process.env.JOBBER_REFRESH_TOKEN;
  const sent = [];
  const { server, get } = await start({ stripe: fakeStripe(), fetchImpl: async (url, init) => { sent.push([url, String(init.body)]); return { ok: true, status: 200, json: async () => ({ access_token: 'a', refresh_token: 'NEW<refresh>&token' }) }; } });
  try {
    const c = await get('/api/jobber/connect');
    assert.equal(c.status, 302);
    assert.match(c.headers.get('location'), /^https:\/\/api\.getjobber\.com\/api\/oauth\/authorize\?client_id=cid&redirect_uri=https%3A%2F%2F127\.0\.0\.1/);
    const cb = await get('/api/jobber/callback?code=the-code');
    const html = await cb.text();
    assert.match(html, /JOBBER_REFRESH_TOKEN/);
    assert.match(html, /NEW&lt;refresh&gt;&amp;token/);                       // shown safely
    assert.equal(cb.headers.get('cache-control'), 'no-store');
    assert.equal(sent[0][0], 'https://api.getjobber.com/api/oauth/token');
    assert.match(sent[0][1], /grant_type=authorization_code/); assert.match(sent[0][1], /code=the-code/); assert.match(sent[0][1], /client_secret=csecret/);
    assert.equal((await get('/api/jobber/callback')).status, 400);
  } finally { server.close(); process.env.JOBBER_REFRESH_TOKEN = saved; }
});
