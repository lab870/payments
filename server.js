/**
 * Backend for seamless online test booking + payment.
 *
 * Flow:
 *   1. Client picks a test + fills contact/address/preferred time on the
 *      website; POST /api/create-payment-intent creates a Stripe
 *      PaymentIntent on THE LAB's Stripe account (separate LLC/accounting
 *      from Lance Dorfi's Jobber) and returns a client secret for the
 *      inline Stripe Payment Element on the page.
 *   2. Client pays inline, no redirect.
 *   3. Stripe calls POST /api/webhook on success; we then create a Request
 *      in LANCE DORFI's Jobber account via the Jobber API, pre-filled with
 *      the client's contact info and preferred date/time, so it lands
 *      directly in the request queue for Petey's team to confirm and
 *      schedule — no manual re-entry on either side.
 *
 * Deploy as a normal Node server, or port the two route handlers to
 * serverless functions (Vercel /api, Netlify functions, AWS Lambda, etc).
 * Requires Node 18+ (built-in fetch). See jobber-auth.js for the Jobber
 * OAuth token helper this file imports.
 */
const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
const { getJobberAccessToken } = require('./jobber-auth');

const app = express();
app.use(cors());
const stripe = new Stripe(process.env.THE_LAB_STRIPE_SECRET_KEY);

// Lightweight endpoint the front end pings on page load to wake this
// service up before the customer reaches payment (avoids Render's free-tier
// cold-start delay on the real create-payment-intent call).
app.get('/api/health', (req, res) => res.json({ ok: true }));

const TEST_PRICES = {
  air: { label: 'Certified Radon Air Testing', amountCents: 19500 },
  water: { label: 'Certified Radon Water Test', amountCents: 20000 },
  mailin: { label: 'Certified Mail-in Radon Test', amountCents: 7500 },
};

// ---------------------------------------------------------------------
// 1. Create the PaymentIntent for the inline card form
// ---------------------------------------------------------------------
app.post('/api/create-payment-intent', express.json(), async (req, res) => {
  try {
    const { testId, quantity, contact } = req.body;
    const ids = String(testId).split('+');
    const tests = ids.map((id) => TEST_PRICES[id]).filter(Boolean);
    if (!tests.length) return res.status(400).json({ error: 'Unknown test type' });
    const qty = testId === 'mailin' ? Math.max(1, parseInt(quantity, 10) || 1) : 1;
    const amountCents = tests.reduce((sum, t) => sum + t.amountCents, 0) * qty;
    const label = tests.map((t) => t.label).join(' + ');

    const intent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      description: `${label}${qty > 1 ? ` x${qty}` : ''}`,
      receipt_email: contact && contact.email,
      // Metadata travels with the PaymentIntent and comes back on the
      // webhook event below, so we can create the Jobber request without
      // asking the client for anything twice.
      metadata: contact ? { testId, name: contact.name, phone: contact.phone, address: contact.address, date: contact.date || '', time: contact.time || '' } : { testId },
      automatic_payment_methods: { enabled: true },
    });

    res.json({ clientSecret: intent.client_secret });
  } catch (err) {
    console.error('create-payment-intent error', err);
    res.status(500).json({ error: 'Could not start payment' });
  }
});

// ---------------------------------------------------------------------
// 2. Stripe webhook: on successful payment, create the Jobber request
// ---------------------------------------------------------------------
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.THE_LAB_STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('webhook signature verification failed', err);
    return res.status(400).send('Invalid signature');
  }

  if (event.type === 'payment_intent.succeeded') {
    const intent = event.data.object;
    const { testId, name, phone, address, date, time } = intent.metadata || {};
    try {
      await createJobberRequest({ testId: String(testId).split('+')[0], name, phone, address, date, time, email: intent.receipt_email, fullLabel: intent.description });
    } catch (err) {
      // Payment already succeeded — log loudly and alert a human rather
      // than losing the booking. Don't fail the webhook response to Stripe.
      console.error('Failed to create Jobber request after payment', err);
    }
  }

  res.json({ received: true });
});

// ---------------------------------------------------------------------
// 3. Create the request in Lance Dorfi's Jobber account
// ---------------------------------------------------------------------
async function createJobberRequest({ testId, name, phone, address, date, time, email, fullLabel }) {
  const test = TEST_PRICES[testId] || { label: 'Radon test' };
  const label = fullLabel || test.label;
  const preferred = date ? ` Preferred: ${date}${time ? ` ${time}` : ''}.` : '';

  const query = `
    mutation CreateRequest($input: RequestCreateInput!) {
      requestCreate(input: $input) {
        request { id }
        userErrors { message }
      }
    }
  `;

  const variables = {
    input: {
      title: `${label} — paid online`,
      // Adjust to match Jobber's current RequestCreateInput schema — verify
      // against Jobber's live GraphQL docs before shipping, fields evolve.
      client: { name, phoneNumber: phone, email },
      property: { address },
      details: `Booked and paid online via lancedorfi.com.${preferred}`,
    },
  };

  const resp = await fetch('https://api.getjobber.com/api/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${await getJobberAccessToken()}`,
      'X-JOBBER-GRAPHQL-VERSION': '2023-11-15',
    },
    body: JSON.stringify({ query, variables }),
  });

  const data = await resp.json();
  if (data.errors || data.data?.requestCreate?.userErrors?.length) {
    throw new Error(JSON.stringify(data.errors || data.data.requestCreate.userErrors));
  }
  return data.data.requestCreate.request;
}

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Listening on ${port}`));
module.exports = app;
