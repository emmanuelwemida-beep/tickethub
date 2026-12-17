const config = require('./config');
const { logger } = require('./logger');
const { connectDB, disconnectDB } = require('./db');
const { createApp } = require('./app');
const { createPaystack } = require('./services/paystack');
const { releaseExpiredHolds, retryRefunds } = require('./services/orders');

// Fail fast with a clear message instead of crashing later on a missing setting.
const REQUIRED = ["MONGODB_URI", "JWT_SECRET"];

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);

  await connectDB(config.mongoUri);
  logger.info('Connected to MongoDB');
  const paystack = createPaystack(config.paystack);
  const server = createApp({ paystack }).listen(config.port, () => logger.info({ port: config.port }, 'TicketHub listening'));
  // Seats held by buyers who never paid go back on sale, and refunds that failed are tried again.
  const timer = setInterval(() => {
    releaseExpiredHolds()
      .then((n) => n && logger.info({ seats: n }, 'Released seats from expired holds'))
      .catch((err) => logger.error({ err }, 'Hold sweep failed'));
    retryRefunds(paystack).catch((err) => logger.error({ err }, 'Refund retry failed'));
  }, config.sweepIntervalMs);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    clearInterval(timer);
    server.close();
    await disconnectDB();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'Could not start');
  process.exit(1);
});
