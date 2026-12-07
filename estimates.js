/**
 * Free estimates booked on the website (no payment).
 *
 * The customer picks IN-PERSON or VIRTUAL on lancedorfi.com, answers the questions about the home and picks a
 * time. The booking goes straight into Jobber as a Request whose title starts with the type, scheduled on the
 * estimator's calendar, and both the office and the customer get an email written for that type of estimate.
 * (Jobber's own booking form cannot do either: its staff email never says which type was chosen and it sends one
 * confirmation for every estimate.)
 *
 *   GET  /api/estimate/availability?region=CT|NY&type=inperson|virtual
 *   POST /api/estimate/book
 *
 * Who does the estimate (their full names exactly as in Jobber, saved on the server, not in this code):
 *   ESTIMATOR_CT_NAME   homes in Connecticut
 *   ESTIMATOR_NY_NAME   homes in New York
 * An in-person estimate goes to the estimator for that state. A virtual estimate is offered whenever either
 * of them is free, and goes to the state's own estimator when both are.
 *
 * Times offered (each can be changed with the setting in brackets):
 *   Monday to Friday [ESTIMATE_DAYS=1,2,3,4,5], starting every 30 minutes [ESTIMATE_SLOT_MINUTES] from 8:00
 *   [ESTIMATE_FIRST_START] to 4:30 [ESTIMATE_LAST_START], 30 minutes long [ESTIMATE_DURATION_MINUTES], with a
 *   30-minute gap around anything else on the calendar [ESTIMATE_BUFFER_MINUTES], never today, up to 60 days
 *   ahead [ESTIMATE_MAX_DAYS], never on BOOKING_BLOCKED_DATES. These mirror the old Jobber booking forms.
 *
 * Attachments: the customer can attach up to 3 files (radon report or photos: PDF, JPG, PNG, HEIC, WEBP; 8 MB each).
 * They are forwarded to the office as attachments on the office notice and named in the Jobber request.
 *
 * Emails:
 *   the customer gets a confirmation when BOOKING_EMAIL_FROM is set (see mailer.js);
 *   the office gets a notice at ESTIMATE_NOTIFY_TO (comma-separated). Without it, or until BOOKING_EMAIL_FROM
 *   is set, the notice goes out through the alert channel instead (see alerts.js).
 */
const express = require('express');
const { buildDays, localParts, dayLabel, timeLabel } = require('./availability');

const TYPES = {
  virtual: { title: 'VIRTUAL estimate', item: 'Free Virtual Radon Estimate', staff: 'VIRTUAL estimate' },
  inperson: { title: 'In-person estimate', item: 'Free In-Person Radon Estimate', staff: 'IN-PERSON estimate' },
};
const QUESTIONS = [
  ['radonLevel', 'Radon levels'],
  ['yearBuilt', 'Year the home was built'],
  ['basement', 'Type of basement'],
  ['crawlspace', 'Crawlspaces'],
  ['sumpPump', 'Sump pump'],
  ['frenchDrains', 'Interior French drains'],
  ['hoa', 'Homeowners Association'],
  ['buyingSelling', 'Buying or selling'],
  ['details', 'Other details'],
  ['heardFrom', 'Heard about us from'],
];
const MAX_FILES = 3;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const FILE_TYPES = /\.(pdf|jpe?g|png|heic|heif|webp)$/i;
const clip = (v, n = 300) => String(v == null ? '' : v).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' / ').trim().slice(0, n);
const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const hm = (v, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '')); return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : d; };
const validEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);

function estimateRules() {
  return {
    timezone: process.env.BOOKING_TIMEZONE || 'America/New_York',
    weekdays: String(process.env.ESTIMATE_DAYS || '1,2,3,4,5').split(',').map((s) => parseInt(s, 10)).filter((n) => n >= 0 && n <= 6),
    firstStart: hm(process.env.ESTIMATE_FIRST_START, 8 * 60),
    lastStart: hm(process.env.ESTIMATE_LAST_START, 16 * 60 + 30),
    stepMinutes: Math.max(5, num(process.env.ESTIMATE_SLOT_MINUTES, 30)),
    durationMinutes: Math.max(15, num(process.env.ESTIMATE_DURATION_MINUTES, 30)),
    bufferMinutes: Math.max(0, num(process.env.ESTIMATE_BUFFER_MINUTES, 30)),
    minNoticeHours: 0,                                                   // "never today" is applied below instead
    maxDays: Math.min(120, Math.max(1, num(process.env.ESTIMATE_MAX_DAYS, 60))),
    blockedDates: String(process.env.BOOKING_BLOCKED_DATES || '2026-12-25,2027-01-01').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

const regionOf = (v) => (String(v || '').trim().toUpperCase() === 'CT' ? 'CT' : 'NY');
const estimatorNames = () => ({ CT: String(process.env.ESTIMATOR_CT_NAME || '').trim(), NY: String(process.env.ESTIMATOR_NY_NAME || '').trim() });
const estimatesConfigured = () => { const n = estimatorNames(); return !!(n.CT && n.NY); };
// Who could take this estimate, most preferred first.
function candidates(region, type) {
  const names = estimatorNames();
  const own = names[region]; const other = names[region === 'CT' ? 'NY' : 'CT'];
  return (type === 'virtual' ? [own, other] : [own]).filter((n, i, a) => n && a.indexOf(n) === i);
}

// The request's number in Jobber's web address, from the id the API hands back.
function requestUrl(encodedId) {
  try {
    const m = /(\d+)\s*$/.exec(Buffer.from(String(encodedId), 'base64').toString('utf8'));
    return m ? `https://secure.getjobber.com/requests/${m[1]}` : '';
  } catch (e) { return ''; }
}

// The files the customer attached: [{ name, data }] with data in base64 (a "data:...;base64," prefix is allowed).
function readFiles(list) {
  const files = []; const problems = [];
  if (list == null) return { files, problems };
  if (!Array.isArray(list)) return { files, problems: ['the attachments could not be read'] };
  if (list.length > MAX_FILES) problems.push(`no more than ${MAX_FILES} attachments`);
  for (const f of list.slice(0, MAX_FILES)) {
    const name = String((f && f.name) || '').replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(-80) || 'attachment';
    const data = String((f && f.data) || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!FILE_TYPES.test(name)) { problems.push(`"${name}" as a PDF, JPG, PNG, HEIC or WEBP file`); continue; }
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) { problems.push(`"${name}" again (it did not upload properly)`); continue; }
    const bytes = Math.floor(data.length * 3 / 4);
    if (bytes > MAX_FILE_BYTES) { problems.push(`"${name}" smaller than 8 MB`); continue; }
    files.push({ filename: name, content: data, bytes });
  }
  return { files, problems };
}

function readBooking(body) {
  const b = body || {}; const a = b.address || {}; const q = b.answers || {};
  const type = b.type === 'virtual' ? 'virtual' : (b.type === 'inperson' ? 'inperson' : '');
  const state = String(a.state || '').trim().toUpperCase();
  const booking = {
    type, start: String(b.start || ''),
    firstName: clip(b.firstName, 80), lastName: clip(b.lastName, 80), email: clip(b.email, 200), phone: clip(b.phone, 40),
    address: { street1: clip(a.street1, 150), street2: clip(a.street2, 80), city: clip(a.city, 80), state, zip: clip(a.zip, 10) },
    answers: Object.fromEntries(QUESTIONS.map(([k]) => [k, clip(q[k], k === 'details' ? 1200 : 120)])),
  };
  const { files, problems } = readFiles(b.files);
  booking.files = files;
  const missing = [];
  if (!type) missing.push('the type of estimate');
  if (!booking.firstName) missing.push('first name');
  if (!booking.lastName) missing.push('last name');
  if (!validEmail(booking.email)) missing.push('a valid email address');
  if (booking.phone.replace(/\D/g, '').length < 10) missing.push('a phone number');
  if (!booking.address.street1) missing.push('street address');
  if (!booking.address.city) missing.push('town');
  if (!['CT', 'NY'].includes(state)) missing.push('state (CT or NY)');
  if (!/^\d{5}/.test(booking.address.zip)) missing.push('ZIP code');
  if (!booking.answers.radonLevel) missing.push('your radon levels');
  if (Number.isNaN(new Date(booking.start).getTime())) missing.push('an appointment time');
  missing.push(...problems);
  return { booking, missing };
}

const answerLines = (answers) => QUESTIONS.filter(([k]) => answers[k]).map(([k, label]) => `${label}: ${answers[k]}`);
const fileLine = (files) => (files && files.length ? `${files.length} file${files.length === 1 ? '' : 's'} (${files.map((f) => f.filename).join(', ')})` : '');
const addressLine = (a) => [a.street1, a.street2, a.city, `${a.state} ${a.zip}`.trim()].filter(Boolean).join(', ');

function customerEmail(b, when) {
  const lines = [`Hi ${b.firstName},`, ''];
  if (b.type === 'virtual') {
    lines.push(
      `Your free virtual radon estimate is booked for ${when.day} at ${when.time} (Eastern time).`, '',
      'This is a video call, so no one will come to your home.',
      `At your appointment time we will call you on FaceTime at ${b.phone}, or text you a Google Meet link if FaceTime is not available on your phone.`,
      'Please be at the home with your phone, near the basement or the area you would like us to look at. The call takes about 30 minutes.',
    );
  } else {
    lines.push(
      `Your free in-person radon estimate is booked for ${when.day} at ${when.time} (Eastern time).`, '',
      `Our estimator will come to ${addressLine(b.address)}.`,
      'We will call or text you when we are on the way. The visit takes about 30 minutes.',
    );
  }
  lines.push('', b.files && b.files.length ? `We received the ${b.files.length === 1 ? 'file' : `${b.files.length} files`} you attached.` : 'If you have a radon test report, reply to this email and attach it.', '', 'Need to change or cancel? Reply to this email or call (914) 600-8044.', '', 'Thank you,', 'Lance Dorfi', 'The Radon Specialists');
  return {
    subject: b.type === 'virtual' ? `Your virtual radon estimate: ${when.day} at ${when.time}` : `Your radon estimate at home: ${when.day} at ${when.time}`,
    text: lines.join('\n'),
  };
}

function staffEmail(b, when, who, result) {
  const kind = TYPES[b.type].staff;
  const lines = [
    `${kind} booked on the website`, '',
    `When: ${when.day} at ${when.time}`,
    `Assigned to: ${who || '(nobody could be assigned: please assign it in Jobber)'}`,
    b.type === 'virtual' ? 'VIDEO CALL (FaceTime or Google Meet). Do not drive to the house.' : 'At the home.',
    '',
    `Customer: ${b.firstName} ${b.lastName}`, `Phone: ${b.phone}`, `Email: ${b.email}`, `Property: ${addressLine(b.address)}`,
    '', ...answerLines(b.answers),
  ];
  if (b.files && b.files.length) lines.push('', `Attached to this email by the customer: ${fileLine(b.files)}`);
  const url = result && requestUrl(result.requestId);
  if (url) lines.push('', `In Jobber: ${url}`);
  if (result && !result.scheduled) lines.push('', 'ATTENTION: Jobber accepted the request but NOT the time. Please schedule it by hand at the time above.');
  return { subject: `${kind}: ${b.firstName} ${b.lastName}, ${when.short} at ${when.time}${who ? ` (${who})` : ''}`, text: lines.join('\n') };
}

function mountEstimates(app, { fetchImpl, createRequest, calendar, alert, now, jobberReady, rateLimit, mail, mailReady, teamMember }) {
  const cache = new Map();                      // team member id -> { at, value }
  let recent = [];                              // just booked here: { id, start, end, until } (covers the one-minute cache)
  const inFlight = new Set();

  async function calendarFor(id, fresh) {
    const t = now(); const hit = cache.get(id);
    if (!fresh && hit && t - hit.at < 60 * 1000) return hit.value;
    const r = estimateRules();
    const from = new Date(t - 24 * 3600 * 1000).toISOString();
    const to = new Date(t + (r.maxDays + 2) * 24 * 3600 * 1000).toISOString();
    const { busy, allDayEvents } = await calendar(from, to, { fetchImpl, teamMemberId: id });
    const value = { busy: busy || [], blockedDays: (allDayEvents || []).map((iso) => localParts(iso, r.timezone).date) };
    cache.set(id, { at: t, value });
    return value;
  }

  // Every day in the window with the times at least one candidate is free, and who is free at each time.
  async function openTimes(region, type, { fresh = false } = {}) {
    const r = estimateRules(); const t = now();
    const today = localParts(t, r.timezone).date;
    recent = recent.filter((x) => x.until > t);
    const who = new Map();                      // start ISO -> [{ id, name }] in order of preference
    let days = null;
    for (const name of candidates(region, type)) {
      const id = await teamMember(name, { fetchImpl });
      const cal = await calendarFor(id, fresh);
      const busy = cal.busy.concat(recent.filter((x) => x.id === id).map((x) => ({ start: x.start, end: x.end })));
      const mine = buildDays({ now: t, busy, blockedDays: cal.blockedDays, r });
      if (!days) days = mine.map((d) => ({ date: d.date, label: d.label, slots: [] }));
      mine.forEach((d, i) => {
        if (d.date === today) return;                                    // never today
        for (const s of d.slots) {
          if (!who.has(s.start)) { who.set(s.start, []); days[i].slots.push(s); }
          who.get(s.start).push({ id, name });
        }
      });
    }
    for (const d of days || []) d.slots.sort((a, b) => (a.start < b.start ? -1 : 1));
    return { r, days: days || [], who };
  }

  app.get('/api/estimate/availability', rateLimit({ windowMs: 10 * 60 * 1000, max: 120 }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!jobberReady() || !estimatesConfigured()) return res.status(503).json({ error: 'Online scheduling is not connected yet.' });
    try {
      const { r, days } = await openTimes(regionOf(req.query.region), req.query.type === 'virtual' ? 'virtual' : 'inperson');
      res.json({ timezone: r.timezone, durationMinutes: r.durationMinutes, days });
    } catch (err) {
      console.error('estimate availability error', err);
      res.status(502).json({ error: 'We could not load appointment times just now.' });
    }
  });

  app.post('/api/estimate/book', rateLimit({ windowMs: 10 * 60 * 1000, max: 12 }), express.json({ limit: '36mb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    // A field people never see. Only a bot fills it in: say thanks and do nothing.
    if (req.body && String(req.body.company_website || '').trim()) return res.json({ ok: true });
    if (!jobberReady() || !estimatesConfigured()) return res.status(503).json({ error: 'Online scheduling is not connected yet. Please call (914) 600-8044 to book.' });
    const { booking: b, missing } = readBooking(req.body);
    if (missing.length) return res.status(400).json({ error: `Please add: ${missing.join(', ')}.`, missing });
    const region = regionOf(b.address.state);
    const key = new Date(b.start).toISOString();
    if (inFlight.has(key)) return res.status(409).json({ error: 'slot_taken' });
    inFlight.add(key);
    try {
      let open;
      try { open = await openTimes(region, b.type, { fresh: true }); } catch (err) {
        console.error('estimate availability error', err);
        return res.status(502).json({ error: 'We could not check that time just now. Please try again, or call (914) 600-8044.' });
      }
      const free = open.who.get(key);
      if (!free || !free.length) return res.status(409).json({ error: 'slot_taken' });
      const estimator = free[0];
      const r = open.r;
      const startMs = new Date(key).getTime(); const endMs = startMs + r.durationMinutes * 60 * 1000;
      const local = localParts(startMs, r.timezone);
      const when = { day: dayLabel(local.date), time: timeLabel(local.minutes), short: dayLabel(local.date).replace(/^(\w{3})\w*, (\w{3})\w* (\d+), \d+$/, '$1 $2 $3') };
      const t = TYPES[b.type];
      const headline = b.type === 'virtual' ? 'VIRTUAL ESTIMATE: video call (FaceTime or Google Meet). Do not drive to the house.' : 'IN-PERSON ESTIMATE at the home.';
      const summary = [headline, `Booked on the website for ${when.day} at ${when.time}.`, `${b.firstName} ${b.lastName} / ${b.phone} / ${b.email}`, addressLine(b.address), ...answerLines(b.answers), ...(b.files.length ? [`Customer attached ${fileLine(b.files)}: sent to the office with the booking email.`] : [])].join('\n');
      let result;
      try {
        result = await createRequest({
          label: t.title, title: `${t.title} - ${b.firstName} ${b.lastName}`, assignId: estimator.id, instructions: summary, summary,
          name: `${b.firstName} ${b.lastName}`, firstName: b.firstName, lastName: b.lastName, email: b.email, phone: b.phone, address: b.address,
          lineItems: [{ name: t.item, description: '', quantity: 1, unitPrice: 0 }],
          appointment: { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() },
        }, { fetchImpl });
      } catch (err) {
        console.error('estimate booking failed', err);
        await alert(`An online ${t.staff} could NOT be saved in Jobber`, `${summary}\n\nThe customer was told to call. Reason: ${err && err.message}`).catch(() => {});
        return res.status(502).json({ error: 'We could not save your booking just now. Please try again in a minute, or call (914) 600-8044 and we will book you by phone.' });
      }
      if (result.scheduled) { recent.push({ id: estimator.id, start: startMs, end: endMs, until: now() + 10 * 60 * 1000 }); cache.delete(estimator.id); }

      // Tell the office and the customer. Neither email can undo the booking.
      const who = result.scheduled ? estimator.name : '';
      const staff = staffEmail(b, when, who, result);
      const staffTo = String(process.env.ESTIMATE_NOTIFY_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
      let staffSent = false; let customerSent = false;
      if (mailReady() && staffTo.length) staffSent = await mail({ to: staffTo, subject: staff.subject, text: staff.text, replyTo: b.email, attachments: b.files }, { fetchImpl }).catch(() => false);
      if (!staffSent || !result.scheduled) await alert(staff.subject, staff.text + (b.files.length && !staffSent ? '\n\nATTENTION: the files the customer attached could NOT be forwarded. Please ask the customer to email them.' : '')).catch(() => {});
      if (mailReady()) {
        const c = customerEmail(b, when);
        customerSent = await mail({ to: [b.email], subject: c.subject, text: c.text }, { fetchImpl }).catch(() => false);
        if (!customerSent) await alert('A customer did not get their estimate confirmation email', `${staff.subject}\n\nThe booking itself is in Jobber. Please confirm with the customer at ${b.email} or ${b.phone}.`).catch(() => {});
      }
      res.json({ ok: true, type: b.type, start: new Date(startMs).toISOString(), day: when.day, time: when.time, emailed: !!customerSent, files: b.files.length });
    } finally { inFlight.delete(key); }
  });
}

module.exports = { mountEstimates, estimateRules, readBooking, readFiles, customerEmail, staffEmail, candidates, requestUrl, TYPES };
