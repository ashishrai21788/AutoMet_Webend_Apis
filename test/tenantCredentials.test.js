const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-tenant-credentials-012345';

const { seal, open, maskSecret } = require('../lib/secretBox');
const {
  validateSettings,
  stripeCredentials,
  publicStripeSummary,
  usableProviders,
  stripePublishableKey
} = require('../lib/payments/config');
const { validateSmsSettings, publicSmsSettings, resolveSmsConfig } = require('../lib/smsConfig');
const { dummyOtpEnabled, issueOtpCode, otpResponseExtras } = require('../lib/testLogin');
const { strip } = require('../lib/tenantExport');
const { getAdapter } = require('../lib/payments/adapters');

function signStripeWebhook(rawBody, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

test('secretBox encrypts with AES-256-GCM and masks credentials cleanly', () => {
  const secret = 'sk_test_51SuperSecretKeyValue9876';
  const sealed = seal(secret);
  assert.ok(sealed.startsWith('v1:'));
  assert.ok(!sealed.includes(secret));
  assert.equal(open(sealed), secret);
  assert.equal(open('v1:bad:tag:data'), null);
  const masked = maskSecret(secret);
  assert.ok(masked.startsWith('sk_test_'));
  assert.ok(masked.endsWith('9876'));
  assert.ok(!masked.includes('SuperSecret'));
});

test('per-business Stripe credentials stay isolated between clients and never expose raw secrets', () => {
  const emptyEnv = { NODE_ENV: 'production' };

  // Two distinct businesses enter their own Stripe credentials on Render with zero global STRIPE_* env vars
  const resA = validateSettings({
    enabledMethods: ['CASH', 'CARD'],
    provider: 'STRIPE',
    commissionRecovery: 'DEDUCT_FROM_PAYABLE',
    paymentWindowMinutes: 15,
    stripe: {
      publishableKey: 'pk_test_alpha_111111',
      secretKey: 'sk_test_alpha_secret_1111',
      webhookSecret: 'whsec_alpha_secret_1111'
    }
  }, emptyEnv, { tenantId: 'biz_alpha' });

  assert.deepEqual(resA.errors, {});
  assert.deepEqual(resA.value.enabledMethods, ['CASH', 'CARD']);
  assert.equal(resA.value.provider, 'STRIPE');

  const tenantA = { tenantId: 'biz_alpha', payments: resA.value, paymentCredentials: resA.credentialsUpdate };
  const tenantB = { tenantId: 'biz_beta', payments: { enabledMethods: ['CASH'], provider: null }, paymentCredentials: {} };

  // Encrypted at rest, decrypted only internally
  assert.ok(tenantA.paymentCredentials.stripe.secretKeyEnc.startsWith('v1:'));
  assert.ok(!JSON.stringify(tenantA.paymentCredentials).includes('sk_test_alpha_secret_1111'));
  assert.ok(!JSON.stringify(tenantA.paymentCredentials).includes('whsec_alpha_secret_1111'));

  assert.deepEqual(usableProviders(emptyEnv, tenantA), ['STRIPE']);
  assert.deepEqual(usableProviders(emptyEnv, tenantB), []);
  assert.equal(stripePublishableKey(emptyEnv, tenantA), 'pk_test_alpha_111111');
  assert.equal(stripePublishableKey(emptyEnv, tenantB), null);

  // Public Admin summary masks secrets and keeps publishableKey
  const pubA = publicStripeSummary(tenantA, emptyEnv);
  assert.equal(pubA.configured, true);
  assert.equal(pubA.source, 'tenant');
  assert.equal(pubA.publishableKey, 'pk_test_alpha_111111');
  assert.equal(pubA.hasSecretKey, true);
  assert.equal(pubA.hasWebhookSecret, true);
  assert.ok(!JSON.stringify(pubA).includes('sk_test_alpha_secret_1111'));
  assert.ok(!JSON.stringify(pubA).includes('whsec_alpha_secret_1111'));

  // Updating publishableKey while leaving secret fields blank preserves existing sealed secrets
  const rotatePub = validateSettings({
    enabledMethods: ['CASH', 'CARD'],
    provider: 'STRIPE',
    paymentWindowMinutes: 20,
    stripe: { publishableKey: 'pk_live_alpha_222222' }
  }, emptyEnv, tenantA);
  assert.deepEqual(rotatePub.errors, {});
  const tenantA2 = { tenantId: 'biz_alpha', payments: rotatePub.value, paymentCredentials: rotatePub.credentialsUpdate };
  const credsA2 = stripeCredentials(tenantA2, emptyEnv);
  assert.equal(credsA2.publishableKey, 'pk_live_alpha_222222');
  assert.equal(credsA2.secretKey, 'sk_test_alpha_secret_1111');
  assert.equal(credsA2.webhookSecret, 'whsec_alpha_secret_1111');

  // Webhook verification uses ONLY tenantA's webhookSecret
  const adapterA = getAdapter('STRIPE', emptyEnv, { tenant: tenantA2 });
  const raw = JSON.stringify({ id: 'evt_tenant_a_1', type: 'payment_intent.succeeded', data: { object: { id: 'pi_a_1', amount_received: 5000, currency: 'inr' } } });
  const goodSig = signStripeWebhook(raw, 'whsec_alpha_secret_1111');
  const otherSig = signStripeWebhook(raw, 'whsec_other_client_9999');
  assert.equal(adapterA.verifyWebhook(Buffer.from(raw), { 'stripe-signature': goodSig }).valid, true);
  assert.equal(adapterA.verifyWebhook(Buffer.from(raw), { 'stripe-signature': otherSig }).valid, false);
});

test('per-business SMS gateway automatically switches dummy OTP off for configured clients only', () => {
  const prodEnv = { NODE_ENV: 'production' };
  const unconfigured = { tenantId: 'biz_dummy', sms: {} };

  // Client with no SMS configured stays on automatic dummy OTP (123456)
  assert.equal(dummyOtpEnabled(prodEnv, unconfigured), true);
  assert.equal(issueOtpCode('9111222333', prodEnv, unconfigured), '123456');
  assert.deepEqual(otpResponseExtras('9111222333', '123456', prodEnv, unconfigured), { otp: '123456', dummy: true });

  // Client configures Twilio in Business Settings
  const twilioSave = validateSmsSettings({
    provider: 'TWILIO',
    twilio: { accountSid: 'AC1234567890abcdef1234567890ab', fromNumber: '+15551234567', authToken: 'twilio_secret_token_9988' }
  }, {});
  assert.deepEqual(twilioSave.errors, {});
  const configured = { tenantId: 'biz_twilio', sms: twilioSave.value };

  const pub = publicSmsSettings(configured, prodEnv);
  assert.equal(pub.provider, 'TWILIO');
  assert.equal(pub.dummyOtpActive, false);
  assert.equal(pub.twilio.hasAuthToken, true);
  assert.ok(!JSON.stringify(pub).includes('twilio_secret_token_9988'));

  assert.equal(resolveSmsConfig(configured, prodEnv).twilio.authToken, 'twilio_secret_token_9988');
  assert.equal(dummyOtpEnabled(prodEnv, configured), false);
  assert.deepEqual(otpResponseExtras('9111222333', '654321', prodEnv, configured), {});
  // Unconfigured client is still in dummy mode!
  assert.equal(dummyOtpEnabled(prodEnv, unconfigured), true);

  // Switching back to NONE re-enables dummy OTP for that business cleanly
  const backOff = validateSmsSettings({ provider: 'NONE' }, configured);
  assert.deepEqual(backOff.errors, {});
  const turnedOff = { tenantId: 'biz_twilio', sms: backOff.value };
  assert.equal(dummyOtpEnabled(prodEnv, turnedOff), true);
});

test('tenantExport.strip removes paymentCredentials and sms secrets cleanly', () => {
  const exported = strip({
    tenantId: 'biz_x',
    name: 'Acme Rides',
    payments: { enabledMethods: ['CASH', 'CARD'], provider: 'STRIPE' },
    paymentCredentials: { stripe: { publishableKey: 'pk_test_1', secretKeyEnc: 'v1:aaa:bbb:ccc' } },
    sms: { provider: 'MSG91', msg91: { templateId: 'tpl1', authKeyEnc: 'v1:ddd:eee:fff' } }
  });
  assert.equal(exported.tenantId, 'biz_x');
  assert.equal('paymentCredentials' in exported, false);
  assert.equal('sms' in exported, false);
});
