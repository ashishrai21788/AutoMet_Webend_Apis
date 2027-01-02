/**
 * Payment configuration and the production safeguards.
 *
 * The mock gateway exists only when PAYMENTS_MOCK_ENABLED=1 AND the server is not in production. A production server started with
 * PAYMENTS_MOCK_ENABLED set refuses to start (assertSafeStartup), so a deployment mistake cannot open a way to mark a real payment paid.
 *
 * A business's settings live on its record (`payments`). Everything has a safe default: cash only, no online provider, and recovery of
 * cash commission from online earnings the way the platform already behaves (DEDUCT_FROM_PAYABLE).
 */
const { seal, open, maskSecret } = require('../secretBox');

const METHODS = ['CASH', 'UPI', 'CARD'];
const ONLINE_METHODS = ['UPI', 'CARD'];
const RECOVERY = ['DEDUCT_FROM_PAYABLE', 'MANUAL_ONLY'];
const PROVIDERS = ['MOCK', 'RAZORPAY', 'CASHFREE', 'STRIPE'];

const isOnlineMethod = (m) => ONLINE_METHODS.includes(String(m || '').toUpperCase());
const isProduction = (env = process.env) => String(env.NODE_ENV || '').toLowerCase() === 'production';
const mockEnabled = (env = process.env) => String(env.PAYMENTS_MOCK_ENABLED || '') === '1' && !isProduction(env);

function tenantStripeRecord(tenant) {
  const c = tenant && tenant.paymentCredentials && typeof tenant.paymentCredentials === 'object' ? tenant.paymentCredentials : null;
  return c && c.stripe && typeof c.stripe === 'object' ? c.stripe : null;
}

/**
 * Resolves effective Stripe credentials for a business (`tenant`), falling back to `env` only when that
 * business has not supplied any Stripe credentials of its own.
 */
function stripeCredentials(tenant = null, env = process.env) {
  const rec = tenantStripeRecord(tenant);
  const hasTenantOverrides = Boolean(rec && (rec.publishableKey || rec.secretKeyEnc || rec.webhookSecretEnc));
  if (hasTenantOverrides) {
    const publishableKey = rec.publishableKey ? String(rec.publishableKey).trim() : null;
    const secretKey = open(rec.secretKeyEnc);
    const webhookSecret = open(rec.webhookSecretEnc);
    return {
      source: 'tenant',
      publishableKey,
      secretKey,
      webhookSecret,
      configured: Boolean(publishableKey && secretKey && webhookSecret),
      hasSecretKey: Boolean(rec.secretKeyEnc),
      hasWebhookSecret: Boolean(rec.webhookSecretEnc),
      secretKeyMask: rec.secretKeyHint || null,
      webhookSecretMask: rec.webhookSecretHint || null,
      updatedAt: rec.updatedAt || null
    };
  }
  const publishableKey = env && env.STRIPE_PUBLISHABLE_KEY ? String(env.STRIPE_PUBLISHABLE_KEY).trim() : null;
  const secretKey = env && env.STRIPE_SECRET_KEY ? String(env.STRIPE_SECRET_KEY).trim() : null;
  const webhookSecret = env && env.STRIPE_WEBHOOK_SECRET ? String(env.STRIPE_WEBHOOK_SECRET).trim() : null;
  const configured = Boolean(publishableKey && secretKey && webhookSecret);
  return {
    source: configured ? 'env' : 'none',
    publishableKey,
    secretKey,
    webhookSecret,
    configured,
    hasSecretKey: Boolean(secretKey),
    hasWebhookSecret: Boolean(webhookSecret),
    secretKeyMask: secretKey ? 'Configured on server' : null,
    webhookSecretMask: webhookSecret ? 'Configured on server' : null,
    updatedAt: null
  };
}

const stripeConfigured = (env = process.env, tenant = null) => stripeCredentials(tenant, env).configured;
const stripePublishableKey = (env = process.env, tenant = null) => stripeCredentials(tenant, env).publishableKey;

function publicStripeSummary(tenant = null, env = process.env) {
  const c = stripeCredentials(tenant, env);
  return {
    configured: c.configured,
    source: c.source,
    publishableKey: c.publishableKey || '',
    hasSecretKey: c.hasSecretKey,
    secretKeyMask: c.secretKeyMask,
    hasWebhookSecret: c.hasWebhookSecret,
    webhookSecretMask: c.webhookSecretMask,
    updatedAt: c.updatedAt
  };
}

function assertSafeStartup(env = process.env) {
  if (isProduction(env) && String(env.PAYMENTS_MOCK_ENABLED || '') !== '') {
    throw new Error('PAYMENTS_MOCK_ENABLED must not be set in production: the mock gateway can mark payments paid');
  }
}

function tenantPayments(tenant) {
  const p = (tenant && tenant.payments) || {};
  const methods = Array.isArray(p.enabledMethods) ? p.enabledMethods.map((m) => String(m).toUpperCase()).filter((m) => METHODS.includes(m)) : [];
  const provider = PROVIDERS.includes(String(p.provider || '').toUpperCase()) ? String(p.provider).toUpperCase() : null;
  return {
    enabledMethods: methods.length ? [...new Set(methods)] : ['CASH'],
    provider,
    merchantId: p.merchantId ? String(p.merchantId) : null,
    commissionRecovery: RECOVERY.includes(p.commissionRecovery) ? p.commissionRecovery : 'DEDUCT_FROM_PAYABLE',
    fundsFlow: 'MERCHANT_COLLECTS', // the only flow implemented: the business is the merchant and owes drivers their net
    paymentWindowMinutes: Number.isInteger(p.paymentWindowMinutes) && p.paymentWindowMinutes > 0 && p.paymentWindowMinutes <= 1440 ? p.paymentWindowMinutes : 15
  };
}

/** Which online providers can actually be used right now for this business. */
function usableProviders(env = process.env, tenant = null) {
  const out = [];
  if (mockEnabled(env)) out.push('MOCK');
  if (stripeConfigured(env, tenant)) out.push('STRIPE');
  return out;
}

/** Check what an administrator sent for a business's payment settings (and optional per-business Stripe credentials). -> { value, credentialsUpdate, errors } */
function validateSettings(input, env = process.env, existingTenant = null) {
  const errors = {};
  const src = input && typeof input === 'object' ? input : {};

  let credentialsUpdate = null;
  let effectiveTenant = existingTenant;
  if (src.stripe && typeof src.stripe === 'object') {
    const prevCreds = (existingTenant && existingTenant.paymentCredentials) || {};
    const prevStripe = (prevCreds && prevCreds.stripe) || {};
    if (src.stripe.clear === true) {
      credentialsUpdate = { ...prevCreds, stripe: {} };
    } else {
      const pub = src.stripe.publishableKey !== undefined
        ? String(src.stripe.publishableKey || '').trim()
        : String(prevStripe.publishableKey || '').trim();
      const newSec = src.stripe.secretKey !== undefined ? String(src.stripe.secretKey || '').trim() : '';
      const newWh = src.stripe.webhookSecret !== undefined ? String(src.stripe.webhookSecret || '').trim() : '';

      if (pub && !pub.startsWith('pk_')) errors['stripe.publishableKey'] = 'Publishable key must start with pk_';
      if (newSec && !newSec.startsWith('sk_') && !newSec.startsWith('rk_')) errors['stripe.secretKey'] = 'Secret key must start with sk_ or rk_';
      if (newWh && !newWh.startsWith('whsec_')) errors['stripe.webhookSecret'] = 'Webhook secret must start with whsec_';

      credentialsUpdate = {
        ...prevCreds,
        stripe: {
          publishableKey: pub || null,
          secretKeyEnc: newSec ? seal(newSec) : (prevStripe.secretKeyEnc || null),
          secretKeyHint: newSec ? maskSecret(newSec) : (prevStripe.secretKeyHint || null),
          webhookSecretEnc: newWh ? seal(newWh) : (prevStripe.webhookSecretEnc || null),
          webhookSecretHint: newWh ? maskSecret(newWh) : (prevStripe.webhookSecretHint || null),
          updatedAt: new Date().toISOString()
        }
      };
    }
    effectiveTenant = { ...(existingTenant || {}), paymentCredentials: credentialsUpdate };
  }

  const rawMethods = Array.isArray(src.enabledMethods) ? [...new Set(src.enabledMethods.map((m) => String(m).toUpperCase()))] : ['CASH'];
  for (const m of rawMethods) if (!METHODS.includes(m)) errors.enabledMethods = `Unknown payment method ${m}`;
  if (!rawMethods.includes('CASH') && !errors.enabledMethods) errors.enabledMethods = 'Cash must stay available';

  const wantsOnline = rawMethods.some((m) => isOnlineMethod(m));
  let provider = src.provider ? String(src.provider).toUpperCase() : null;
  if (provider && !PROVIDERS.includes(provider)) { errors.provider = 'Unknown payment provider'; provider = null; }
  if (wantsOnline) {
    if (!provider) {
      errors.provider = rawMethods.includes('UPI') && !rawMethods.includes('CARD')
        ? 'Choose a provider to take UPI payments'
        : 'Choose a provider to take online payments';
    } else if (!usableProviders(env, effectiveTenant).includes(provider)) {
      if (provider === 'STRIPE') {
        const sc = stripeCredentials(effectiveTenant, env);
        if (!sc.publishableKey && !errors['stripe.publishableKey']) errors['stripe.publishableKey'] = 'Enter your Stripe Publishable Key';
        if (!sc.secretKey && !errors['stripe.secretKey']) errors['stripe.secretKey'] = 'Enter your Stripe Secret Key';
        if (!sc.webhookSecret && !errors['stripe.webhookSecret']) errors['stripe.webhookSecret'] = 'Enter your Stripe Webhook Signing Secret';
        errors.provider = 'STRIPE is not available yet: enter your business Stripe Publishable Key, Secret Key, and Webhook Signing Secret';
      } else {
        errors.provider = `${provider} is not available yet: it needs a merchant account and an integration that has been tested in its sandbox`;
      }
    } else if (rawMethods.includes('CARD') && !['STRIPE', 'MOCK'].includes(provider)) {
      errors.provider = `${provider} does not support saved card payments; choose STRIPE`;
    }
  }

  const recovery = src.commissionRecovery == null ? 'DEDUCT_FROM_PAYABLE' : String(src.commissionRecovery);
  if (!RECOVERY.includes(recovery)) errors.commissionRecovery = 'Choose DEDUCT_FROM_PAYABLE or MANUAL_ONLY';
  let window = 15;
  if (src.paymentWindowMinutes != null && src.paymentWindowMinutes !== '') {
    window = Number(src.paymentWindowMinutes);
    if (!Number.isInteger(window) || window < 5 || window > 60) errors.paymentWindowMinutes = 'Enter 5 to 60 minutes';
  }
  const merchantId = src.merchantId ? String(src.merchantId).trim().slice(0, 80) : null;
  const cleanMethods = ['CASH', ...ONLINE_METHODS.filter((m) => rawMethods.includes(m) && provider)];
  return {
    value: {
      enabledMethods: provider ? cleanMethods : ['CASH'],
      provider: wantsOnline ? provider : null,
      merchantId,
      commissionRecovery: recovery,
      paymentWindowMinutes: window
    },
    credentialsUpdate,
    errors
  };
}

module.exports = {
  usableProviders, validateSettings, METHODS, ONLINE_METHODS, isOnlineMethod, RECOVERY, PROVIDERS,
  isProduction, mockEnabled, stripeCredentials, stripeConfigured, stripePublishableKey, publicStripeSummary,
  assertSafeStartup, tenantPayments
};
