/**
 * Backend for the single online booking form on lancedorfi.com.
 *
 * The customer fills in ONE form on the website: test, name and address, appointment time, card.
 *
 *   1. GET  /api/availability?zip=      the free appointment times, read from the tester's Jobber calendar. Days when
 *                                       the tester is already booked too far from that ZIP code are left out.
 *   2. POST /api/create-payment-intent  the website posts the chosen test, the customer's details and the chosen
 *                                       time. The time is checked against Jobber again and held for 20 minutes,
 *                                       and a Stripe PaymentIntent is created on THE LAB's Stripe account
 *                                       (separate LLC/accounting from Lance Dorfi's Jobber).
 *   3. The customer pays inline, no redirect.
 *   4. POST /api/webhook                Stripe tells us the payment succeeded. Only now is anything created in
 *                                       LANCE DORFI's Jobber: the client, the property and a Request whose
 *                                       appointment is scheduled at the chosen time and assigned to the tester,
 *                                       so it shows on the Jobber calendar. Nothing unpaid ever reaches Jobber.
 *
 * What happens if step 4 fails (Jobber down, sign-in expired, a field renamed):
 *   - the booking is NOT lost: every detail is stored on the Stripe payment;
 *   - we answer Stripe with an error, so Stripe re-sends the event with growing pauses for up to three days and
 *     the booking goes through as soon as Jobber accepts it (creating it twice is prevented);
 *   - a person is alerted (see alerts.js) with everything needed to book the customer by hand.
 *
 * Settings (environment variables) are listed in README.md and env.example.txt. Requires Node 18+.
 */
const express = require('express');
const cors = require('cors');
const { createJobberRequest, readCalendar, teamMemberIdByName } = require('./jobber');
const { jobberConfigured, setOnRotated } = require('./jobber-auth');
const { sendAlert, alertsConfigured } = require('./alerts');
const { rules, buildDays, slotIsOpen, localParts, addDays } = require('./availability');
const { areaForZip } = require('./zones');
const { mountEstimates } = require('./estimates');
const { sendEmail, mailConfigured } = require('./mailer');

const TEST_PRICES = {
  air: { label: 'Certified Radon Air Testing', description: 'We deploy, collect, and analyze a certified Corentium or E-PERM radon test.', amountCents: 19500 },
  water: { label: 'Certified Radon Water Test', description: 'We collect a water sample to be analyzed for radon.', amountCents: 20000 },
  mailin: { label: 'Certified Mail-in Radon Test', description: 'Mail-in E-PERM radon test kit. Prepaid return postage label.', amountCents: 7500 },
};
const MAX_KITS = 20;
const HOLD_MS = 20 * 60 * 1000;
const clip = (v, n = 480) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

// Works out what is being bought. The price always comes from the table above, never from the browser.
function priceOrder(testId, quantity) {
  const ids = [...new Set(String(testId || '').split('+').filter(Boolean))];
  if (!ids.length || ids.some((id) => !TEST_PRICES[id])) return null;
  if (ids.includes('mailin') && ids.length > 1) return null;                 // mail-in kits are ordered on their own
  const qty = ids[0] === 'mailin' ? Math.min(MAX_KITS, Math.max(1, parseInt(quantity, 10) || 1)) : 1;
  const amountCents = ids.reduce((sum, id) => sum + TEST_PRICES[id].amountCents, 0) * qty;
  const label = ids.map((id) => TEST_PRICES[id].label).join(' + ') + (qty > 1 ? ` x${qty}` : '');
  return { testId: ids.join('+'), qty, amountCents, label, needsAppointment: ids[0] !== 'mailin' };
}

// The customer's details, tidied and trimmed to what Stripe metadata can hold (500 characters per value).
function bookingMetadata(body, order) {
  const c = (body && body.contact) || {};
  const a = (c.address && typeof c.address === 'object') ? c.address : {};
  const firstName = clip(c.firstName, 80); const lastName = clip(c.lastName, 80);
  const name = clip(c.name, 160) || `${firstName} ${lastName}`.trim();
  const street1 = clip(a.street1, 160); const street2 = clip(a.street2, 80); const city = clip(a.city, 80);
  const state = clip(a.state, 40); const zip = clip(a.zip, 12);
  const oneLine = [street1, street2, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return {
    source: 'lancedorfi.com online booking',
    testId: order.testId, quantity: String(order.qty), label: clip(order.label, 200),
    name, firstName, lastName,
    phone: clip(c.phone, 40), email: clip(c.email, 200),
    address: oneLine || clip(typeof c.address === 'string' ? c.address : '', 300),
    street1, street2, city, state, zip,
    purpose: clip(body && body.purpose, 450),
  };
}
const validEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
function missingFields(meta) {
  const missing = [];
  if (!meta.name) missing.push('name');
  if (!validEmail(meta.email)) missing.push('email');
  if (meta.phone.replace(/\D/g, '').length < 7) missing.push('phone');
  if (!meta.street1 || !meta.city || !/^\d{5}/.test(meta.zip)) missing.push('address');
  return missing;
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
function bookingSummary(intent) {
  const m = intent.metadata || {};
  return [
    'Booked and paid online at lancedorfi.com',
    `Test: ${m.label || intent.description || 'Radon test'}`,
    `Paid: ${money(intent.amount_received || intent.amount || 0)} (Stripe payment ${intent.id}, The Lab)`,
    m.slotLabel ? `Appointment: ${m.slotLabel}` : (m.testId === 'mailin' ? 'Mail-in kit: ship to the address below.' : 'No appointment time was attached.'),
    `Customer: ${m.name || '(no name given)'}`,
    `Phone: ${m.phone || '-'}`,
    `Email: ${m.email || intent.receipt_email || '-'}`,
    `Address: ${m.address || '-'}`,
    m.purpose ? `Purpose of the test: ${m.purpose}` : null,
  ].filter(Boolean).join('\n');
}
function lineItemsFor(m) {
  const ids = String(m.testId || '').split('+').filter((id) => TEST_PRICES[id]);
  const qty = Math.max(1, parseInt(m.quantity, 10) || 1);
  return ids.map((id) => ({ name: TEST_PRICES[id].label, description: TEST_PRICES[id].description, quantity: id === 'mailin' ? qty : 1, unitPrice: TEST_PRICES[id].amountCents / 100 }));
}

// Small in-memory limiter: public payment endpoints attract card-testing bots.
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now(); const key = req.ip || 'unknown';
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes or call us to book.' });
    list.push(now); hits.set(key, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
    next();
  };
}
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#1f2933}code,textarea{font:14px ui-monospace,monospace}textarea{width:100%;height:120px;padding:10px;box-sizing:border-box}h1{font-size:24px}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;

function createApp({ stripe, fetchImpl = fetch, createRequest = createJobberRequest, calendar = readCalendar, alert = sendAlert, now = () => Date.now(), jobberReady = jobberConfigured, mail = sendEmail, mailReady = mailConfigured, teamMember = teamMemberIdByName } = {}) {
  const app = express();
  app.set('trust proxy', 1);

  // Only the website may call the booking endpoints from a browser.
  const allowed = (process.env.ALLOWED_ORIGINS || 'https://lancedorfi.com,https://www.lancedorfi.com').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const corsOptions = { origin: (origin, cb) => cb(null, !origin || allowed.includes('*') || allowed.includes(origin)) };
  app.use(cors(corsOptions));

  // The website pings this to wake the service before the customer reaches payment.
  app.get('/api/health', (req, res) => res.json({ ok: true, jobber: !!jobberReady(), webhook: !!process.env.THE_LAB_STRIPE_WEBHOOK_SECRET }));

  // ------------------------------------------------------------- appointment times
  // Times a customer is in the middle of paying for: { startMs, endMs, until, key, zip }.
  let holds = [];
  const liveHolds = () => { const t = now(); holds = holds.filter((h) => h.until > t); return holds; };
  const releaseHold = (key) => { if (key) holds = holds.filter((h) => h.key !== key); };

  // What is on the tester's calendar, remembered for one minute so browsing the calendar does not hammer Jobber.
  let cache = null;
  async function calendarWindow({ fresh = false } = {}) {
    const t = now();
    if (!fresh && cache && t - cache.at < 60 * 1000) return cache.value;
    const r = rules();
    const from = new Date(t - 24 * 3600 * 1000).toISOString();
    const to = new Date(t + (r.maxDays + 2) * 24 * 3600 * 1000).toISOString();
    const { busy, allDayEvents, located } = await calendar(from, to, { fetchImpl });
    const value = { busy, blockedDays: (allDayEvents || []).map((iso) => localParts(iso, r.timezone).date), located: located || [] };
    cache = { at: t, value };
    return value;
  }
  // zip: the customer's ZIP code. Their area decides which days they are offered (see zones.js).
  const openOptions = async (zip, opts) => {
    const cal = await calendarWindow(opts);
    const tz = rules().timezone;
    const where = cal.located.concat(liveHolds().filter((h) => h.zip).map((h) => ({ start: h.startMs, zip: h.zip })))
      .map((l) => ({ date: localParts(l.start, tz).date, area: areaForZip(l.zip) })).filter((l) => l.area);
    return { now: now(), busy: cal.busy.concat(liveHolds().map((h) => ({ start: h.startMs, end: h.endMs }))), blockedDays: cal.blockedDays, area: areaForZip(zip), located: where };
  };

  app.get('/api/availability', rateLimit({ windowMs: 10 * 60 * 1000, max: 120 }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!jobberReady()) return res.status(503).json({ error: 'Online scheduling is not connected yet.' });
    try {
      const r = rules();
      const days = buildDays({ ...(await openOptions(req.query.zip)), r });
      res.json({ timezone: r.timezone, durationMinutes: r.durationMinutes, days });
    } catch (err) {
      console.error('availability error', err);
      res.status(502).json({ error: 'We could not load appointment times just now.' });
    }
  });

  // ------------------------------------------------------------- 1. start a payment
  app.post('/api/create-payment-intent', rateLimit({ windowMs: 10 * 60 * 1000, max: 30 }), express.json({ limit: '20kb' }), async (req, res) => {
    try {
      const body = req.body || {};
      const order = priceOrder(body.testId, body.quantity);
      if (!order) return res.status(400).json({ error: 'Unknown test type' });
      const metadata = bookingMetadata(body, order);
      const missing = missingFields(metadata);
      if (missing.length) return res.status(400).json({ error: `Please check your ${missing.join(', ')}.` });

      // A customer who changed their details gets a new payment: let go of the time their old one was holding.
      const replaces = String(body.replaces || '').split('_secret_')[0];
      if (/^pi_[A-Za-z0-9]+$/.test(replaces)) releaseHold(replaces);

      let slot = null;
      if (order.needsAppointment) {
        if (!jobberReady()) return res.status(503).json({ error: 'Online scheduling is not connected yet. Please call us to book.' });
        if (!body.slotStart) return res.status(400).json({ error: 'Please choose an appointment time.' });
        slot = slotIsOpen(body.slotStart, { ...(await openOptions(metadata.zip, { fresh: true })), r: rules() });
        if (!slot) return res.status(409).json({ error: 'slot_taken', message: 'That time was just taken. Please choose another time.' });
        metadata.slotStart = slot.start; metadata.slotEnd = slot.end;
        metadata.slotLabel = `${slot.dayLabel} at ${slot.label} (Eastern)`;
      }
      const intent = await stripe.paymentIntents.create({
        amount: order.amountCents, currency: 'usd', description: order.label,
        receipt_email: metadata.email, metadata, payment_method_types: ['card'],   // cards only (Apple Pay and Google Pay count as cards)
      });
      if (slot) holds.push({ key: intent.id, startMs: new Date(slot.start).getTime(), endMs: new Date(slot.end).getTime(), until: now() + HOLD_MS, zip: metadata.zip });
      res.json({ clientSecret: intent.client_secret, amountCents: order.amountCents, label: order.label, slotLabel: metadata.slotLabel || null });
    } catch (err) {
      console.error('create-payment-intent error', err);
      res.status(500).json({ error: 'Could not start payment' });
    }
  });

  // ------------------------------------------------------------- 2. paid -> Jobber
  // Returns 'created' | 'already' | 'failed'.
  async function pushToJobber(intentId) {
    const intent = await stripe.paymentIntents.retrieve(intentId);        // always work from Stripe's current copy
    const m = intent.metadata || {};
    if (m.jobber_request_id) return 'already';                            // Stripe re-sent an event we already handled
    const attempts = (parseInt(m.jobber_attempts, 10) || 0) + 1;
    const summary = bookingSummary(intent);
    const wantsTime = !!(m.slotStart && m.slotEnd);

    // Was the time taken by someone else (say, booked by hand in Jobber) while the customer was paying?
    let clash = false;
    if (wantsTime) {
      try {
        const { busy } = await calendar(m.slotStart, m.slotEnd, { fetchImpl });
        const s = new Date(m.slotStart).getTime(); const e = new Date(m.slotEnd).getTime();
        clash = (busy || []).some((b) => s < b.end && e > b.start);
      } catch (e) { clash = false; }
    }
    try {
      const { requestId, noteAdded, scheduled, scheduleError, itemsAdded } = await createRequest({
        label: m.label || intent.description || 'Radon test', name: m.name, firstName: m.firstName, lastName: m.lastName,
        email: m.email || intent.receipt_email, phone: m.phone,
        address: { street1: m.street1, street2: m.street2, city: m.city, state: m.state, zip: m.zip },
        summary, lineItems: lineItemsFor(m),
        appointment: wantsTime ? { start: m.slotStart, end: m.slotEnd } : null,
      }, { fetchImpl });
      await stripe.paymentIntents.update(intent.id, { metadata: { jobber_request_id: String(requestId), jobber_status: noteAdded ? 'created' : 'created_without_note', jobber_calendar: scheduled ? 'scheduled' : 'not_scheduled', jobber_attempts: String(attempts), jobber_error: '' } });
      releaseHold(intent.id); cache = null;
      // A booked appointment that did not land on the Jobber calendar needs a person: say so, with the reason.
      if (wantsTime && !scheduled) {
        await alert('ACTION NEEDED: a paid test is in Jobber but NOT on the Jobber calendar',
          `Open the new request in Jobber and schedule it at the time below.\n\n${summary}\n\nWhy: ${scheduleError || 'Jobber did not accept the appointment time'}`, { fetchImpl });
      } else if (wantsTime && clash) {
        await alert('CHECK: a paid online booking may overlap something else on the calendar',
          `This customer paid for a time that something else was put on while they were paying. It has been scheduled anyway; please check the calendar and call the customer if it needs to move.\n\n${summary}`, { fetchImpl });
      }
      if (!noteAdded) await alert('Online booking is in Jobber, but its details note did not save', `Open the new request in Jobber and paste these details in.\n\n${summary}`, { fetchImpl });
      else if (itemsAdded === false && process.env.NOTIFY_EVERY_BOOKING !== 'true') console.warn('Jobber request created without its line items', requestId);
      if (process.env.NOTIFY_EVERY_BOOKING === 'true') await alert('New paid online booking', summary, { fetchImpl });
      return 'created';
    } catch (err) {
      console.error('Failed to create Jobber request after payment', err);
      try { await stripe.paymentIntents.update(intent.id, { metadata: { jobber_status: 'failed', jobber_attempts: String(attempts), jobber_error: clip(err && err.message, 450) } }); } catch (e) { /* keep going: the alert matters more */ }
      // Alert on the first failure, then occasionally while Stripe keeps retrying, so the inbox is not flooded.
      if ([1, 4, 10].includes(attempts)) {
        await alert(`ACTION NEEDED: a customer paid online but the booking is not in Jobber (attempt ${attempts})`,
          `${summary}\n\nWhy it failed: ${err && err.message}\n\nWhat happens next: this is retried automatically for up to three days. If it keeps failing, enter the booking in Jobber by hand from the details above.`, { fetchImpl });
      }
      return 'failed';
    }
  }

  app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.THE_LAB_STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      console.error('webhook signature verification failed', err && err.message);
      return res.status(400).send('Invalid signature');
    }
    if (event.type !== 'payment_intent.succeeded') return res.json({ received: true });
    try {
      const result = await pushToJobber(event.data.object.id);
      // A failure answers 500 on purpose: that is what makes Stripe try again later.
      if (result === 'failed') return res.status(500).json({ received: true, jobber: 'failed, will be retried' });
      return res.json({ received: true, jobber: result });
    } catch (err) {
      console.error('webhook handling error', err);
      return res.status(500).json({ received: true, error: 'will be retried' });
    }
  });

  // ------------------------------------------------------------- manual retry (for the office)
  // POST /api/admin/retry  { "paymentIntentId": "pi_..." }  with header  x-admin-token: <ADMIN_TOKEN>
  app.post('/api/admin/retry', express.json({ limit: '5kb' }), async (req, res) => {
    if (!process.env.ADMIN_TOKEN || req.headers['x-admin-token'] !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: 'Not authorized' });
    try {
      const id = String((req.body && req.body.paymentIntentId) || '');
      if (!/^pi_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'paymentIntentId is required' });
      const intent = await stripe.paymentIntents.retrieve(id);
      if (intent.status !== 'succeeded') return res.status(400).json({ error: `Payment is "${intent.status}", not paid` });
      res.json({ jobber: await pushToJobber(id) });
    } catch (err) { res.status(500).json({ error: String(err && err.message) }); }
  });

  // ------------------------------------------------------------- one-time: connect this server to Jobber
  // Open /api/jobber/connect in a browser while logged in to Jobber as an admin. After "Allow Access" Jobber sends
  // the browser back to /api/jobber/callback, which shows the refresh token ONCE so it can be saved on the server
  // as JOBBER_REFRESH_TOKEN. Both pages switch themselves off as soon as that setting exists.
  const callbackUrl = (req) => process.env.JOBBER_CALLBACK_URL || `https://${req.get('host')}/api/jobber/callback`;
  app.get('/api/jobber/connect', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.JOBBER_REFRESH_TOKEN) return res.send(page('Jobber is already connected', '<p>Nothing to do here.</p>'));
    if (!process.env.JOBBER_CLIENT_ID || !process.env.JOBBER_CLIENT_SECRET) return res.status(400).send(page('Two settings are missing', '<p>Save <code>JOBBER_CLIENT_ID</code> and <code>JOBBER_CLIENT_SECRET</code> on the server first, then open this page again.</p>'));
    res.redirect(`https://api.getjobber.com/api/oauth/authorize?client_id=${encodeURIComponent(process.env.JOBBER_CLIENT_ID)}&redirect_uri=${encodeURIComponent(callbackUrl(req))}&state=connect`);
  });
  app.get('/api/jobber/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.JOBBER_REFRESH_TOKEN) return res.send(page('Jobber is already connected', '<p>Nothing to do here.</p>'));
    const code = String(req.query.code || '');
    if (!code) return res.status(400).send(page('No code from Jobber', '<p>Start again from <code>/api/jobber/connect</code>.</p>'));
    try {
      const r = await fetchImpl('https://api.getjobber.com/api/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: process.env.JOBBER_CLIENT_ID || '', client_secret: process.env.JOBBER_CLIENT_SECRET || '', grant_type: 'authorization_code', code, redirect_uri: callbackUrl(req) }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.refresh_token) return res.status(502).send(page('Jobber did not hand over a token', `<p>Jobber answered ${r.status}. Start again from <code>/api/jobber/connect</code>. If it keeps failing, check the client ID and secret saved on the server.</p>`));
      res.send(page('One last step: save this on the server', `<p>Copy everything in the box below and save it on the server as <code>JOBBER_REFRESH_TOKEN</code>. Treat it like a password: do not email it or paste it anywhere else. This page will not show it again once it is saved.</p><textarea readonly onclick="this.select()">${esc(data.refresh_token)}</textarea>`));
    } catch (err) {
      res.status(502).send(page('Could not reach Jobber', '<p>Please try again in a minute.</p>'));
    }
  });

  // ------------------------------------------------------------- free estimates (no payment): see estimates.js
  mountEstimates(app, { fetchImpl, createRequest, calendar, alert, now, jobberReady, rateLimit, mail, mailReady, teamMember });

  return app;
}

if (require.main === module) {
  const Stripe = require('stripe');
  const key = process.env.THE_LAB_STRIPE_SECRET_KEY;
  if (!key) { console.error('THE_LAB_STRIPE_SECRET_KEY is not set.'); process.exit(1); }
  const app = createApp({ stripe: new Stripe(key) });
  setOnRotated(() => sendAlert('Jobber replaced its refresh token', 'Bookings keep working until this server next restarts, then Jobber sign-in will fail. Turn "Refresh token rotation" OFF for the app in the Jobber Developer Center and save a fresh JOBBER_REFRESH_TOKEN on the server.'));
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log(`Listening on ${port} — Stripe ${/^sk_live_/.test(key) ? 'LIVE' : 'TEST'} mode`);
    if (!process.env.THE_LAB_STRIPE_WEBHOOK_SECRET) console.warn('WARNING: THE_LAB_STRIPE_WEBHOOK_SECRET is not set: paid bookings will not reach Jobber.');
    if (!jobberConfigured()) console.warn('WARNING: Jobber credentials are not set: no appointment times can be offered and paid bookings will not reach Jobber.');
    if (!process.env.ESTIMATOR_CT_NAME || !process.env.ESTIMATOR_NY_NAME) console.warn('WARNING: ESTIMATOR_CT_NAME and ESTIMATOR_NY_NAME are not both set: free estimates cannot be booked on the website.');
    if (!mailConfigured()) console.warn('WARNING: BOOKING_EMAIL_FROM is not set: customers get no confirmation email for estimates (the office notice goes out as an alert instead).');
    if (!alertsConfigured()) console.warn('WARNING: no alert channel is set (ALERT_WEBHOOK_URL or RESEND_API_KEY + ALERT_EMAIL_TO): nobody is told when a paid booking fails to reach Jobber.');
    // One-off check that alerts reach a person: set ALERT_TEST_ON_START=true, let the server restart, look for the email, then remove the setting.
    if (process.env.ALERT_TEST_ON_START === 'true') sendAlert('Test: booking alerts are working', 'This is a test from the lancedorfi.com booking server. If a customer ever pays online and the booking fails to reach Jobber, the alert will arrive like this one, with the customer and booking details.\n\nNo action is needed. (Sent because ALERT_TEST_ON_START is switched on; remove that setting on the server to stop these.)').catch(() => {});
  });
}

module.exports = { createApp, priceOrder, bookingMetadata, TEST_PRICES, addDays };
