const express = require('express');
const { httpLogger } = require('./logger');
const helmet = require('helmet');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const config = require('./config');
const { createRouter } = require('./routes');
const { createPaystack } = require('./services/paystack');
const orders = require('./services/orders');
const { notFoundHandler, errorHandler } = require('./middleware');

function createApp({ paystack = createPaystack(config.paystack) } = {}) {
  const app = express();
  app.use(httpLogger);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors());

  // Paystack signs the raw body, so this route reads it before the JSON parser does.
  app.post('/webhooks/paystack', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    const result = await orders.handlePaystackWebhook(req.body, req.get('x-paystack-signature'), paystack);
    res.json({ received: true, ...result });
  });

  app.use(express.json({ limit: '100kb' }));
  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/', (req, res) => res.json({ name: 'TicketHub', docs: 'https://github.com/emmanuelwemida-beep/tickethub#readme' }));

  app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: 'draft-7', legacyHeaders: false }));
  app.use('/api', createRouter({ paystack }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
