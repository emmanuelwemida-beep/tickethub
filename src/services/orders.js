const crypto = require('crypto');
const config = require('../config');
const { logger } = require('../logger');
const { Event, TicketTier, Order, Ticket, WebhookEvent } = require('../models');
const { HttpError, conflict, notFound, unauthorized, badRequest } = require('../errors');
const { randomId } = require('../crypto');

// Ticket codes avoid look-alike characters (0/O, 1/I) so they can be read out at the door.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ticketCode = () => Array.from(crypto.randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join('');

/** Takes `quantity` seats off a tier only if they are there. Atomic: no oversell, ever. */
async function takeSeats(tierId, quantity) {
  return TicketTier.findOneAndUpdate({ _id: tierId, available: { $gte: quantity } }, { $inc: { available: -quantity } }, { new: true });
}

const returnSeats = (tierId, quantity) => TicketTier.updateOne({ _id: tierId }, { $inc: { available: quantity } });

/**
 * Reserves tickets for a buyer and starts payment. The seats are held for HOLD_MINUTES;
 * if payment doesn't arrive in time, the sweeper gives them back.
 */
async function placeOrder({ eventId, input, paystack }) {
  const event = await Event.findOne({ _id: eventId, status: 'published' });
  if (!event) throw notFound('This event is not on sale.');
  const tier = await TicketTier.findOne({ _id: input.tierId, event: event._id });
  if (!tier) throw notFound('That ticket type does not exist for this event.');
  if (tier.salesEndAt && tier.salesEndAt < new Date()) throw conflict('sales_closed', `Sales for ${tier.name} have closed.`);
  if (input.quantity > tier.maxPerOrder) {
    throw new HttpError(422, 'too_many', `You can buy up to ${tier.maxPerOrder} ${tier.name} tickets per order.`);
  }
  if (tier.price > 0 && !paystack.configured) throw new HttpError(503, 'payments_not_configured', 'Paid tickets need PAYSTACK_SECRET_KEY.');

  const taken = await takeSeats(tier._id, input.quantity);
  if (!taken) {
    const { available } = await TicketTier.findById(tier._id).lean();
    throw conflict('sold_out', available > 0 ? `Only ${available} ${tier.name} tickets are left.` : `${tier.name} is sold out.`, { available });
  }

  const order = await Order.create({
    reference: randomId('th_', 10),
    event: event._id,
    tier: tier._id,
    quantity: input.quantity,
    amount: tier.price * input.quantity,
    currency: event.currency,
    email: input.email,
    buyerName: input.name,
    holdExpiresAt: new Date(Date.now() + config.holdMinutes * 60 * 1000),
  });

  if (order.amount === 0) return confirm(order);

  try {
    order.checkoutUrl = await paystack.initialize({
      reference: order.reference,
      amount: order.amount,
      currency: order.currency,
      email: order.email,
      // The order page needs the buyer's email as well as the reference.
      callbackUrl: `${config.publicBaseUrl}/api/orders/${order.reference}?email=${encodeURIComponent(order.email)}`,
      metadata: { event: event.title, tier: tier.name, quantity: order.quantity },
    });
    await order.save();
    return order;
  } catch (err) {
    // Payment couldn't start: give the seats back straight away.
    await Order.updateOne({ _id: order._id, status: 'held' }, { $set: { status: 'cancelled' } });
    await returnSeats(tier._id, order.quantity);
    throw err;
  }
}

/** held -> paid exactly once, then issue one ticket per seat. Safe to call again. */
async function confirm(order, { from = ['held'] } = {}) {
  const paid = await Order.findOneAndUpdate({ _id: order._id, status: { $in: from } }, { $set: { status: 'paid', paidAt: new Date() } }, { new: true });
  if (!paid) return Order.findById(order._id);
  await TicketTier.updateOne({ _id: paid.tier }, { $inc: { sold: paid.quantity } });
  await issueTickets(paid);
  return paid;
}

async function issueTickets(order) {
  const docs = Array.from({ length: order.quantity }, (_, i) => ({
    code: ticketCode(),
    order: order._id,
    seq: i + 1,
    event: order.event,
    tier: order.tier,
    holderName: order.buyerName,
  }));
  try {
    await Ticket.insertMany(docs, { ordered: false });
  } catch (err) {
    if (err.code !== 11000 && !err.writeErrors) throw err; // already issued: fine
  }
}

/** Gives back the seats of every hold that ran out. The server runs this on a timer. */
async function releaseExpiredHolds(now = new Date()) {
  const expired = await Order.find({ status: 'held', holdExpiresAt: { $lt: now } }).select('_id');
  let released = 0;
  for (const { _id } of expired) {
    const order = await Order.findOneAndUpdate({ _id, status: 'held' }, { $set: { status: 'expired' } }, { new: true });
    if (order) {
      await returnSeats(order.tier, order.quantity);
      released += order.quantity;
    }
  }
  return released;
}

/** Waits 2, 4, 8... minutes between refund attempts, up to 6 hours. */
const refundRetryDelayMs = (attempts) => Math.min(2 ** attempts, 360) * 60 * 1000;

/**
 * Asks Paystack to refund a refund_due order. If that fails, the error is logged and saved on the
 * order, and retryRefunds tries again later. Returns true once Paystack has accepted the refund.
 */
async function requestRefund(order, paystack, now = new Date()) {
  const attempts = order.refundAttempts + 1;
  // Claiming the attempt first means two servers never send the same refund at the same time.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: 'refund_due', nextRefundAt: { $lte: now }, refundAttempts: order.refundAttempts },
    { $set: { refundAttempts: attempts, nextRefundAt: new Date(now.getTime() + refundRetryDelayMs(attempts)) } },
    { new: true }
  );
  if (!claimed) return false;

  const { reference, nextRefundAt } = claimed;
  try {
    await paystack.refund(reference);
  } catch (err) {
    // An earlier attempt may have reached Paystack even though its answer never reached us.
    const alreadyRefunded = /fully reversed/i.test(err.message);
    if (!alreadyRefunded) {
      logger.error({ err, reference, attempts, nextRefundAt }, 'Refund failed, will retry');
      await Order.updateOne({ _id: order._id }, { $set: { refundError: err.message } });
      return false;
    }
  }
  await Order.updateOne({ _id: order._id }, { $set: { refundRequestedAt: new Date(), nextRefundAt: null, refundError: null } });
  logger.info({ reference, attempts }, 'Refund accepted by Paystack');
  return true;
}

/** Retries every refund that is due another attempt. The server runs this on a timer. */
async function retryRefunds(paystack, now = new Date()) {
  const due = await Order.find({ status: 'refund_due', nextRefundAt: { $lte: now } });
  let accepted = 0;
  for (const order of due) {
    if (await requestRefund(order, paystack, now)) accepted += 1;
  }
  return accepted;
}

/** Paystack accepted a refund but couldn't complete it. It needs a person, so make it visible. */
async function recordFailedRefund(reference) {
  logger.error({ reference }, 'Paystack could not complete a refund: refund this buyer by hand');
  await Order.updateOne({ reference, status: 'refund_due' }, { $set: { refundError: 'Paystack could not complete the refund.' } });
  return { outcome: 'refund_failed' };
}

/**
 * Paystack's charge.success webhook. A payment that arrives after its hold expired still gets
 * its tickets if seats are left; otherwise the order is marked refund_due and refunded.
 */
async function handlePaystackWebhook(rawBody, signature, paystack) {
  if (!paystack.verifySignature(rawBody, signature)) throw unauthorized('Invalid webhook signature.');
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw badRequest('The webhook body is not valid JSON.');
  }
  if (event.event === 'refund.failed') return recordFailedRefund(String(event.data?.transaction_reference));
  if (event.event !== 'charge.success') return { outcome: 'ignored' };

  const data = event.data || {};
  const key = `charge.success:${data.id ?? data.reference}`;
  try {
    await WebhookEvent.create({ key, type: event.event });
  } catch (err) {
    if (err.code === 11000) return { outcome: 'duplicate' };
    throw err;
  }

  try {
    const order = await Order.findOne({ reference: data.reference });
    if (!order) return { outcome: 'unknown_order' };
    if (data.amount !== order.amount || data.currency !== order.currency) return { outcome: 'amount_mismatch' };

    if (order.status === 'held') {
      await confirm(order);
      return { outcome: 'paid' };
    }
    if (order.status === 'expired' || order.status === 'cancelled') {
      if (await takeSeats(order.tier, order.quantity)) {
        await confirm(order, { from: ['expired', 'cancelled'] });
        return { outcome: 'paid_late' };
      }
      const now = new Date();
      const due = await Order.findOneAndUpdate({ _id: order._id }, { $set: { status: 'refund_due', refundAttempts: 0, nextRefundAt: now } }, { new: true });
      await requestRefund(due, paystack, now);
      return { outcome: 'refund_due' };
    }
    return { outcome: 'already_paid' };
  } catch (err) {
    await WebhookEvent.deleteOne({ key });
    throw err;
  }
}

/** Marks a ticket used at the door. The conditional update means a ticket gets in once. */
async function checkIn({ event, code, organizer }) {
  const normalized = String(code).trim().toUpperCase();
  const ticket = await Ticket.findOneAndUpdate(
    { code: normalized, event: event._id, status: 'valid' },
    { $set: { status: 'used', usedAt: new Date(), checkedInBy: organizer._id } },
    { new: true }
  );
  if (ticket) return ticket;

  const existing = await Ticket.findOne({ code: normalized, event: event._id });
  if (!existing) throw notFound('This ticket is not for this event.');
  if (existing.status === 'used') {
    throw conflict('already_checked_in', `Already checked in at ${existing.usedAt.toISOString()}.`, { usedAt: existing.usedAt });
  }
  throw conflict('ticket_void', 'This ticket has been cancelled.');
}

module.exports = { placeOrder, confirm, releaseExpiredHolds, retryRefunds, handlePaystackWebhook, checkIn, ticketCode };
