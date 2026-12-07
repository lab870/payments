# Online booking payment server

Runs the single booking form on lancedorfi.com. It reads the tester's Jobber calendar to offer free appointment times, takes payment (through The Lab's Stripe account), and only after the payment succeeds creates the client, property and request in Lance Dorfi's Jobber account, scheduled on the Jobber calendar at the time the customer picked and assigned to the tester. Nothing unpaid ever reaches Jobber.

## What it guarantees

A customer who pays is never silently lost. If Jobber cannot be reached after a payment:

1. every booking detail stays saved on the Stripe payment (open the payment in Stripe and look at "Metadata");
2. Stripe automatically re-sends the booking, with growing pauses, for up to three days, and it goes into Jobber as soon as Jobber accepts it (it is never created twice);
3. a person is alerted with the customer's name, phone, email, address and what they bought, so the visit can be booked by hand in the meantime.

## Going live: checklist

1. **Hosting.** Run this on an always-on plan. On Render that means a paid instance (the free tier sleeps after 15 minutes, which makes the first customer wait up to a minute and can make Stripe's call time out).
2. **Stripe keys.** In the hosting dashboard set `THE_LAB_STRIPE_SECRET_KEY` to The Lab's live secret key (`sk_live_...`). In the website's `site-config.js` set `stripePublishableKey` to the matching live publishable key (`pk_live_...`), then rebuild the site.
3. **Stripe webhook.** In Stripe (live mode) go to Developers > Webhooks > Add endpoint. URL: `https://<this server>/api/webhook`. Event: `payment_intent.succeeded`. Copy the signing secret into `THE_LAB_STRIPE_WEBHOOK_SECRET`.
4. **Jobber.** In the Jobber Developer Center the app is "Lance Dorfi Website Booking" (scopes: clients read/write, requests read/write, scheduled items read/write, users read; refresh token rotation OFF; callback URL `https://<this server>/api/jobber/callback`). Save `JOBBER_CLIENT_ID` and `JOBBER_CLIENT_SECRET` on the server, then open `https://<this server>/api/jobber/connect` in a browser while logged in to Jobber as an admin and press Allow Access. The page that follows shows the refresh token once: save it as `JOBBER_REFRESH_TOKEN`. Until all three are saved the website shows no appointment times and asks customers to call. **Do not use "Test in GraphiQL" in the Jobber Developer Center for this app once it is live:** it authorizes the app again, which cancels the refresh token the server is using. If that happens (the log says "The provided refresh token is not valid"), remove `JOBBER_REFRESH_TOKEN`, let the server restart, and repeat the connect step.
5. **Appointment rules.** Defaults: Monday to Friday, starts every 30 minutes from 9:00 AM to 4:00 PM Eastern, 60 minutes each, at least 24 hours' notice, up to 60 days ahead, never on `BOOKING_BLOCKED_DATES`, never overlapping anything timed on the tester's Jobber calendar (with 30 minutes of travel time kept free either side), and never on a day with an all-day Event on it. Days are also grouped by area: once something with an address is on the tester's calendar for a day, that day is only offered to customers in the same or a neighbouring area. The areas and which ones count as neighbours are in `zones.js`. The tester is the Jobber team member named in `JOBBER_TEAM_MEMBER_NAME` (required: their full name exactly as it appears in Jobber). All of these are settings in `env.example.txt`.
6. **Alerts.** Set `ALERT_WEBHOOK_URL` (Slack, Zapier or Make) and/or `RESEND_API_KEY` + `ALERT_EMAIL_TO`. Without one of these nobody is told when a booking fails to reach Jobber.
7. **Allowed websites.** `ALLOWED_ORIGINS` defaults to `https://lancedorfi.com,https://www.lancedorfi.com`. Add the staging address while testing.
8. **One real test.** Book and pay for an air test with a real card, confirm the client, property and request appear in Jobber with the line item and a details note and that the appointment shows on the Jobber calendar at the right time, assigned to the tester, then refund the payment in Stripe and delete the request in Jobber. The field names in `jobber.js` were checked against the live account's API on 5 Dec 2026, but a real booking is the only full proof. If Jobber rejects a field, the alert message quotes Jobber's exact error.

All settings are listed in `env.example.txt`.

## Re-sending a paid booking to Jobber by hand

Set `ADMIN_TOKEN` to a long random string, then:

```
curl -X POST https://<this server>/api/admin/retry \
  -H "Content-Type: application/json" -H "x-admin-token: <ADMIN_TOKEN>" \
  -d '{"paymentIntentId":"pi_..."}'
```

## Free estimates (no payment)

`estimates.js` adds the estimate booking form's two endpoints. The customer picks in-person or virtual on the website; the booking goes into Jobber titled with the type ("VIRTUAL estimate - Name"), on the calendar of the estimator for that state, and the office and the customer each get an email written for that type. Jobber's own form cannot do either.

- Set `ESTIMATOR_CT_NAME` and `ESTIMATOR_NY_NAME` on the server (full names as in Jobber). Until both are set, the website says online scheduling is not connected.
- Customer confirmations need `BOOKING_EMAIL_FROM`, an address on a domain verified in Resend. Until it is set, the office notice still goes out through the alert channel and the website shows the confirmation on screen.
- `ESTIMATE_NOTIFY_TO` is who in the office is told about each new estimate.
- Times offered mirror the old Jobber forms: weekdays, every 30 minutes from 8:00 to 4:30, 30 minutes long, a 30-minute gap around anything else on that person's calendar, never today. See `env.example.txt` to change them.

## Prices

Prices are set in `TEST_PRICES` at the top of `server.js` (the amount charged) and in `TESTS` in the website's `OneFormBooking.jsx` (the amount shown). Change both together.

## Tests

`npm install && npm test` runs the booking flow against a pretend Stripe and Jobber: correct prices, which appointment times are offered, a time being held while a customer pays, exactly what is sent to Jobber, automatic retry and alert when Jobber is down, and refusal of forged or malformed requests.
