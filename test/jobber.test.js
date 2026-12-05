// Checks what this server sends to Jobber, against a pretend Jobber that answers like the real API.
const test = require('node:test');
const assert = require('node:assert');
process.env.JOBBER_TEAM_MEMBER_NAME = 'Sam Tester';
process.env.JOBBER_CLIENT_ID = 'cid'; process.env.JOBBER_CLIENT_SECRET = 'csecret'; process.env.JOBBER_REFRESH_TOKEN = 'rtoken';
const { createJobberRequest, readCalendar, _reset } = require('../jobber');
const auth = require('../jobber-auth');

function fakeJobber({ existingClient = null, refuse = () => null, calendarPages = [[]] } = {}) {
  const sent = []; let page = 0;
  const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data }) });
  const fetchImpl = async (url, init) => {
    if (/oauth\/token/.test(url)) return { ok: true, status: 200, json: async () => ({ access_token: 'access', expires_in: 3600 }) };
    const { query, variables } = JSON.parse(init.body);
    const op = /(query|mutation)\s+(\w+)/.exec(query)[2];
    sent.push({ op, variables, headers: init.headers });
    const no = refuse(op, variables);
    if (no) return reply({ [no.field]: { userErrors: [{ message: no.message, path: ['input'] }] } });
    if (op === 'Team') return reply({ users: { nodes: [{ id: 'U1', name: { full: 'Lance Dorfi' } }, { id: 'U7', name: { full: 'Sam Tester' } }] } });
    if (op === 'FindClient') return reply({ clients: { nodes: existingClient ? [existingClient] : [] } });
    if (op === 'CreateClient') return reply({ clientCreate: { client: { id: 'C9', clientProperties: { nodes: [{ id: 'P9' }] } }, userErrors: [] } });
    if (op === 'AddProperty') return reply({ propertyCreate: { properties: [{ id: 'P-old' }, { id: 'P-new' }], userErrors: [] } });
    if (op === 'CreateRequest') return reply({ requestCreate: { request: { id: 'R1' }, userErrors: [] } });
    if (op === 'AddNote') return reply({ requestCreateNote: { requestNote: { id: 'N1' }, userErrors: [] } });
    if (op === 'Calendar') { const nodes = calendarPages[page] || []; page += 1; return reply({ scheduledItems: { nodes, pageInfo: { hasNextPage: page < calendarPages.length, endCursor: `c${page}` } } }); }
    throw new Error('unexpected operation ' + op);
  };
  return { fetchImpl, sent };
}
const booking = {
  label: 'Certified Radon Air Testing', name: 'Pat Example', firstName: 'Pat', lastName: 'Example', email: 'pat@example.com', phone: '914-555-0100',
  address: { street1: '1 Main St', street2: '', city: 'Bedford', state: 'NY', zip: '10506' }, summary: 'Booked and paid online',
  lineItems: [{ name: 'Certified Radon Air Testing', description: 'desc', quantity: 1, unitPrice: 195 }],
  appointment: { start: '2026-12-08T14:00:00.000Z', end: '2026-12-08T15:00:00.000Z' },
};
const fresh = () => { _reset(); auth._reset(); };

test('new customer: client with property, then a request with the line item and the appointment assigned to the tester', async () => {
  fresh(); const j = fakeJobber();
  const out = await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.deepEqual(out, { requestId: 'R1', noteAdded: true, scheduled: true, scheduleError: '', itemsAdded: true });
  const client = j.sent.find((s) => s.op === 'CreateClient').variables.input;
  assert.equal(client.firstName, 'Pat'); assert.equal(client.emails[0].address, 'pat@example.com'); assert.equal(client.phones[0].number, '914-555-0100');
  assert.deepEqual(client.properties[0].address, { street1: '1 Main St', city: 'Bedford', province: 'NY', postalCode: '10506', country: 'United States' });
  const input = j.sent.find((s) => s.op === 'CreateRequest').variables.input;
  assert.equal(input.clientId, 'C9'); assert.equal(input.propertyId, 'P9');
  assert.equal(input.title, 'Certified Radon Air Testing (paid online)');
  assert.deepEqual(input.lineItems, [{ name: 'Certified Radon Air Testing', description: 'desc', quantity: 1, unitPrice: 195, saveToProductsAndServices: false }]);
  assert.deepEqual(input.assessment.schedule, {
    startAt: { date: '2026-12-08', time: '09:00:00', timezone: 'America/New_York' },
    endAt: { date: '2026-12-08', time: '10:00:00', timezone: 'America/New_York' },
    teamMemberIdsToAssign: ['U7'],
  });
  assert.equal(j.sent.find((s) => s.op === 'AddNote').variables.requestId, 'R1');
  assert.equal(j.sent[0].headers['X-JOBBER-GRAPHQL-VERSION'], '2026-05-12');
  assert.equal(j.sent[0].headers.Authorization, 'Bearer access');
});

test('returning customer at the same address: nothing new is created for the client or the property', async () => {
  fresh(); const j = fakeJobber({ existingClient: { id: 'C1', emails: [{ address: 'PAT@example.com' }], clientProperties: { nodes: [{ id: 'P1', address: { street1: '1 Main St.', postalCode: '10506' } }] } } });
  await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.ok(!j.sent.some((s) => s.op === 'CreateClient' || s.op === 'AddProperty'));
  const input = j.sent.find((s) => s.op === 'CreateRequest').variables.input;
  assert.equal(input.clientId, 'C1'); assert.equal(input.propertyId, 'P1');
});

test('returning customer at a new address: the new property is added to their record', async () => {
  fresh(); const j = fakeJobber({ existingClient: { id: 'C1', emails: [{ address: 'pat@example.com' }], clientProperties: { nodes: [{ id: 'P1', address: { street1: '99 Other Rd', postalCode: '06830' } }] } } });
  await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.equal(j.sent.find((s) => s.op === 'AddProperty').variables.clientId, 'C1');
  assert.equal(j.sent.find((s) => s.op === 'CreateRequest').variables.input.propertyId, 'P-new');
});

test('a search hit with a different email is not treated as the same customer', async () => {
  fresh(); const j = fakeJobber({ existingClient: { id: 'C1', emails: [{ address: 'someone-else@example.com' }], clientProperties: { nodes: [] } } });
  await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.ok(j.sent.some((s) => s.op === 'CreateClient'));
});

test('Jobber refuses the line items: the appointment still goes on the calendar', async () => {
  fresh(); const j = fakeJobber({ refuse: (op, v) => (op === 'CreateRequest' && v.input.lineItems ? { field: 'requestCreate', message: 'Line items are invalid' } : null) });
  const out = await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.equal(out.scheduled, true); assert.equal(out.itemsAdded, false); assert.equal(out.requestId, 'R1');
});

test('Jobber refuses the appointment: the request is still created and the reason is reported', async () => {
  fresh(); const j = fakeJobber({ refuse: (op, v) => (op === 'CreateRequest' && v.input.assessment ? { field: 'requestCreate', message: 'Schedule is invalid' } : null) });
  const out = await createJobberRequest(booking, { fetchImpl: j.fetchImpl });
  assert.equal(out.scheduled, false); assert.equal(out.itemsAdded, true); assert.match(out.scheduleError, /Schedule is invalid/);
});

test('Jobber refuses everything: the error is passed up so the booking is retried and someone is alerted', async () => {
  fresh(); const j = fakeJobber({ refuse: (op) => (op === 'CreateRequest' ? { field: 'requestCreate', message: 'Client is archived' } : null) });
  await assert.rejects(() => createJobberRequest(booking, { fetchImpl: j.fetchImpl }), /Client is archived/);
});

test('mail-in order: a request with the kits and no appointment', async () => {
  fresh(); const j = fakeJobber();
  const out = await createJobberRequest({ ...booking, appointment: null, lineItems: [{ name: 'Certified Mail-in Radon Test', quantity: 3, unitPrice: 75 }] }, { fetchImpl: j.fetchImpl });
  const input = j.sent.find((s) => s.op === 'CreateRequest').variables.input;
  assert.equal(input.assessment, undefined); assert.equal(input.lineItems[0].quantity, 3);
  assert.equal(out.scheduled, false); assert.equal(out.scheduleError, '');
  assert.ok(!j.sent.some((s) => s.op === 'Team'));
});

test('reading the calendar: timed items are busy, an all-day event blocks its day, other all-day items block no times, and addresses are picked up', async () => {
  fresh(); const j = fakeJobber({ calendarPages: [[
    { __typename: 'Assessment', startAt: '2026-12-07T14:30:00Z', endAt: '2026-12-07T15:30:00Z', allDay: false, property: { address: { postalCode: '10576' } } },
    { __typename: 'Visit', startAt: '2026-12-08T15:00:00Z', endAt: null, allDay: false, duration: 5400 },
    { __typename: 'Event', startAt: '2026-12-09T05:00:00Z', endAt: '2026-12-10T04:59:59Z', allDay: true },
    { __typename: 'Visit', startAt: '2026-12-10T05:00:00Z', endAt: '2026-12-11T04:59:59Z', allDay: true, property: { address: { postalCode: '06604-1234' } } },
    { __typename: 'Task', startAt: null, endAt: null, allDay: false },
  ], [
    { __typename: 'Event', startAt: '2026-12-11T18:00:00Z', endAt: '2026-12-11T19:00:00Z', allDay: false },
  ]] });
  const cal = await readCalendar('2026-12-07T00:00:00Z', '2026-12-12T00:00:00Z', { fetchImpl: j.fetchImpl });
  assert.deepEqual(cal.busy, [
    { start: Date.parse('2026-12-07T14:30:00Z'), end: Date.parse('2026-12-07T15:30:00Z') },
    { start: Date.parse('2026-12-08T15:00:00Z'), end: Date.parse('2026-12-08T16:30:00Z') },
    { start: Date.parse('2026-12-11T18:00:00Z'), end: Date.parse('2026-12-11T19:00:00Z') },
  ]);
  assert.deepEqual(cal.allDayEvents, ['2026-12-09T05:00:00Z']);
  // where he is due: the timed assessment in Pound Ridge and the anytime visit in Bridgeport
  assert.deepEqual(cal.located, [{ start: Date.parse('2026-12-07T14:30:00Z'), zip: '10576' }, { start: Date.parse('2026-12-10T05:00:00Z'), zip: '06604' }]);
  const calls = j.sent.filter((s) => s.op === 'Calendar');
  assert.equal(calls.length, 2);                                             // followed the second page
  assert.deepEqual(calls[0].variables.filter, { assignedTo: ['U7'], occursWithin: { startAt: '2026-12-07T00:00:00Z', endAt: '2026-12-12T00:00:00Z' } });
  assert.equal(calls[1].variables.after, 'c1');
});
