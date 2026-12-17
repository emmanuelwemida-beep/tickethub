require('dotenv').config({ quiet: true });

module.exports = {
  port: Number(process.env.PORT) || 4100,
  mongoUri: process.env.MONGODB_URI,
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'test' ? 'test-secret' : ''),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://localhost:4100').replace(/\/$/, ''),
  holdMinutes: Number(process.env.HOLD_MINUTES) || 10,
  sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS) || 30000,
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
    baseUrl: process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co',
  },
};
