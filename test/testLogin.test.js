const test = require('node:test');
const assert = require('node:assert/strict');
const { generateOtp, testLoginConfig, testCodeFor, last10, dummyOtpEnabled, issueOtpCode, otpResponseExtras } = require('../lib/testLogin');

const env = { TEST_LOGIN_OTP: '246810', TEST_LOGIN_NUMBERS: '9876543210, +91 91234 56789' };

test('allow-listed numbers get the fixed code, in any common format', () => {
  assert.equal(generateOtp('9876543210', env), '246810');
  assert.equal(generateOtp('+919876543210', env), '246810');
  assert.equal(generateOtp('91 23456789'.replace(' ', '12345'), env).length, 6);
  assert.equal(generateOtp('+91 91234 56789', env), '246810');
});

test('other numbers get a random six-digit code', () => {
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const otp = generateOtp('9000000000', env);
    assert.match(otp, /^[0-9]{6}$/);
    seen.add(otp);
  }
  assert.ok(seen.size > 1, 'random codes should vary');
  assert.notEqual(generateOtp('9000000000', env), '246810x');
});

test('without valid variables only the built-in test accounts get the built-in code', () => {
  for (const bad of [{}, { TEST_LOGIN_OTP: '246810' }, { TEST_LOGIN_NUMBERS: '9000000000' },
    { TEST_LOGIN_OTP: '12345', TEST_LOGIN_NUMBERS: '9000000000' }, { TEST_LOGIN_OTP: '246810', TEST_LOGIN_NUMBERS: '12345' }]) {
    const cfg = testLoginConfig(bad);
    assert.equal(cfg.code, '123456');
    assert.ok(cfg.numbers.has('9876500001'));
    assert.ok(!cfg.numbers.has('9000000000'));
  }
});

test('TEST_LOGIN_DISABLED=1 turns the fixed code off', () => {
  assert.equal(testLoginConfig({ TEST_LOGIN_DISABLED: '1' }), null);
  assert.equal(testLoginConfig({ TEST_LOGIN_DISABLED: '1', TEST_LOGIN_OTP: '246810', TEST_LOGIN_NUMBERS: '9876543210' }), null);
});

test('last10 normalises phone formats', () => {
  assert.equal(last10('+91 98765-43210'), '9876543210');
  assert.equal(last10(null), '');
});

test('testCodeFor returns the code for allow-listed numbers only', () => {
  const { testCodeFor } = require('../lib/testLogin');
  assert.equal(testCodeFor('+91 98765 43210', env), '246810');
  assert.equal(testCodeFor('9000000000', env), undefined);
  assert.equal(testCodeFor('9876543210', {}), '123456');
  assert.equal(testCodeFor('9000000000', {}), undefined);
  assert.equal(testCodeFor('9876543210', { TEST_LOGIN_DISABLED: '1' }), undefined);
});

// ---- production must never accept a published code by default
test('in production the built-in test accounts are off: nothing configured means no fixed code at all', () => {
  const prod = { NODE_ENV: 'production' };
  assert.equal(testLoginConfig(prod), null);
  assert.notEqual(generateOtp('9876500001', prod), '123456');
  assert.equal(testCodeFor('9876543210', prod), undefined);
  // a half-set configuration is still nothing
  assert.equal(testLoginConfig({ ...prod, TEST_LOGIN_OTP: '246810' }), null);
  assert.equal(testLoginConfig({ ...prod, TEST_LOGIN_NUMBERS: '9876543210' }), null);
});

test('in production a fixed code still works when both variables are set on purpose, and only for those numbers', () => {
  const prod = { NODE_ENV: 'production', TEST_LOGIN_OTP: '246810', TEST_LOGIN_NUMBERS: '9000000042' };
  assert.equal(generateOtp('9000000042', prod), '246810');
  assert.notEqual(generateOtp('9876500001', prod), '123456', 'the built-in accounts stay off');
  assert.equal(testLoginConfig({ ...prod, TEST_LOGIN_DISABLED: '1' }), null, 'and the switch still turns it all off');
});

test('outside production (development, tests, the lab) the built-in accounts keep working', () => {
  assert.equal(generateOtp('9876500001', { NODE_ENV: 'development' }), '123456');
  assert.equal(generateOtp('9876500001', {}), '123456');
});

test('dummy OTP mode activates automatically when no SMS gateway is configured and turns off once MSG91 or Twilio is configured', () => {
  const noSmsProd = { NODE_ENV: 'production' };
  assert.equal(dummyOtpEnabled(noSmsProd), true);
  assert.equal(issueOtpCode('9111222333', noSmsProd), '123456');
  assert.deepEqual(otpResponseExtras('9111222333', '123456', noSmsProd), { otp: '123456', dummy: true });

  const msg91Prod = { NODE_ENV: 'production', SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k', MSG91_TEMPLATE_ID: 't' };
  assert.equal(dummyOtpEnabled(msg91Prod), false);
  assert.match(issueOtpCode('9111222333', msg91Prod), /^[0-9]{6}$/);
  assert.deepEqual(otpResponseExtras('9111222333', '654321', msg91Prod), {});

  const twilioProd = { NODE_ENV: 'production', SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM_NUMBER: '+15005550006' };
  assert.equal(dummyOtpEnabled(twilioProd), false);
  assert.deepEqual(otpResponseExtras('9111222333', '654321', twilioProd), {});
});
