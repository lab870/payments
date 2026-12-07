/**
 * Sends ordinary emails (booking confirmations) through resend.com.
 *
 *   RESEND_API_KEY       the same key the alerts use
 *   BOOKING_EMAIL_FROM   e.g.  Lance Dorfi <bookings@lancedorfi.com>
 *                        Must be an address on a domain verified in Resend. Until this is set, no confirmation
 *                        email is sent to customers (the website still shows the confirmation on screen).
 *   BOOKING_REPLY_TO     where a customer's reply goes. Defaults to talk@lancedorfi.com.
 */
function mailConfigured() {
  return !!(process.env.RESEND_API_KEY && process.env.BOOKING_EMAIL_FROM);
}

// attachments: [{ filename, content }] where content is the file in base64.
async function sendEmail({ to, subject, text, replyTo, attachments }, { fetchImpl = fetch } = {}) {
  const list = [].concat(to || []).map((s) => String(s).trim()).filter(Boolean);
  if (!mailConfigured() || !list.length) return false;
  const reply = replyTo || process.env.BOOKING_REPLY_TO || 'talk@lancedorfi.com';
  const r = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body: JSON.stringify({ from: process.env.BOOKING_EMAIL_FROM, to: list, subject, text, reply_to: reply, ...(attachments && attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content })) } : {}) }),
  });
  return !!(r && r.ok);
}

module.exports = { sendEmail, mailConfigured };
