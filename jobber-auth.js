/**
 * Jobber OAuth 2.0 access tokens for Lance Dorfi's Jobber account.
 *
 * Register an app in Jobber's Developer Center to get a client ID/secret, then
 * complete the one-time authorization flow to get a refresh token. Set:
 *   JOBBER_CLIENT_ID, JOBBER_CLIENT_SECRET, JOBBER_REFRESH_TOKEN
 *
 * IMPORTANT: in the Jobber Developer Center, turn "Refresh token rotation" OFF
 * for this app. With rotation on, Jobber replaces the refresh token every time
 * it is used; this server can only remember the new one until it restarts, and
 * after a restart the saved JOBBER_REFRESH_TOKEN no longer works. If Jobber
 * ever does hand back a different refresh token, onRotated() is called so the
 * team can be alerted (see server.js).
 */
let refreshToken = process.env.JOBBER_REFRESH_TOKEN;
let cachedToken = null;
let cachedExpiry = 0;
let inFlight = null;
let onRotated = null;

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return payload.exp ? payload.exp * 1000 : 0;
  } catch (e) { return 0; }
}

async function refresh(fetchImpl) {
  const resp = await fetchImpl('https://api.getjobber.com/api/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.JOBBER_CLIENT_ID || '',
      client_secret: process.env.JOBBER_CLIENT_SECRET || '',
      refresh_token: refreshToken || '',
    }),
  });
  if (!resp.ok) throw new Error(`Jobber sign-in failed (${resp.status}): ${(await resp.text()).slice(0, 300)}`);
  const data = await resp.json();
  if (!data.access_token) throw new Error('Jobber sign-in returned no access token');
  cachedToken = data.access_token;
  // Jobber access tokens last about an hour. Use the stated lifetime if given,
  // else the expiry inside the token, else assume 50 minutes.
  cachedExpiry = data.expires_in ? Date.now() + data.expires_in * 1000 : (jwtExpiryMs(cachedToken) || Date.now() + 50 * 60 * 1000);
  if (data.refresh_token && data.refresh_token !== refreshToken) {
    refreshToken = data.refresh_token;          // keep working until the next restart
    if (onRotated) { try { await onRotated(); } catch (e) { /* alerting must never break a booking */ } }
  }
  return cachedToken;
}

async function getJobberAccessToken({ fetchImpl = fetch, force = false } = {}) {
  if (!force && cachedToken && Date.now() < cachedExpiry - 60_000) return cachedToken;
  if (!inFlight) inFlight = refresh(fetchImpl).finally(() => { inFlight = null; });   // one refresh at a time
  return inFlight;
}

function jobberConfigured() {
  return !!(process.env.JOBBER_CLIENT_ID && process.env.JOBBER_CLIENT_SECRET && process.env.JOBBER_REFRESH_TOKEN);
}

module.exports = { getJobberAccessToken, jobberConfigured, setOnRotated: (fn) => { onRotated = fn; }, _reset: () => { cachedToken = null; cachedExpiry = 0; refreshToken = process.env.JOBBER_REFRESH_TOKEN; } };
