const mongoose = require('mongoose');

const { Schema, model } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const Organizer = model(
  'Organizer',
  new Schema(
    {
      name: { type: String, required: true, trim: true },
      email: { type: String, required: true, unique: true, lowercase: true, trim: true },
      passwordHash: { type: String, required: true },
    },
    { timestamps: true }
  )
);

const Event = model(
  'Event',
  new Schema(
    {
      organizer: { type: ObjectId, ref: 'Organizer', required: true, index: true },
      title: { type: String, required: true, trim: true },
      description: { type: String, default: '' },
      venue: { type: String, required: true },
      startsAt: { type: Date, required: true },
      endsAt: { type: Date, required: true },
      currency: { type: String, default: 'NGN' },
      status: { type: String, enum: ['draft', 'published', 'cancelled'], default: 'draft', index: true },
    },
    { timestamps: true }
  )
);

// `available` is the only number that matters for overselling. It is changed only with
// conditional $inc updates, so it can never go below zero, however many buyers arrive at once.
const TicketTier = model(
  'TicketTier',
  new Schema(
    {
      event: { type: ObjectId, ref: 'Event', required: true, index: true },
      name: { type: String, required: true },
      price: { type: Number, required: true, min: 0 }, // minor units; 0 = free
      quantity: { type: Number, required: true, min: 1 },
      available: { type: Number, required: true, min: 0 },
      sold: { type: Number, default: 0 },
      maxPerOrder: { type: Number, default: 10 },
      salesEndAt: { type: Date, default: null },
    },
    { timestamps: true }
  )
);

const Order = model(
  'Order',
  new Schema(
    {
      reference: { type: String, required: true, unique: true },
      event: { type: ObjectId, ref: 'Event', required: true, index: true },
      tier: { type: ObjectId, ref: 'TicketTier', required: true },
      quantity: { type: Number, required: true, min: 1 },
      amount: { type: Number, required: true },
      currency: { type: String, required: true },
      email: { type: String, required: true, lowercase: true },
      buyerName: { type: String, required: true },
      // held: tickets reserved, waiting for payment. expired: the hold ran out and the tickets went back.
      // refund_due: paid after the hold expired and the tier had sold out meanwhile.
      status: { type: String, enum: ['held', 'paid', 'expired', 'cancelled', 'refund_due'], default: 'held', index: true },
      holdExpiresAt: { type: Date, required: true, index: true },
      checkoutUrl: { type: String, default: null },
      paidAt: { type: Date, default: null },
      // Only for refund_due orders. nextRefundAt is when to (re)try; it is cleared once Paystack accepts the refund.
      refundAttempts: { type: Number, default: 0 },
      nextRefundAt: { type: Date, default: null, index: true },
      refundRequestedAt: { type: Date, default: null },
      refundError: { type: String, default: null },
    },
    { timestamps: true }
  )
);

const ticketSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    order: { type: ObjectId, ref: 'Order', required: true },
    seq: { type: Number, required: true },
    event: { type: ObjectId, ref: 'Event', required: true, index: true },
    tier: { type: ObjectId, ref: 'TicketTier', required: true },
    holderName: { type: String, required: true },
    status: { type: String, enum: ['valid', 'used', 'void'], default: 'valid' },
    usedAt: { type: Date, default: null },
    checkedInBy: { type: ObjectId, ref: 'Organizer', default: null },
  },
  { timestamps: true }
);
// One ticket per seat in an order, so issuing twice can never create extra tickets.
ticketSchema.index({ order: 1, seq: 1 }, { unique: true });
const Ticket = model('Ticket', ticketSchema);

const webhookEventSchema = new Schema({ key: { type: String, required: true, unique: true }, type: String, receivedAt: { type: Date, default: Date.now } });
const WebhookEvent = model('WebhookEvent', webhookEventSchema);

module.exports = { Organizer, Event, TicketTier, Order, Ticket, WebhookEvent };
