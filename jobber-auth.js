/**
 * Jobber OAuth 2.0 token exchange + refresh.
 *
 * Jobber uses OAuth 2.0 (authorization code flow). Register an app in
 * Jobber's Developer Center to get a client ID/secret, then complete the
 * one-time authorization flow to get a refresh token for Lance Dorfi's
 * Jobber account. Store the refresh token securely (env var / secrets
 * manager) — this module mints short-lived access tokens from it as needed.
 */
const CLIENT_ID = process.env.JOBBER_CLIENT_ID;
const CLIENT_SECRET = process.env.JOBBER_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.JOBBER_REFRESH_TOKEN;

let cachedToken = null;
let cachedExpiry = 0;

async function getJobberAccessToken() {
  if (cachedToken && Date.now() < cachedExpiry - 60_000) {
    return cachedToken;
  }

  const resp = await fetch('https://api.getjobber.com/api/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
    }),
  });

  if (!resp.ok) {
    throw new Error(`Jobber token refresh failed: ${resp.status} ${await resp.text()}`);
  }

  const data = await resp.json();
  cachedToken = data.access_token;
  cachedExpiry = Date.now() + data.expires_in * 1000;
  // Jobber may rotate refresh tokens on each use — if data.refresh_token
  // differs from REFRESH_TOKEN, persist the new one immediately or the
  // next refresh will fail.
  return cachedToken;
}

module.exports = { getJobberAccessToken };
