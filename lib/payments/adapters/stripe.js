/**
 * Stripe gateway adapter (REST v1 over Node `https`, HMAC-SHA256 webhook verification).
 * Supports both PaymentIntent rides/refunds and Customer + SetupIntent + PaymentMethod card vaulting.
 * Zero external SDK dependency; accepts an optional `transport` for deterministic unit tests.
 */
const https = require('https');
const crypto = require('crypto');

const API_HOST = 'api.stripe.com';
const WEBHOOK_TOLERANCE_SECONDS = 300;
const EPHEMERAL_API_VERSION = '2024-06-20';

function flattenForm(obj, prefix = '', pairs = []) {
  if (obj == null) return pairs;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => flattenForm(v, `${prefix}[${i}]`, pairs));
    return pairs;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue;
      flattenForm(v, prefix ? `${prefix}[${k}]` : k, pairs);
    }
    return pairs;
  }
  pairs.push([prefix, String(obj)]);
  return pairs;
}

function encodeForm(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of flattenForm(params)) qs.append(k, v);
  return qs.toString();
}

function defaultTransport({ method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: API_HOST, port: 443, path, method, headers, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch (_) { json = null; }
        resolve({ status: res.statusCode || 500, body: json, rawText: text });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('Stripe request timed out'), { code: 'STRIPE_TIMEOUT' })));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseStripeSignature(headerValue) {
  const raw = String(headerValue || '').trim();
  const out = { t: null, v1: [] };
  for (const part of raw.split(',')) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (k === 't' && /^\d+$/.test(v || '')) out.t = Number(v);
    if (k === 'v1' && v) out.v1.push(v);
  }
  return out;
}

function verifyStripeSignature(rawBody, signatureHeader, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret) return false;
  const parsed = parseStripeSignature(signatureHeader);
  if (!parsed.t || !parsed.v1.length) return false;
  if (Math.abs(nowSec - parsed.t) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const payload = `${parsed.t}.${Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '')}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const expBuf = Buffer.from(expected, 'utf8');
  return parsed.v1.some((sig) => {
    const sigBuf = Buffer.from(String(sig), 'utf8');
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  });
}

function mapIntentStatus(status) {
  switch (String(status || '')) {
    case 'succeeded': return 'paid';
    case 'canceled': return 'cancelled';
    default: return 'pending';
  }
}

function mapRefundStatus(status) {
  switch (String(status || '')) {
    case 'succeeded': return 'processed';
    case 'failed':
    case 'canceled': return 'failed';
    default: return 'pending';
  }
}

function normalizeCheckout(pi, publishableKey) {
  const status = pi.status || 'requires_payment_method';
  return {
    provider: 'STRIPE',
    paymentIntentId: pi.id,
    clientSecret: pi.client_secret || null,
    publishableKey: publishableKey || null,
    status,
    requiresAction: status === 'requires_action' || status === 'requires_confirmation' || status === 'requires_payment_method',
    nextActionType: (pi.next_action && pi.next_action.type) || null,
    lastError: (pi.last_payment_error && pi.last_payment_error.message) || null
  };
}

function createStripeAdapter(env = process.env, { transport = defaultTransport, clock = () => Math.floor(Date.now() / 1000) } = {}) {
  const secretKey = env.STRIPE_SECRET_KEY ? String(env.STRIPE_SECRET_KEY).trim() : '';
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET ? String(env.STRIPE_WEBHOOK_SECRET).trim() : '';
  const publishableKey = env.STRIPE_PUBLISHABLE_KEY ? String(env.STRIPE_PUBLISHABLE_KEY).trim() : null;
  if (!secretKey) throw Object.assign(new Error('Stripe secret key is missing'), { code: 'STRIPE_NOT_CONFIGURED' });

  async function api(method, path, params = null, { idempotencyKey = null, stripeVersion = null } = {}) {
    const encoded = params ? encodeForm(params) : '';
    const fullPath = method === 'GET' && encoded ? `/v1${path}${path.includes('?') ? '&' : '?'}${encoded}` : `/v1${path}`;
    const body = method === 'GET' ? '' : encoded;
    const headers = {
      Authorization: `Bearer ${secretKey}`,
      ...(method !== 'GET' ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey).slice(0, 255) } : {}),
      ...(stripeVersion ? { 'Stripe-Version': stripeVersion } : {})
    };
    const res = await transport({ method, path: fullPath, headers, body });
    if (res.status >= 200 && res.status < 300 && res.body) return res.body;
    const errObj = (res.body && res.body.error) || {};
    // When off_session confirmation triggers 3DS / authentication_required (HTTP 402), Stripe attaches the PaymentIntent so the rider app can complete 3DS.
    if (errObj.payment_intent && (errObj.code === 'authentication_required' || errObj.payment_intent.status === 'requires_action')) {
      return errObj.payment_intent;
    }
    throw Object.assign(new Error(errObj.message || `Stripe error (${res.status})`), {
      code: 'PROVIDER_ERROR',
      stripeCode: errObj.code || errObj.type || 'stripe_error',
      httpStatus: res.status,
      paymentIntent: errObj.payment_intent || null
    });
  }

  return {
    name: 'STRIPE',
    capabilities: { upi: false, card: true, webhooks: true, serverVerification: true, refunds: true, payouts: false, split: false },

    async createCustomer({ tenantId, userId, name, email, phone, idempotencyKey }) {
      return api('POST', '/customers', {
        name: name || undefined,
        email: email || undefined,
        phone: phone || undefined,
        metadata: { tenantId: tenantId || '', userId: String(userId || '') }
      }, { idempotencyKey });
    },

    async createEphemeralKey({ customerId, apiVersion = EPHEMERAL_API_VERSION }) {
      return api('POST', '/ephemeral_keys', { customer: customerId }, { stripeVersion: apiVersion });
    },

    async createSetupIntent({ customerId, tenantId, userId, idempotencyKey }) {
      const si = await api('POST', '/setup_intents', {
        customer: customerId,
        payment_method_types: ['card'],
        usage: 'off_session',
        metadata: { tenantId: tenantId || '', userId: String(userId || '') }
      }, { idempotencyKey });
      return { id: si.id, clientSecret: si.client_secret, status: si.status };
    },

    async retrieveSetupIntent(setupIntentId) {
      return api('GET', `/setup_intents/${encodeURIComponent(setupIntentId)}`, { expand: ['payment_method'] });
    },

    async retrievePaymentMethod(paymentMethodId) {
      return api('GET', `/payment_methods/${encodeURIComponent(paymentMethodId)}`);
    },

    async detachPaymentMethod(paymentMethodId) {
      return api('POST', `/payment_methods/${encodeURIComponent(paymentMethodId)}/detach`, {});
    },

    async createOrder({ paymentId, amountMinor, currency = 'INR', customerId, paymentMethodId, offSession = false, description, idempotencyKey }) {
      const payload = {
        amount: amountMinor,
        currency: String(currency || 'INR').toLowerCase(),
        payment_method_types: ['card'],
        metadata: { paymentId },
        ...(description ? { description } : {}),
        ...(customerId ? { customer: customerId } : {}),
        ...(paymentMethodId ? { payment_method: paymentMethodId, confirm: true } : {}),
        ...(paymentMethodId && offSession ? { off_session: true } : {})
      };
      const pi = await api('POST', '/payment_intents', payload, { idempotencyKey: idempotencyKey || `create:${paymentId}` });
      return {
        providerOrderId: pi.id,
        providerPaymentId: typeof pi.latest_charge === 'string' ? pi.latest_charge : (pi.latest_charge && pi.latest_charge.id) || null,
        immediateStatus: pi.status,
        checkout: normalizeCheckout(pi, publishableKey),
        expiresAt: null
      };
    },

    async fetchPayment(providerOrderId) {
      if (!providerOrderId) return null;
      const pi = await api('GET', `/payment_intents/${encodeURIComponent(providerOrderId)}`);
      const status = mapIntentStatus(pi.status);
      const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : (pi.latest_charge && pi.latest_charge.id) || null;
      return {
        status,
        rawStatus: pi.status,
        amountMinor: status === 'paid' && pi.amount_received != null ? pi.amount_received : pi.amount,
        currency: String(pi.currency || 'inr').toUpperCase(),
        merchantId: null,
        providerPaymentId: chargeId || pi.id,
        checkout: normalizeCheckout(pi, publishableKey)
      };
    },

    verifyWebhook(rawBody, headers = {}) {
      const sig = headers['stripe-signature'] || headers['Stripe-Signature'];
      if (!verifyStripeSignature(rawBody, sig, webhookSecret, clock())) return { valid: false };
      let parsed;
      try { parsed = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '{}')); } catch (_) { return { valid: false }; }
      const obj = (parsed && parsed.data && parsed.data.object) || {};
      const type = String(parsed.type || '');
      let outcome = 'IGNORE';
      if (type === 'payment_intent.succeeded') outcome = 'SUCCEEDED';
      else if (type === 'payment_intent.payment_failed') outcome = 'FAILED';
      else if (type === 'payment_intent.canceled') outcome = 'CANCELLED';

      return {
        valid: true,
        event: {
          provider: 'STRIPE',
          eventId: parsed.id,
          type,
          outcome,
          providerOrderId: obj.object === 'payment_intent' ? obj.id : obj.payment_intent || null,
          providerPaymentId: (typeof obj.latest_charge === 'string' ? obj.latest_charge : (obj.latest_charge && obj.latest_charge.id)) || obj.id || null,
          amountMinor: outcome === 'SUCCEEDED' ? (obj.amount_received ?? obj.amount) : obj.amount,
          currency: obj.currency ? String(obj.currency).toUpperCase() : null,
          merchantId: null,
          occurredAt: parsed.created ? new Date(parsed.created * 1000) : new Date()
        }
      };
    },

    async refund({ providerPaymentId, amountMinor, idempotencyKey }) {
      const id = String(providerPaymentId || '');
      const param = id.startsWith('pi_') ? { payment_intent: id, amount: amountMinor } : { charge: id, amount: amountMinor };
      const r = await api('POST', '/refunds', param, { idempotencyKey });
      return { providerRefundId: r.id, status: mapRefundStatus(r.status) };
    },

    async fetchRefund(providerRefundId) {
      const r = await api('GET', `/refunds/${encodeURIComponent(providerRefundId)}`);
      return { status: mapRefundStatus(r.status), amountMinor: r.amount };
    }
  };
}

module.exports = createStripeAdapter;
module.exports.verifyStripeSignature = verifyStripeSignature;
module.exports.parseStripeSignature = parseStripeSignature;
module.exports.EPHEMERAL_API_VERSION = EPHEMERAL_API_VERSION;
