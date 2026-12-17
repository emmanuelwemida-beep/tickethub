const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { z } = require('zod');
const { Organizer, Event, TicketTier, Order, Ticket } = require('./models');
const orders = require('./services/orders');
const { sign, requireOrganizer } = require('./auth');
const { validate } = require('./middleware');
const { notFound, unauthorized, conflict, forbidden } = require('./errors');

const schemas = {
  register: z.object({ name: z.string().trim().min(2).max(80), email: z.email(), password: z.string().min(8).max(200) }),
  login: z.object({ email: z.email(), password: z.string().min(1) }),
  event: z
    .object({
      title: z.string().trim().min(3).max(120),
      description: z.string().max(5000).optional(),
      venue: z.string().trim().min(2).max(200),
      startsAt: z.iso.datetime(),
      endsAt: z.iso.datetime(),
      currency: z.enum(['NGN', 'GHS', 'KES', 'ZAR', 'USD']).default('NGN'),
      tiers: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(60),
            price: z.number().int().min(0),
            quantity: z.number().int().min(1).max(100000),
            maxPerOrder: z.number().int().min(1).max(50).default(10),
            salesEndAt: z.iso.datetime().optional(),
          })
        )
        .min(1)
        .max(10),
    })
    .refine((e) => new Date(e.endsAt) > new Date(e.startsAt), { message: 'endsAt must be after startsAt', path: ['endsAt'] }),
  order: z.object({
    tierId: z.string().regex(/^[0-9a-f]{24}$/, 'Unknown ticket type'),
    quantity: z.number().int().min(1).max(50),
    email: z.email(),
    name: z.string().trim().min(2).max(80),
  }),
  checkin: z.object({ code: z.string().trim().min(6).max(20) }),
};

const publicTier = (t) => ({ id: t.id, name: t.name, price: t.price, available: t.available, soldOut: t.available === 0, maxPerOrder: t.maxPerOrder, salesEndAt: t.salesEndAt });
const publicEvent = (e, tiers) => ({
  id: e.id,
  title: e.title,
  description: e.description,
  venue: e.venue,
  startsAt: e.startsAt,
  endsAt: e.endsAt,
  currency: e.currency,
  status: e.status,
  tiers: tiers.map(publicTier),
});
const publicOrder = (o, tickets) => ({
  reference: o.reference,
  status: o.status,
  quantity: o.quantity,
  amount: o.amount,
  currency: o.currency,
  email: o.email,
  checkoutUrl: o.status === 'held' ? o.checkoutUrl : null,
  holdExpiresAt: o.status === 'held' ? o.holdExpiresAt : null,
  tickets: tickets ? tickets.map((t) => ({ code: t.code, holder: t.holderName, status: t.status, qr: `/api/tickets/${t.code}/qr.png` })) : undefined,
});

function createRouter({ paystack }) {
  const r = express.Router();

  // ---- Organizers ----
  r.post('/auth/register', validate(schemas.register), async (req, res) => {
    const organizer = await Organizer.create({ name: req.body.name, email: req.body.email, passwordHash: await bcrypt.hash(req.body.password, 10) });
    res.status(201).json({ token: sign(organizer), organizer: { id: organizer.id, name: organizer.name, email: organizer.email } });
  });

  r.post('/auth/login', validate(schemas.login), async (req, res) => {
    const organizer = await Organizer.findOne({ email: req.body.email.toLowerCase() });
    if (!organizer || !(await bcrypt.compare(req.body.password, organizer.passwordHash))) throw unauthorized('Wrong email or password.');
    res.json({ token: sign(organizer), organizer: { id: organizer.id, name: organizer.name, email: organizer.email } });
  });

  // ---- Events ----
  const ownEvent = async (req) => {
    const event = await Event.findById(req.params.id);
    if (!event) throw notFound('No such event.');
    if (!event.organizer.equals(req.organizer._id)) throw forbidden('This is not your event.');
    return event;
  };

  r.post('/events', requireOrganizer, validate(schemas.event), async (req, res) => {
    const { tiers, ...fields } = req.body;
    const event = await Event.create({ ...fields, organizer: req.organizer._id });
    const created = await TicketTier.insertMany(tiers.map((t) => ({ ...t, event: event._id, available: t.quantity })));
    res.status(201).json({ event: publicEvent(event, created) });
  });

  r.post('/events/:id/publish', requireOrganizer, async (req, res) => {
    const event = await ownEvent(req);
    if (event.status === 'cancelled') throw conflict('cancelled', 'A cancelled event cannot be published.');
    event.status = 'published';
    await event.save();
    res.json({ event: publicEvent(event, await TicketTier.find({ event: event._id })) });
  });

  r.get('/events', async (req, res) => {
    const events = await Event.find({ status: 'published', endsAt: { $gt: new Date() } }).sort({ startsAt: 1 }).limit(50);
    const tiers = await TicketTier.find({ event: { $in: events.map((e) => e._id) } });
    res.json({ events: events.map((e) => publicEvent(e, tiers.filter((t) => t.event.equals(e._id)))) });
  });

  r.get('/events/:id', async (req, res) => {
    const event = await Event.findOne({ _id: req.params.id, status: 'published' });
    if (!event) throw notFound('No such event.');
    res.json({ event: publicEvent(event, await TicketTier.find({ event: event._id })) });
  });

  r.get('/events/:id/stats', requireOrganizer, async (req, res) => {
    const event = await ownEvent(req);
    const tiers = await TicketTier.find({ event: event._id });
    const checkedIn = await Ticket.countDocuments({ event: event._id, status: 'used' });
    const rows = tiers.map((t) => ({
      tier: t.name,
      quantity: t.quantity,
      sold: t.sold,
      held: t.quantity - t.available - t.sold,
      available: t.available,
      revenue: t.sold * t.price,
    }));
    res.json({
      event: { id: event.id, title: event.title },
      tiers: rows,
      totals: {
        sold: rows.reduce((s, x) => s + x.sold, 0),
        revenue: rows.reduce((s, x) => s + x.revenue, 0),
        checkedIn,
      },
    });
  });

  // ---- Buying ----
  r.post('/events/:id/orders', validate(schemas.order), async (req, res) => {
    const order = await orders.placeOrder({ eventId: req.params.id, input: req.body, paystack });
    const tickets = order.status === 'paid' ? await Ticket.find({ order: order._id }).sort({ seq: 1 }) : undefined;
    res.status(201).json({ order: publicOrder(order, tickets) });
  });

  r.get('/orders/:reference', async (req, res) => {
    const order = await Order.findOne({ reference: req.params.reference });
    // The reference is in the buyer's email and payment receipt; the email must match too.
    if (!order || String(req.query.email || '').toLowerCase() !== order.email) throw notFound('No order with that reference and email.');
    const tickets = order.status === 'paid' ? await Ticket.find({ order: order._id }).sort({ seq: 1 }) : undefined;
    res.json({ order: publicOrder(order, tickets) });
  });

  r.get('/tickets/:code/qr.png', async (req, res) => {
    const ticket = await Ticket.findOne({ code: req.params.code.toUpperCase() });
    if (!ticket) throw notFound('No such ticket.');
    const png = await QRCode.toBuffer(ticket.code, { type: 'png', width: 360, margin: 2, errorCorrectionLevel: 'M' });
    res.type('png').set('Cache-Control', 'private, max-age=86400').send(png);
  });

  // ---- The door ----
  r.post('/events/:id/checkin', requireOrganizer, validate(schemas.checkin), async (req, res) => {
    const event = await ownEvent(req);
    const ticket = await orders.checkIn({ event, code: req.body.code, organizer: req.organizer });
    const tier = await TicketTier.findById(ticket.tier);
    res.json({ ok: true, ticket: { code: ticket.code, holder: ticket.holderName, tier: tier?.name, usedAt: ticket.usedAt } });
  });

  return r;
}

module.exports = { createRouter };
