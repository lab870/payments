/**
 * Everything this server asks of Lance Dorfi's Jobber account:
 *
 *   readCalendar()         what is already on the tester's calendar, so the website only offers free times
 *   createJobberRequest()  after a customer has paid: find or create the client and the property,
 *                          create a Request with the test as a line item and its appointment scheduled
 *                          and assigned to the tester (so it shows on the Jobber calendar), and add a
 *                          note with the full booking details
 *
 * Jobber's API is GraphQL. The field names below were checked against the live
 * account's API (version 2026-05-12) on 5 Dec 2026. Jobber revises its API by
 * dated version: if a field is ever rejected, the error message names it, the
 * booking is retried automatically, and an alert with every detail goes out.
 */
const { getJobberAccessToken } = require('./jobber-auth');

const API_URL = 'https://api.getjobber.com/api/graphql';
const API_VERSION = () => process.env.JOBBER_API_VERSION || '2026-05-12';
const TZ = () => process.env.BOOKING_TIMEZONE || 'America/New_York';

async function gql(query, variables, { fetchImpl = fetch } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getJobberAccessToken({ fetchImpl, force: attempt > 0 });
    const resp = await fetchImpl(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-JOBBER-GRAPHQL-VERSION': API_VERSION() },
      body: JSON.stringify({ query, variables }),
    });
    if (resp.status === 401 && attempt === 0) continue;            // expired token: sign in again once
    const text = await resp.text();
    let data; try { data = JSON.parse(text); } catch (e) { throw new Error(`Jobber replied ${resp.status}: ${text.slice(0, 300)}`); }
    if (!resp.ok || data.errors) throw new Error(`Jobber error (${resp.status}): ${JSON.stringify(data.errors || data).slice(0, 400)}`);
    return data.data;
  }
  throw new Error('Jobber rejected the access token twice');
}
const firstUserError = (payload) => (payload && payload.userErrors && payload.userErrors.length ? payload.userErrors.map((e) => `${e.message}${e.path ? ` (${[].concat(e.path).join('.')})` : ''}`).join('; ') : null);

// ------------------------------------------------------------------ the tester
let cachedTeamMember = null;
async function teamMemberId(opts) {
  if (process.env.JOBBER_TEAM_MEMBER_ID) return process.env.JOBBER_TEAM_MEMBER_ID;
  if (cachedTeamMember) return cachedTeamMember;
  const want = String(process.env.JOBBER_TEAM_MEMBER_NAME || '').trim().toLowerCase();
  if (!want) throw new Error('JOBBER_TEAM_MEMBER_NAME is not set (the Jobber team member whose calendar is used)');
  const data = await gql('query Team { users(first: 100) { nodes { id name { full } } } }', {}, opts);
  const hit = (data.users.nodes || []).find((u) => String(u.name && u.name.full).trim().toLowerCase() === want);
  if (!hit) throw new Error(`No Jobber team member is called "${want}" (set JOBBER_TEAM_MEMBER_NAME)`);
  cachedTeamMember = hit.id;
  return cachedTeamMember;
}

// Any team member by their full name in Jobber (the estimators). Looked up once and remembered.
const membersByName = new Map();
async function teamMemberIdByName(name, opts) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) throw new Error('No team member name was given');
  if (membersByName.has(want)) return membersByName.get(want);
  const data = await gql('query Team { users(first: 100) { nodes { id name { full } } } }', {}, opts);
  const hit = (data.users.nodes || []).find((u) => String(u.name && u.name.full).trim().toLowerCase() === want);
  if (!hit) throw new Error(`No Jobber team member is called "${want}"`);
  membersByName.set(want, hit.id);
  return hit.id;
}

// ------------------------------------------------------------------ reading the calendar
const CALENDAR = `query Calendar($filter: ScheduledItemsFilterAttributes!, $after: String) {
  scheduledItems(first: 100, after: $after, filter: $filter) {
    nodes {
      __typename startAt endAt allDay duration
      ... on Assessment { property { address { postalCode } } }
      ... on Visit { property { address { postalCode } } }
      ... on Task { property { address { postalCode } } }
      ... on Event { property { address { postalCode } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
/**
 * Returns { busy: [{ start, end }] in milliseconds, allDayEvents: [ISO start], located: [{ start, zip }] } for the
 * tester between two instants. "located" is everything that has a property address, timed or not: it says where
 * the tester is due that day.
 * Timed visits, assessments, tasks and events all count as busy. An all-day EVENT takes the whole day out;
 * other all-day items (an "anytime" visit, a reminder) do not block appointment times.
 */
async function readCalendar(fromIso, toIso, opts = {}) {
  const id = opts.teamMemberId || await teamMemberId(opts);   // opts.teamMemberId: someone other than the tester
  const busy = []; const allDayEvents = []; const located = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const data = await gql(CALENDAR, { filter: { assignedTo: [id], occursWithin: { startAt: fromIso, endAt: toIso } }, after }, opts);
    const conn = data.scheduledItems || {};
    for (const n of conn.nodes || []) {
      if (!n.startAt) continue;
      const start = new Date(n.startAt).getTime();
      if (Number.isNaN(start)) continue;
      const zip = n.property && n.property.address && n.property.address.postalCode;
      if (zip) located.push({ start, zip: String(zip).trim().slice(0, 5) });
      if (n.allDay) { if (n.__typename === 'Event') allDayEvents.push(n.startAt); continue; }
      let end = n.endAt ? new Date(n.endAt).getTime() : NaN;
      if (Number.isNaN(end) || end <= start) end = start + (n.duration > 0 ? n.duration * 1000 : 60 * 60 * 1000);
      busy.push({ start, end });
    }
    if (!conn.pageInfo || !conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { busy, allDayEvents, located };
}

// ------------------------------------------------------------------ clients and properties
const same = (a, b) => String(a || '').trim().toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ') === String(b || '').trim().toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ');
const addressInput = (a) => ({ street1: a.street1 || '', ...(a.street2 ? { street2: a.street2 } : {}), city: a.city || '', province: a.state || '', postalCode: a.zip || '', country: 'United States' });

async function findClientByEmail(email, opts) {
  if (!email) return null;
  try {
    const data = await gql('query FindClient($term: String!) { clients(searchTerm: $term, first: 5) { nodes { id emails { address } clientProperties(first: 50) { nodes { id address { street1 postalCode } } } } } }', { term: email }, opts);
    return (data.clients.nodes || []).find((c) => (c.emails || []).some((e) => String(e.address).toLowerCase() === email.toLowerCase())) || null;
  } catch (e) { return null; }           // search is a nicety; fall through to creating the client
}

async function createClient(b, opts) {
  const input = {
    firstName: b.firstName || b.name || 'Online', lastName: b.lastName || (b.firstName ? '' : 'Booking'),
    ...(b.email ? { emails: [{ description: 'MAIN', primary: true, address: b.email }] } : {}),
    ...(b.phone ? { phones: [{ description: 'MAIN', primary: true, number: b.phone }] } : {}),
    ...(b.address && b.address.street1 ? { properties: [{ address: addressInput(b.address) }] } : {}),
  };
  const data = await gql('mutation CreateClient($input: ClientCreateInput!) { clientCreate(input: $input) { client { id clientProperties(first: 5) { nodes { id } } } userErrors { message path } } }', { input }, opts);
  const err = firstUserError(data.clientCreate);
  if (err || !data.clientCreate.client) throw new Error(`Jobber would not create the client: ${err || 'no client returned'}`);
  const c = data.clientCreate.client;
  return { clientId: c.id, propertyId: ((c.clientProperties && c.clientProperties.nodes) || [])[0] ? c.clientProperties.nodes[0].id : null };
}

async function createProperty(clientId, address, opts) {
  const data = await gql('mutation AddProperty($clientId: EncodedId!, $input: PropertyCreateInput!) { propertyCreate(clientId: $clientId, input: $input) { properties { id } userErrors { message path } } }', { clientId, input: { properties: [{ address: addressInput(address) }] } }, opts);
  const err = firstUserError(data.propertyCreate);
  const list = data.propertyCreate.properties || [];
  if (err || !list.length) throw new Error(`Jobber would not add the property: ${err || 'no property returned'}`);
  return list[list.length - 1].id;
}

// The client to book under and the property to visit. A returning customer (same email) is reused, and so is
// a property of theirs at the same street and ZIP. The property is optional: if Jobber refuses it, the booking
// still goes in and the address is in the request's note.
async function clientAndProperty(b, opts) {
  const existing = await findClientByEmail(b.email, opts);
  if (!existing) return createClient(b, opts);
  let propertyId = null;
  if (b.address && b.address.street1) {
    const match = ((existing.clientProperties && existing.clientProperties.nodes) || []).find((p) => p.address && same(p.address.street1, b.address.street1) && same(p.address.postalCode, b.address.zip));
    if (match) propertyId = match.id;
    else { try { propertyId = await createProperty(existing.id, b.address, opts); } catch (e) { propertyId = null; } }
  }
  return { clientId: existing.id, propertyId };
}

// ------------------------------------------------------------------ the request
// Jobber wants a calendar time as separate date, time and timezone parts.
function jobberDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}`, timezone: TZ() };
}

const CREATE_REQUEST = 'mutation CreateRequest($input: RequestCreateInput!) { requestCreate(input: $input) { request { id } userErrors { message path } } }';
async function requestCreate(input, opts) {
  const data = await gql(CREATE_REQUEST, { input }, opts);
  const err = firstUserError(data.requestCreate);
  if (err || !data.requestCreate.request) throw new Error(`Jobber would not create the request: ${err || 'no request returned'}`);
  return data.requestCreate.request.id;
}

/**
 * booking: { label, name, firstName, lastName, email, phone, address: { street1, street2, city, state, zip },
 *            title (optional, replaces "<label> (paid online)"), assignId (optional, instead of the tester),
 *            instructions (optional, what shows on the calendar item; defaults to the summary),
 *            summary, lineItems: [{ name, description, quantity, unitPrice }], appointment: { start, end } | null }
 * Returns { requestId, noteAdded, scheduled, scheduleError, itemsAdded }. Throws only if no request could be created at all.
 *
 * The fullest version is tried first (line items + scheduled appointment assigned to the tester). If Jobber refuses
 * a part of it, the booking is still created with what Jobber does accept, and the caller is told what is missing so
 * a person can be alerted: a paying customer must never end up with nothing in Jobber.
 */
async function createJobberRequest(booking, opts = {}) {
  const { clientId, propertyId } = await clientAndProperty(booking, opts);
  const title = String(booking.title || `${booking.label} (paid online)`).slice(0, 250);
  const base = { clientId, title, ...(propertyId ? { propertyId } : {}) };
  const lineItems = (booking.lineItems || []).map((li) => ({ name: li.name, description: li.description || '', quantity: li.quantity || 1, unitPrice: li.unitPrice, saveToProductsAndServices: false }));
  const startAt = booking.appointment && jobberDateTime(booking.appointment.start);
  const endAt = booking.appointment && jobberDateTime(booking.appointment.end);
  let assessment = null; let scheduleError = '';
  if (startAt && endAt) {
    let assign = [];
    try { assign = [booking.assignId || await teamMemberId(opts)]; } catch (e) { scheduleError = e && e.message; }
    assessment = { instructions: String(booking.instructions || booking.summary || '').slice(0, 2000), schedule: { startAt, endAt, ...(assign.length ? { teamMemberIdsToAssign: assign } : {}) } };
  }
  const attempts = [];
  if (assessment && lineItems.length) attempts.push({ input: { ...base, lineItems, assessment }, scheduled: true, itemsAdded: true });
  if (assessment) attempts.push({ input: { ...base, assessment }, scheduled: true, itemsAdded: false });
  if (lineItems.length) attempts.push({ input: { ...base, lineItems }, scheduled: false, itemsAdded: true });
  attempts.push({ input: { clientId, title }, scheduled: false, itemsAdded: false });
  let requestId; let used; let lastError;
  for (const a of attempts) {
    try { requestId = await requestCreate(a.input, opts); used = a; break; } catch (e) { lastError = e; if (a.scheduled && !scheduleError) scheduleError = e && e.message; }
  }
  if (!requestId) throw lastError || new Error('Jobber would not create the request');
  let noteAdded = false;
  try {
    const note = await gql('mutation AddNote($requestId: EncodedId!, $input: RequestCreateNoteInput!) { requestCreateNote(requestId: $requestId, input: $input) { requestNote { id } userErrors { message path } } }', { requestId, input: { message: booking.summary } }, opts);
    noteAdded = !firstUserError(note.requestCreateNote);
  } catch (e) { noteAdded = false; }
  return { requestId, noteAdded, scheduled: used.scheduled, scheduleError: used.scheduled ? '' : scheduleError, itemsAdded: used.itemsAdded };
}

module.exports = { createJobberRequest, readCalendar, jobberDateTime, teamMemberId, teamMemberIdByName, _reset: () => { cachedTeamMember = null; membersByName.clear(); } };
