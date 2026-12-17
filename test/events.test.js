const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { request, setup, organizer, publishedEvent, inDays } = require('./helpers');
const { startTestDB, clearTestDB, stopTestDB } = require('./testdb');

let ctx;
before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  ctx = setup();
  ctx.token = await organizer(ctx.app);
});

test('organizers register and log in; wrong passwords are refused', async () => {
  const ok = await request(ctx.app).post('/api/auth/login').send({ email: 'TOLU@example.com', password: 'correct-horse-battery' });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const bad = await request(ctx.app).post('/api/auth/login').send({ email: 'tolu@example.com', password: 'nope' });
  assert.equal(bad.status, 401);
  const dup = await request(ctx.app).post('/api/auth/register').send({ name: 'Again', email: 'tolu@example.com', password: 'another-password' });
  assert.equal(dup.status, 409);
});

test('an event is a draft until published, and drafts are not public', async () => {
  const created = await request(ctx.app)
    .post('/api/events')
    .set('authorization', `Bearer ${ctx.token}`)
    .send({ title: 'Draft Night', venue: 'Yaba', startsAt: inDays(5), endsAt: inDays(6), tiers: [{ name: 'GA', price: 500000, quantity: 100 }] });
  assert.equal(created.status, 201);
  assert.equal(created.body.event.status, 'draft');
  assert.equal(created.body.event.tiers[0].available, 100);

  assert.equal((await request(ctx.app).get('/api/events')).body.events.length, 0);
  assert.equal((await request(ctx.app).get(`/api/events/${created.body.event.id}`)).status, 404);

  await request(ctx.app).post(`/api/events/${created.body.event.id}/publish`).set('authorization', `Bearer ${ctx.token}`);
  const list = await request(ctx.app).get('/api/events');
  assert.equal(list.body.events.length, 1);
});

test('event validation explains what is wrong', async () => {
  const res = await request(ctx.app)
    .post('/api/events')
    .set('authorization', `Bearer ${ctx.token}`)
    .send({ title: 'X', venue: 'Yaba', startsAt: inDays(5), endsAt: inDays(4), tiers: [] });
  assert.equal(res.status, 422);
  assert.ok(res.body.error.details.title);
  assert.ok(res.body.error.details.tiers);
});

test('only the event owner can publish it or see its stats', async () => {
  const event = await publishedEvent(ctx.app, ctx.token);
  const stranger = await organizer(ctx.app, 'other@example.com');
  const res = await request(ctx.app).get(`/api/events/${event.id}/stats`).set('authorization', `Bearer ${stranger}`);
  assert.equal(res.status, 403);
  const noAuth = await request(ctx.app).post(`/api/events/${event.id}/publish`);
  assert.equal(noAuth.status, 401);
});
