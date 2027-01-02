/**
 * Gateway registry: looks up a provider adapter by name (`MOCK`, `RAZORPAY`, `CASHFREE`, `STRIPE`).
 *
 * The payment service talks only through this interface; none of the gateway names leave this folder. Every adapter implements:
 *   name, capabilities: { upi, card, webhooks, serverVerification, refunds, payouts, split }
 *   createOrder({ paymentId, amountMinor, currency, merchantId, customerId, paymentMethodId, offSession, idempotencyKey }) -> { providerOrderId, checkout, expiresAt }
 *   fetchPayment(providerOrderId)              -> { status: 'paid'|'pending'|'failed'|'cancelled'|'expired', amountMinor, currency, merchantId, providerPaymentId }
 *   verifyWebhook(rawBody, headers)            -> { valid, event: { provider, eventId, type, outcome, providerOrderId, providerPaymentId, amountMinor, currency, merchantId, occurredAt } }
 *   refund({ providerPaymentId, amountMinor, idempotencyKey }) -> { providerRefundId, status: 'processed'|'pending'|'failed' }
 *   fetchRefund(providerRefundId)              -> { status: 'processed'|'pending'|'failed', amountMinor }
 */
const crypto = require('crypto');
const { MockGateway } = require('./mock');
const { mockEnabled, stripeCredentials } = require('../config');
const createStripeAdapter = require('./stripe');

let mock;

const razorpayConfigured = (env = {}) => Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET);
const cashfreeConfigured = (env = {}) => Boolean(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY && env.CASHFREE_WEBHOOK_SECRET);

function unimplemented(name, configured) {
  const errFn = async () => {
    throw Object.assign(
      new Error(configured ? `${name} adapter is not implemented` : `${name} is not configured`),
      { code: configured ? 'NOT_IMPLEMENTED' : 'PROVIDER_NOT_CONFIGURED' }
    );
  };
  return {
    name,
    capabilities: { upi: true, card: false, webhooks: false, serverVerification: false, refunds: false, payouts: false, split: false },
    createOrder: errFn,
    fetchPayment: errFn,
    verifyWebhook: () => { throw Object.assign(new Error(`${name} webhook verification is not configured`), { code: 'PROVIDER_NOT_CONFIGURED' }); },
    refund: errFn,
    fetchRefund: errFn,
    requestPayout: errFn,
    fetchPayout: errFn
  };
}

function getAdapter(name, env = process.env, opts = undefined) {
  const n = String(name || '').toUpperCase();
  if (n === 'MOCK') {
    if (!mockEnabled(env)) throw Object.assign(new Error('the mock payment gateway is disabled'), { code: 'MOCK_DISABLED' });
    if (!mock) mock = new MockGateway({ secret: env.PAYMENTS_MOCK_SECRET || crypto.randomBytes(24).toString('hex') });
    return mock;
  }
  if (n === 'STRIPE') {
    const tenant = opts && opts.tenant ? opts.tenant : null;
    const creds = stripeCredentials(tenant, env);
    if (!creds.configured && !(opts && opts.transport)) {
      throw Object.assign(new Error('Stripe payment gateway is not configured'), { code: 'PROVIDER_NOT_CONFIGURED' });
    }
    const effectiveEnv = creds.configured
      ? { ...env, STRIPE_SECRET_KEY: creds.secretKey, STRIPE_PUBLISHABLE_KEY: creds.publishableKey, STRIPE_WEBHOOK_SECRET: creds.webhookSecret }
      : env;
    return createStripeAdapter(effectiveEnv, opts);
  }
  if (n === 'RAZORPAY') return unimplemented('RAZORPAY', razorpayConfigured(env));
  if (n === 'CASHFREE') return unimplemented('CASHFREE', cashfreeConfigured(env));
  throw Object.assign(new Error(`unknown payment provider ${name}`), { code: 'UNKNOWN_PROVIDER' });
}

module.exports = { getAdapter, resetMock: () => { mock = null; } };
