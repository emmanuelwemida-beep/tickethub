process.env.NODE_ENV = 'test';

const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createPaystack } = require('../src/services/paystack');

const SECRET = 'sk_test_tickethub';

/** Fake Paystack API: records calls and answers initialize/refund. */
function fakePaystackApi() {
  const calls = [];
  let failInit = false;
  let refundError = null;
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, body });
    if (url.endsWith('/transaction/initialize')) {
      if (failInit) return new Response(JSON.stringify({ status: false, message: 'Service unavailable' }), { status: 503 });
      return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.com/${body.reference}`, reference: body.reference } });
    }
    if (url.endsWith('/refund') && refundError) return new Response(JSON.stringify({ status: false, message: refundError }), { status: 400 });
    if (url.endsWith('/refund')) return Response.json({ status: true, data: { id: 1, status: 'pending' } });
    return new Response('{}', { status: 404 });
  };
  return { fetch, calls, setFailInit: (v) => (failInit = v), setRefundError: (v) => (refundError = v) };
}

function setup() {
  const api = fakePaystackApi();
  const app = createApp({ paystack: createPaystack({ secretKey: SECRET, fetch: api.fetch }) });
  return { app, api };
}

async function organizer(app, email = 'tolu@example.com') {
  const res = await request(app).post('/api/auth/register').send({ name: 'Tolu Events', email, password: 'correct-horse-battery' });
  return res.body.token;
}

const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();

async function publishedEvent(app, token, tiers) {
  const created = await request(app)
    .post('/api/events')
    .set('authorization', `Bearer ${token}`)
    .send({
      title: 'Lagos Tech Fest',
      venue: 'Landmark Centre, Lagos',
      startsAt: inDays(10),
      endsAt: inDays(11),
      tiers: tiers || [
        { name: 'Regular', price: 1500000, quantity: 10, maxPerOrder: 4 },
        { name: 'Community', price: 0, quantity: 5 },
      ],
    });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  const id = created.body.event.id;
  await request(app).post(`/api/events/${id}/publish`).set('authorization', `Bearer ${token}`);
  return created.body.event;
}

function buy(app, event, tierName, quantity = 1, email = 'buyer@example.com') {
  const tier = event.tiers.find((t) => t.name === tierName);
  return request(app).post(`/api/events/${event.id}/orders`).send({ tierId: tier.id, quantity, email, name: 'Chidi Okafor' });
}

function paystackWebhook(app, order, overrides = {}) {
  const raw = JSON.stringify({
    event: 'charge.success',
    data: { id: Math.floor(Math.random() * 1e9), reference: order.reference, status: 'success', amount: order.amount, currency: order.currency, ...overrides },
  });
  return signedWebhook(app, raw);
}

function signedWebhook(app, raw) {
  const signature = crypto.createHmac('sha512', SECRET).update(raw).digest('hex');
  return request(app).post('/webhooks/paystack').set('content-type', 'application/json').set('x-paystack-signature', signature).send(raw);
}

module.exports = { request, setup, organizer, publishedEvent, buy, paystackWebhook, signedWebhook, inDays };
