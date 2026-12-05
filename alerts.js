/**
 * Tells a person when something needs attention (most importantly: a customer
 * paid but the booking did not reach Jobber). Set at least one of:
 *
 *   ALERT_WEBHOOK_URL   a Slack "incoming webhook", Zapier or Make catch-hook URL.
 *                       Receives JSON: { text, subject, details }.
 *   RESEND_API_KEY + ALERT_EMAIL_TO (+ ALERT_EMAIL_FROM)
 *                       sends an email through resend.com. ALERT_EMAIL_TO may
 *                       be a comma-separated list. ALERT_EMAIL_FROM must be an
 *                       address on a domain verified in Resend.
 *
 * With neither set, alerts only go to the server log, which nobody watches.
 */
function alertsConfigured() {
  return !!(process.env.ALERT_WEBHOOK_URL || (process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_TO));
}

async function sendAlert(subject, details, { fetchImpl = fetch } = {}) {
  const text = `${subject}\n\n${details}`;
  console.error(`[ALERT] ${text}`);
  const jobs = [];
  if (process.env.ALERT_WEBHOOK_URL) {
    jobs.push(fetchImpl(process.env.ALERT_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, subject, details }) }));
  }
  if (process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_TO) {
    jobs.push(fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({ from: process.env.ALERT_EMAIL_FROM || 'Lance Dorfi Bookings <bookings@lancedorfi.com>', to: process.env.ALERT_EMAIL_TO.split(',').map((s) => s.trim()).filter(Boolean), subject, text }),
    }));
  }
  const results = await Promise.allSettled(jobs);
  const delivered = results.filter((r) => r.status === 'fulfilled' && (!r.value || r.value.ok !== false)).length;
  if (jobs.length && !delivered) console.error('[ALERT] could not be delivered on any channel');
  return delivered;
}

module.exports = { sendAlert, alertsConfigured };
