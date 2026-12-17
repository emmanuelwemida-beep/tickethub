const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { request, setup, organizer, publishedEvent, buy, paystackWebhook, signedWebhook } = require('./helpers');
const { startTestDB, clearTestDB, stopTestDB, atomicUpdates } = require('./testdb');
const { logger } = require('../src/logger');
const { releaseExpiredHolds, retryRefunds } = require('../src/services/orders');
const { createPaystack } = require('../src/services/paystack');
const { Order, Ticket } = require('../src/models');

let ctx;
before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  ctx = setup();
  ctx.token = await organizer(ctx.app);
  ctx.event = await publishedEvent(ctx.app, ctx.token);
});

const available = async (tierName) => {
  const res = await request(ctx.app).get(`/api/events/${ctx.event.id}`);
  return res.body.event.tiers.find((t) => t.name === tierName).available;
};

test('ordering holds the seats and returns a Paystack checkout link', async () => {
  const res = await buy(ctx.app, ctx.event, 'Regular', 3);
  assert.equal(res.status, 201);
  assert.equal(res.body.order.status, 'held');
  assert.equal(res.body.order.amount, 4500000);
  assert.match(res.body.order.checkoutUrl, /^https:\/\/checkout\.paystack\.com\/th_/);
  assert.ok(new Date(res.body.order.holdExpiresAt) > new Date());
  assert.equal(await available('Regular'), 7);
});

test('the link Paystack sends the buyer back to opens their order', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2, 'Chidi+lagos@example.com')).body;
  await paystackWebhook(ctx.app, order);
  const { body } = ctx.api.calls.find((c) => c.url.endsWith('/transaction/initialize'));
  // Paystack adds its own parameters to the link.
  const back = new URL(`${body.callback_url}&trxref=${order.reference}&reference=${order.reference}`);
  const view = await request(ctx.app).get(back.pathname + back.search);
  assert.equal(view.status, 200);
  assert.equal(view.body.order.tickets.length, 2);
});

test('a paid webhook confirms the order and issues one ticket per seat', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  const hook = await paystackWebhook(ctx.app, order);
  assert.equal(hook.body.outcome, 'paid');

  const view = await request(ctx.app).get(`/api/orders/${order.reference}?email=buyer@example.com`);
  assert.equal(view.body.order.status, 'paid');
  assert.equal(view.body.order.tickets.length, 2);
  assert.match(view.body.order.tickets[0].code, /^[A-HJ-NP-Z2-9]{10}$/);

  const wrongEmail = await request(ctx.app).get(`/api/orders/${order.reference}?email=someone@else.com`);
  assert.equal(wrongEmail.status, 404);
});

test('a webhook delivered twice issues the tickets once', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  const raw = await paystackWebhook(ctx.app, order, { id: 999 });
  const again = await paystackWebhook(ctx.app, order, { id: 999 });
  assert.equal(raw.body.outcome, 'paid');
  assert.equal(again.body.outcome, 'duplicate');
  assert.equal(await Ticket.countDocuments(), 2);
});

test('webhooks with a bad signature or the wrong amount issue nothing', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 1)).body;
  const forged = await request(ctx.app).post('/webhooks/paystack').set('x-paystack-signature', 'abc').send('{"event":"charge.success"}');
  assert.equal(forged.status, 401);
  const cheap = await paystackWebhook(ctx.app, order, { amount: 100 });
  assert.equal(cheap.body.outcome, 'amount_mismatch');
  assert.equal(await Ticket.countDocuments(), 0);
});

test('free tickets are issued at once, no payment needed', async () => {
  const res = await buy(ctx.app, ctx.event, 'Community', 2);
  assert.equal(res.status, 201);
  assert.equal(res.body.order.status, 'paid');
  assert.equal(res.body.order.tickets.length, 2);
  assert.equal(ctx.api.calls.length, 0);
});

test('you cannot buy more than are left, or more than the per-order limit', async () => {
  await buy(ctx.app, ctx.event, 'Regular', 4);
  await buy(ctx.app, ctx.event, 'Regular', 4);
  const tooMany = await buy(ctx.app, ctx.event, 'Regular', 3);
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.code, 'sold_out');
  assert.equal(tooMany.body.error.details.available, 2);
  assert.match(tooMany.body.error.message, /Only 2 Regular tickets are left/);

  const overLimit = await buy(ctx.app, ctx.event, 'Regular', 5);
  assert.equal(overLimit.status, 422);
  assert.equal(overLimit.body.error.code, 'too_many');
});

test('100 buyers at once for 10 seats: exactly 10 get one', async (t) => {
  if (!(await atomicUpdates())) return t.skip('needs a real MongoDB (atomic updates); runs in CI and with npm test');
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => buy(ctx.app, ctx.event, 'Regular', 1, `fan${i}@example.com`)));
  const won = results.filter((r) => r.status === 201).length;
  const soldOut = results.filter((r) => r.status === 409).length;
  assert.equal(won, 10);
  assert.equal(soldOut, 90);
  assert.equal(await available('Regular'), 0);
});

test('unpaid holds expire and the seats go back on sale', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 4)).body;
  assert.equal(await available('Regular'), 6);
  assert.equal(await releaseExpiredHolds(), 0, 'nothing has expired yet');

  await Order.updateOne({ reference: order.reference }, { $set: { holdExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await releaseExpiredHolds(), 4);
  assert.equal(await available('Regular'), 10);
  assert.equal((await Order.findOne({ reference: order.reference })).status, 'expired');
});

test('a payment that arrives after its hold expired still gets tickets if seats are left', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  await Order.updateOne({ reference: order.reference }, { $set: { holdExpiresAt: new Date(0) } });
  await releaseExpiredHolds();
  const hook = await paystackWebhook(ctx.app, order);
  assert.equal(hook.body.outcome, 'paid_late');
  assert.equal(await Ticket.countDocuments(), 2);
  assert.equal(await available('Regular'), 8);
});

test('a late payment for a sold-out tier is refunded instead of overselling', async () => {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  await Order.updateOne({ reference: order.reference }, { $set: { holdExpiresAt: new Date(0) } });
  await releaseExpiredHolds();
  for (let i = 0; i < 3; i += 1) await buy(ctx.app, ctx.event, 'Regular', i < 2 ? 4 : 2, `other${i}@example.com`);
  assert.equal(await available('Regular'), 0);

  const hook = await paystackWebhook(ctx.app, order);
  assert.equal(hook.body.outcome, 'refund_due');
  assert.equal((await Order.findOne({ reference: order.reference })).status, 'refund_due');
  assert.ok(ctx.api.calls.some((c) => c.url.endsWith('/refund') && c.body.transaction === order.reference));
  assert.equal(await Ticket.countDocuments(), 0);
});

/** An order paid after its hold expired, when the tier had already sold out. */
async function latePaymentForSoldOutTier() {
  const { order } = (await buy(ctx.app, ctx.event, 'Regular', 2)).body;
  await Order.updateOne({ reference: order.reference }, { $set: { holdExpiresAt: new Date(0) } });
  await releaseExpiredHolds();
  for (let i = 0; i < 3; i += 1) await buy(ctx.app, ctx.event, 'Regular', i < 2 ? 4 : 2, `other${i}@example.com`);
  const hook = await paystackWebhook(ctx.app, order);
  assert.equal(hook.body.outcome, 'refund_due');
  return () => Order.findOne({ reference: order.reference });
}
const refundCalls = () => ctx.api.calls.filter((c) => c.url.endsWith('/refund')).length;
const inMinutes = (m) => new Date(Date.now() + m * 60000);
const paystackClient = () => createPaystack({ secretKey: 'sk_test_tickethub', fetch: ctx.api.fetch });

test('a refund that fails is logged and retried until Paystack accepts it, then never sent again', async (t) => {
  const logged = t.mock.method(logger, 'error', () => {});
  ctx.api.setRefundError('Service unavailable');
  const order = await latePaymentForSoldOutTier();
  assert.equal(refundCalls(), 1);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal((await order()).refundError, 'Service unavailable');
  assert.equal((await order()).refundRequestedAt, null);

  assert.equal(await retryRefunds(paystackClient()), 0);
  assert.equal(refundCalls(), 1, 'waits before trying again');

  ctx.api.setRefundError(null);
  // Two servers sweeping at once send it only once.
  const at = inMinutes(3);
  const accepted = await Promise.all([retryRefunds(paystackClient(), at), retryRefunds(paystackClient(), at)]);
  assert.equal(accepted[0] + accepted[1], 1);
  assert.equal(refundCalls(), 2);
  assert.ok((await order()).refundRequestedAt);
  assert.equal((await order()).refundError, null);

  await retryRefunds(paystackClient(), inMinutes(60 * 24));
  assert.equal(refundCalls(), 2);
});

test('a retry that finds the money already refunded counts as done', async () => {
  ctx.api.setRefundError('Service unavailable');
  const order = await latePaymentForSoldOutTier();
  ctx.api.setRefundError('Transaction has been fully reversed');
  assert.equal(await retryRefunds(paystackClient(), inMinutes(3)), 1);
  assert.ok((await order()).refundRequestedAt);
});

test('a refund Paystack accepts but cannot complete is logged and saved on the order', async (t) => {
  const logged = t.mock.method(logger, 'error', () => {});
  const order = await latePaymentForSoldOutTier();
  const { reference } = await order();
  const hook = await signedWebhook(ctx.app, JSON.stringify({ event: 'refund.failed', data: { status: 'failed', transaction_reference: reference } }));
  assert.equal(hook.body.outcome, 'refund_failed');
  assert.equal(logged.mock.callCount(), 1);
  assert.match((await order()).refundError, /could not complete/);
});

test('if Paystack is down, the held seats are released straight away', async () => {
  ctx.api.setFailInit(true);
  const res = await buy(ctx.app, ctx.event, 'Regular', 3);
  assert.equal(res.status, 502);
  assert.equal(await available('Regular'), 10);
});
