/**
 * Works out which appointment times can be offered on the website.
 *
 * The rules (all changeable with environment variables, see env.example.txt):
 *   - weekdays only, first start 9:00 AM, last start 4:00 PM, a start every 30 minutes
 *   - each appointment lasts 60 minutes
 *   - nothing sooner than 24 hours from now, nothing more than 60 days out
 *   - never on a blocked date (holidays)
 *   - never overlapping something already on the tester's Jobber calendar, and with 30 minutes of travel time
 *     kept free either side of it
 *   - never on a day when the tester is already booked somewhere too far from the customer (see zones.js)
 *   - never a time another customer is in the middle of paying for (held for 20 minutes)
 *
 * Everything here is plain arithmetic on times, so it can be tested without Jobber.
 */
const { areasCompatible } = require('./zones');
const TZ = () => process.env.BOOKING_TIMEZONE || 'America/New_York';
const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const hm = (v, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '')); return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : d; };

function rules() {
  return {
    timezone: TZ(),
    weekdays: String(process.env.BOOKING_DAYS || '1,2,3,4,5').split(',').map((s) => parseInt(s, 10)).filter((n) => n >= 0 && n <= 6),
    firstStart: hm(process.env.BOOKING_FIRST_START, 9 * 60),
    lastStart: hm(process.env.BOOKING_LAST_START, 16 * 60),
    stepMinutes: Math.max(5, num(process.env.BOOKING_SLOT_MINUTES, 30)),
    durationMinutes: Math.max(15, num(process.env.BOOKING_DURATION_MINUTES, 60)),
    bufferMinutes: Math.max(0, num(process.env.BOOKING_BUFFER_MINUTES, 30)),
    minNoticeHours: Math.max(0, num(process.env.BOOKING_MIN_NOTICE_HOURS, 24)),
    maxDays: Math.min(120, Math.max(1, num(process.env.BOOKING_MAX_DAYS, 60))),
    blockedDates: String(process.env.BOOKING_BLOCKED_DATES || '2026-12-25,2027-01-01').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

// The calendar date, clock time and weekday that an instant has in the booking timezone.
function localParts(instant, tz = TZ()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}`, minutes: parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

// The instant at which a clock time on a calendar date happens in the booking timezone (handles daylight saving).
function zonedToUtc(date, minutes, tz = TZ()) {
  const [y, m, d] = date.split('-').map((s) => parseInt(s, 10));
  const want = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60, 0);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, tz);
    const [py, pm, pd] = p.date.split('-').map((s) => parseInt(s, 10));
    const [ph, pmin, ps] = p.time.split(':').map((s) => parseInt(s, 10));
    const shown = Date.UTC(py, pm - 1, pd, ph, pmin, ps);
    if (shown === want) break;
    guess += want - shown;
  }
  return new Date(guess);
}

const addDays = (date, n) => { const [y, m, d] = date.split('-').map((s) => parseInt(s, 10)); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const timeLabel = (minutes) => { const h = Math.floor(minutes / 60); const m = minutes % 60; return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
function dayLabel(date) {
  const [y, m, d] = date.split('-').map((s) => parseInt(s, 10));
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
}

/**
 * busy: [{ start: ms, end: ms }]  things already on the calendar (and times being paid for right now)
 * blockedDays: ['YYYY-MM-DD']     whole days taken out (an all-day event on the tester's calendar)
 * area: the customer's area       (see zones.js; leave out for no area check)
 * located: [{ date, area }]       where the tester is already due on which days
 * Returns [{ date, label, slots: [{ start: ISO, end: ISO, label: '9:00 AM' }] }] for every day in the window.
 */
function buildDays({ now = Date.now(), busy = [], blockedDays = [], area = null, located = [], r = rules(), days } = {}) {
  const out = [];
  const today = localParts(now, r.timezone).date;
  const earliest = now + r.minNoticeHours * 3600 * 1000;
  const count = Math.min(r.maxDays, days || r.maxDays);
  const pad = r.bufferMinutes * 60 * 1000;
  for (let i = 0; i <= count; i++) {
    const date = addDays(today, i);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const slots = [];
    // The tester is already due somewhere that day: only offer it to customers near all of those places.
    const tooFar = !!area && located.some((l) => l.date === date && !areasCompatible(area, l.area));
    if (!tooFar && r.weekdays.includes(weekday) && !r.blockedDates.includes(date) && !blockedDays.includes(date)) {
      for (let t = r.firstStart; t <= r.lastStart; t += r.stepMinutes) {
        const start = zonedToUtc(date, t, r.timezone).getTime();
        const end = start + r.durationMinutes * 60 * 1000;
        if (start < earliest) continue;
        if (busy.some((b) => start < b.end + pad && end > b.start - pad)) continue;
        slots.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), label: timeLabel(t) });
      }
    }
    out.push({ date, label: dayLabel(date), slots, ...(tooFar ? { otherArea: true } : {}) });
  }
  return out;
}

// Is this exact start time one we would offer right now?
function slotIsOpen(startIso, opts) {
  const want = new Date(startIso).getTime();
  if (Number.isNaN(want)) return null;
  for (const day of buildDays(opts)) for (const s of day.slots) if (new Date(s.start).getTime() === want) return { ...s, dayLabel: day.label, date: day.date };
  return null;
}

module.exports = { rules, buildDays, slotIsOpen, zonedToUtc, localParts, timeLabel, dayLabel, addDays };
