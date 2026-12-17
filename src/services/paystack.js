// Minimal Paystack client: start a transaction, refund one, check a webhook signature.
const { hmac, safeEqual } = require('../crypto');
const { HttpError } = require('../errors');

function createPaystack({ secretKey, baseUrl = 'https://api.paystack.co', fetch = globalThis.fetch }) {
  async function request(method, path, body) {
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new HttpError(502, 'payment_provider_unreachable', `Paystack is unreachable: ${err.message}`);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.status) throw new HttpError(502, 'payment_provider_error', data?.message || `Paystack answered ${res.status}`);
    return data.data;
  }

  return {
    get configured() {
      return Boolean(secretKey);
    },
    async initialize({ reference, amount, currency, email, callbackUrl, metadata }) {
      const d = await request('POST', '/transaction/initialize', { reference, amount, currency, email, callback_url: callbackUrl, metadata });
      return d.authorization_url;
    },
    async refund(reference) {
      return request('POST', '/refund', { transaction: reference });
    },
    verifySignature(rawBody, signature) {
      return Boolean(secretKey) && safeEqual(hmac('sha512', secretKey, rawBody), signature);
    },
  };
}

module.exports = { createPaystack };
