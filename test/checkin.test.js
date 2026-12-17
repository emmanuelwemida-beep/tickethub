const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { request, setup, organizer, publishedEvent, buy, paystackWebhook } = require('./helpers');
const { startTestDB, clearTestDB, stopTestDB } = require('./testdb');

let ctx;
before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  ctx = setup();
  ctx.token = await organizer(ctx.app);
  ctx.event = await publishedEvent(ctx.app, ctx.token);
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  await paystackWebhook(ctx.app, order);
  const view = await request(ctx.app).get(`/api/orders/${order.reference}?email=buyer@example.com`);
  ctx.tickets = view.body.order.tickets;
});

const checkIn = (code, token = ctx.token) =>
  request(ctx.app).post(`/api/events/${ctx.event.id}/checkin`).set('authorization', `Bearer ${token}`).send({ code });

test('a ticket gets in once; a second scan says when it was used', async () => {
  const first = await checkIn(ctx.tickets[0].code);
  assert.equal(first.status, 200);
  assert.equal(first.body.ticket.tier, 'Regular');
  assert.equal(first.body.ticket.holder, 'Chidi Okafor');

  const second = await checkIn(ctx.tickets[0].code.toLowerCase());
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, 'already_checked_in');
  assert.equal(second.body.error.details.usedAt, first.body.ticket.usedAt);

  const other = await checkIn(ctx.tickets[1].code);
  assert.equal(other.status, 200);
});

test('unknown codes and other organizers are refused', async () => {
  assert.equal((await checkIn('ZZZZZZZZZZ')).status, 404);
  const stranger = await organizer(ctx.app, 'gatecrash@example.com');
  assert.equal((await checkIn(ctx.tickets[0].code, stranger)).status, 403);
});

test('every ticket has a scannable QR code', async () => {
  const res = await request(ctx.app).get(ctx.tickets[0].qr).buffer(true);
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.deepEqual([...res.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('stats show sales, revenue, seats on hold and check-ins', async () => {
  await buy(ctx.app, ctx.event, 'Regular', 3, 'holder@example.com'); // held, unpaid
  await buy(ctx.app, ctx.event, 'Community', 1, 'free@example.com');
  await checkIn(ctx.tickets[0].code);

  const res = await request(ctx.app).get(`/api/events/${ctx.event.id}/stats`).set('authorization', `Bearer ${ctx.token}`);
  assert.equal(res.status, 200);
  const regular = res.body.tiers.find((t) => t.tier === 'Regular');
  assert.deepEqual(regular, { tier: 'Regular', quantity: 10, sold: 2, held: 3, available: 5, revenue: 3000000 });
  assert.deepEqual(res.body.totals, { sold: 3, revenue: 3000000, checkedIn: 1 });
});
