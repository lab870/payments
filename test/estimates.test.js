// Run with: npm test     (pretend Jobber and pretend email; nothing real is created or sent)
const test = require('node:test');
const assert = require('node:assert');
process.env.ALLOWED_ORIGINS = 'https://lancedorfi.com';
process.env.JOBBER_CLIENT_ID = 'cid'; process.env.JOBBER_CLIENT_SECRET = 'csecret'; process.env.JOBBER_REFRESH_TOKEN = 'rtoken';
process.env.ESTIMATOR_CT_NAME = 'Casey Tester'; process.env.ESTIMATOR_NY_NAME = 'Nat Yorker';
process.env.ESTIMATE_NOTIFY_TO = 'office@example.com, second@example.com';
const { createApp } = require('../server');
const { zonedToUtc } = require('../availability');
const { readBooking, customerEmail, candidates, requestUrl } = require('../estimates');

// Saturday 5 Dec 2026, 11:00 AM Eastern
const NOW = Date.parse('2026-12-05T16:00:00Z');
const at = (date, hhmm) => { const [h, m] = hhmm.split(':').map(Number); return zonedToUtc(date, h * 60 + m).toISOString(); };
const IDS = { 'Casey Tester': 'ct1', 'Nat Yorker': 'ny1' };

async function start({ busy = {}, allDay = {}, mailOn = true, ...opts } = {}) {
  const created = []; const mails = []; const alerts = []; const calls = [];
  const app = createApp({
    now: () => NOW,
    teamMember: async (name) => { if (!IDS[name]) throw new Error('unknown ' + name); return IDS[name]; },
    calendar: async (from, to, o) => { calls.push(o.teamMemberId); return { busy: busy[o.teamMemberId] || [], allDayEvents: allDay[o.teamMemberId] || [] }; },
    createRequest: async (b) => { created.push(b); return { requestId: Buffer.from('gid://Jobber/Request/4242').toString('base64'), noteAdded: true, scheduled: true, itemsAdded: true }; },
    mail: async (m) => { mails.push(m); return true; },
    mailReady: () => mailOn,
    alert: async (subject, details) => { alerts.push({ subject, details }); return 1; },
    ...opts,
  });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path) => fetch(base + path);
  return { server, post, get, created, mails, alerts, calls };
}
const body = (over = {}) => ({
  type: 'virtual', start: at('2026-12-08', '10:00'), firstName: 'Pat', lastName: 'Example', email: 'pat@example.com', phone: '914-555-0100',
  address: { street1: '1 Main St', city: 'Darien', state: 'CT', zip: '06820' },
  answers: { radonLevel: '12', yearBuilt: '1973', basement: 'Finished', hoa: 'No', details: 'Line one\nline two' }, ...over,
});
const labels = (days, date) => days.find((d) => d.date === date).slots.map((s) => s.label);

test('times: weekdays 8:00 to 4:30 on the half hour, 30 minutes long, never today', async () => {
  const s = await start();
  const j = await (await s.get('/api/estimate/availability?region=CT&type=inperson')).json();
  assert.equal(j.durationMinutes, 30);
  assert.deepEqual(labels(j.days, '2026-12-05'), []);                    // today (a Saturday)
  assert.deepEqual(labels(j.days, '2026-12-06'), []);                    // Sunday
  const mon = labels(j.days, '2026-12-07');
  assert.equal(mon[0], '8:00 AM'); assert.equal(mon[mon.length - 1], '4:30 PM'); assert.equal(mon.length, 18);
  assert.deepEqual(labels(j.days, '2026-12-25'), []);
  assert.deepEqual(s.calls, ['ct1']);                                    // in person: only that state's estimator
  s.server.close();
});

test('never today, even on a weekday morning', async () => {
  const monday = Date.parse('2026-12-07T12:00:00Z');                     // Monday 7:00 AM Eastern
  const s = await start({ now: () => monday });
  const j = await (await s.get('/api/estimate/availability?region=NY&type=inperson')).json();
  assert.deepEqual(labels(j.days, '2026-12-07'), []);
  assert.equal(labels(j.days, '2026-12-08')[0], '8:00 AM');
  s.server.close();
});

test('a 30-minute gap is kept around what is already on the calendar', async () => {
  const busy = { ct1: [{ start: Date.parse(at('2026-12-08', '10:00')), end: Date.parse(at('2026-12-08', '11:00')) }] };
  const s = await start({ busy });
  const j = await (await s.get('/api/estimate/availability?region=CT&type=inperson')).json();
  const tue = labels(j.days, '2026-12-08');
  assert.ok(tue.includes('9:00 AM')); assert.ok(!tue.includes('9:30 AM')); assert.ok(!tue.includes('11:00 AM')); assert.ok(tue.includes('11:30 AM'));
  s.server.close();
});

test('virtual: offered when either estimator is free; goes to the state\'s own estimator when both are', async () => {
  const slot = Date.parse(at('2026-12-08', '10:00'));
  const busy = { ct1: [{ start: slot, end: slot + 30 * 60000 }] };          // the CT estimator is busy at 10:00
  const s = await start({ busy });
  const j = await (await s.get('/api/estimate/availability?region=CT&type=virtual')).json();
  assert.ok(labels(j.days, '2026-12-08').includes('10:00 AM'));          // still offered: the NY estimator is free
  assert.deepEqual(candidates('CT', 'virtual'), ['Casey Tester', 'Nat Yorker']);
  assert.deepEqual(candidates('NY', 'inperson'), ['Nat Yorker']);
  let r = await s.post('/api/estimate/book', body());                    // CT home, 10:00
  assert.equal(r.status, 200);
  assert.equal(s.created[0].assignId, 'ny1');
  r = await s.post('/api/estimate/book', body({ start: at('2026-12-08', '13:00'), email: 'two@example.com' }));
  assert.equal(r.status, 200);
  assert.equal(s.created[1].assignId, 'ct1');
  s.server.close();
});

test('a virtual booking is titled VIRTUAL in Jobber and both emails say so', async () => {
  const s = await start();
  const r = await s.post('/api/estimate/book', body());
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual({ ok: j.ok, type: j.type, day: j.day, time: j.time, emailed: j.emailed }, { ok: true, type: 'virtual', day: 'Tuesday, December 8, 2026', time: '10:00 AM', emailed: true });
  const c = s.created[0];
  assert.equal(c.title, 'VIRTUAL estimate - Pat Example');
  assert.match(c.instructions, /^VIRTUAL ESTIMATE: video call/);
  assert.match(c.instructions, /Radon levels: 12/);
  assert.match(c.instructions, /Other details: Line one \/ line two/);
  assert.equal(c.lineItems[0].name, 'Free Virtual Radon Estimate');
  assert.equal(c.appointment.start, at('2026-12-08', '10:00'));
  assert.equal(Date.parse(c.appointment.end) - Date.parse(c.appointment.start), 30 * 60000);
  assert.equal(s.mails.length, 2);
  const [staff, cust] = s.mails;
  assert.deepEqual(staff.to, ['office@example.com', 'second@example.com']);
  assert.equal(staff.subject, 'VIRTUAL estimate: Pat Example, Tue Dec 8 at 10:00 AM (Casey Tester)');
  assert.match(staff.text, /Do not drive to the house/);
  assert.match(staff.text, /https:\/\/secure\.getjobber\.com\/requests\/4242/);
  assert.equal(staff.replyTo, 'pat@example.com');
  assert.deepEqual(cust.to, ['pat@example.com']);
  assert.equal(cust.subject, 'Your virtual radon estimate: Tuesday, December 8, 2026 at 10:00 AM');
  assert.match(cust.text, /no one will come to your home/);
  assert.match(cust.text, /FaceTime at 914-555-0100/);
  assert.doesNotMatch(cust.text, /on the way/);
  assert.equal(s.alerts.length, 0);
  s.server.close();
});

test('an in-person booking says in-person and gives the address, with nothing about video', async () => {
  const s = await start();
  const r = await s.post('/api/estimate/book', body({ type: 'inperson', address: { street1: '9 Oak Rd', city: 'Rye', state: 'NY', zip: '10580' } }));
  assert.equal(r.status, 200);
  assert.equal(s.created[0].title, 'In-person estimate - Pat Example');
  assert.equal(s.created[0].assignId, 'ny1');
  assert.equal(s.created[0].lineItems[0].name, 'Free In-Person Radon Estimate');
  assert.match(s.mails[0].subject, /^IN-PERSON estimate: Pat Example/);
  assert.match(s.mails[1].subject, /^Your radon estimate at home/);
  assert.match(s.mails[1].text, /come to 9 Oak Rd, Rye, NY 10580/);
  assert.doesNotMatch(s.mails[1].text, /FaceTime|video/i);
  s.server.close();
});

test('the same time cannot be booked twice, and a taken time is refused', async () => {
  const s = await start();
  assert.equal((await s.post('/api/estimate/book', body({ type: 'inperson' }))).status, 200);
  const again = await s.post('/api/estimate/book', body({ type: 'inperson', email: 'other@example.com' }));
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'slot_taken');
  const near = await s.post('/api/estimate/book', body({ type: 'inperson', start: at('2026-12-08', '10:30'), email: 'third@example.com' }));
  assert.equal(near.status, 409);                                        // inside the 30-minute gap
  assert.equal(s.created.length, 1);
  const today = await s.post('/api/estimate/book', body({ start: at('2026-12-05', '14:00') }));
  assert.equal(today.status, 409);
  s.server.close();
});

test('missing details are named and nothing is created', async () => {
  const s = await start();
  const r = await s.post('/api/estimate/book', body({ email: 'nope', answers: {}, address: { street1: '1 Main St', city: 'Boston', state: 'MA', zip: '02108' } }));
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.deepEqual(j.missing, ['a valid email address', 'state (CT or NY)', 'your radon levels']);
  assert.equal(s.created.length, 0);
  assert.equal(readBooking(body({ type: 'something' })).missing[0], 'the type of estimate');
  s.server.close();
});

test('a bot that fills in the hidden field gets a thank-you and nothing happens', async () => {
  const s = await start();
  const r = await s.post('/api/estimate/book', body({ company_website: 'http://spam.example' }));
  assert.equal(r.status, 200);
  assert.equal(s.created.length, 0); assert.equal(s.mails.length, 0);
  s.server.close();
});

test('Jobber refusing the booking: the customer is told to call and a person is alerted', async () => {
  const s = await start({ createRequest: async () => { throw new Error('Jobber is down'); } });
  const r = await s.post('/api/estimate/book', body());
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /call \(914\) 600-8044/);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].subject, /could NOT be saved/);
  assert.match(s.alerts[0].details, /Pat Example/);
  assert.equal(s.mails.length, 0);
  s.server.close();
});

test('before the sending address is set up: no customer email, the office notice goes out as an alert', async () => {
  const s = await start({ mailOn: false });
  const r = await s.post('/api/estimate/book', body());
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.emailed, false);
  assert.equal(s.mails.length, 0);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].subject, /^VIRTUAL estimate: Pat Example/);
  s.server.close();
});

test('Jobber took the request but not the time: booked, and the office is told to schedule it by hand', async () => {
  const s = await start({ createRequest: async () => ({ requestId: 'x', noteAdded: true, scheduled: false, scheduleError: 'nope', itemsAdded: false }) });
  const r = await s.post('/api/estimate/book', body());
  assert.equal(r.status, 200);
  assert.match(s.mails[0].text, /NOT the time/);
  assert.equal(s.alerts.length, 1);
  s.server.close();
});

test('not set up yet: availability and booking both say so', async () => {
  const keep = process.env.ESTIMATOR_NY_NAME; delete process.env.ESTIMATOR_NY_NAME;
  const s = await start();
  assert.equal((await s.get('/api/estimate/availability?region=CT&type=virtual')).status, 503);
  assert.equal((await s.post('/api/estimate/book', body())).status, 503);
  process.env.ESTIMATOR_NY_NAME = keep;
  s.server.close();
});

test('small pieces', () => {
  assert.equal(requestUrl(Buffer.from('gid://Jobber/Request/36822737').toString('base64')), 'https://secure.getjobber.com/requests/36822737');
  assert.equal(requestUrl('not base64 !!'), '');
  const c = customerEmail(readBooking(body({ type: 'inperson' })).booking, { day: 'Tuesday, December 8, 2026', time: '10:00 AM' });
  assert.match(c.text, /^Hi Pat,/);
});

test('attachments: forwarded to the office, named in Jobber, acknowledged to the customer', async () => {
  const s = await start();
  const pdf = Buffer.from('%PDF-1.4 pretend report').toString('base64');
  const jpg = 'data:image/jpeg;base64,' + Buffer.from('pretend photo').toString('base64');
  const r = await s.post('/api/estimate/book', body({ files: [{ name: 'Radon Report (2026).pdf', data: pdf }, { name: '../../etc/photo one.JPG', data: jpg }] }));
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.files, 2);
  const [staff, cust] = s.mails;
  assert.deepEqual(staff.attachments.map((a) => a.filename), ['Radon Report (2026).pdf', '_.._etc_photo one.JPG']);
  assert.equal(staff.attachments[0].content, pdf);
  assert.equal(Buffer.from(staff.attachments[1].content, 'base64').toString(), 'pretend photo');
  assert.match(staff.text, /Attached to this email by the customer: 2 files \(Radon Report \(2026\)\.pdf, /);
  assert.equal(cust.attachments, undefined);
  assert.match(cust.text, /We received the 2 files you attached\./);
  assert.doesNotMatch(cust.text, /reply to this email and attach it/);
  assert.match(s.created[0].instructions, /Customer attached 2 files \(Radon Report \(2026\)\.pdf/);
  s.server.close();
});

test('attachments: wrong type, too big, too many or broken are refused by name and nothing is booked', async () => {
  const s = await start();
  const ok = Buffer.from('x').toString('base64');
  let r = await s.post('/api/estimate/book', body({ files: [{ name: 'virus.exe', data: ok }] }));
  assert.equal(r.status, 400); assert.match((await r.json()).error, /"virus\.exe" as a PDF, JPG, PNG, HEIC or WEBP file/);
  r = await s.post('/api/estimate/book', body({ files: [{ name: 'big.pdf', data: 'A'.repeat(12 * 1024 * 1024) }] }));
  assert.equal(r.status, 400); assert.match((await r.json()).error, /"big\.pdf" smaller than 8 MB/);
  r = await s.post('/api/estimate/book', body({ files: [1, 2, 3, 4].map((n) => ({ name: `r${n}.pdf`, data: ok })) }));
  assert.equal(r.status, 400); assert.match((await r.json()).error, /no more than 3 attachments/);
  r = await s.post('/api/estimate/book', body({ files: [{ name: 'r.pdf', data: 'not base64 !!' }] }));
  assert.equal(r.status, 400);
  assert.equal(s.created.length, 0);
  s.server.close();
});

test('attachments when the office email cannot be sent: the alert says the files were not forwarded', async () => {
  const s = await start({ mail: async (m) => !m.attachments });          // the office notice fails, the customer one goes
  const r = await s.post('/api/estimate/book', body({ files: [{ name: 'r.pdf', data: Buffer.from('x').toString('base64') }] }));
  assert.equal(r.status, 200);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].details, /could NOT be forwarded/);
  s.server.close();
});
