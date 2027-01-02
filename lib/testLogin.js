/**
 * Fixed sign-in code for named test numbers only.
 *
 * No SMS provider is wired up yet, so a code is generated and stored but never delivered. For the numbers listed in
 * TEST_LOGIN_NUMBERS the code is TEST_LOGIN_OTP instead of a random one, so QA and device testing can sign in.
 * Both variables must be set to override the built-in test accounts below; with neither set, the built-in numbers
 * get the built-in code, and every other number gets a random code. Set TEST_LOGIN_DISABLED=1 to turn the fixed code
 * off entirely. With NODE_ENV=production the built-in accounts are off by themselves: a fixed code works there only when both
 * variables are set on purpose. Numbers are compared on their last 10 digits so
 * "+91 98765 43210", "919876543210" and "9876543210" are the same number.
 */
const crypto = require('crypto');

const last10 = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-10);

// The project's own test accounts (uRide test driver, the demo driver and the test rider).
const DEFAULT_TEST_CODE = '123456';
const DEFAULT_TEST_NUMBERS = ['9876500001', '9876543210', '1234567891'];

function hasSmsGateway(env = process.env) {
  const provider = String(env.SMS_PROVIDER || '').trim().toLowerCase();
  if (provider === 'msg91') return Boolean(String(env.MSG91_AUTH_KEY || '').trim() && String(env.MSG91_TEMPLATE_ID || '').trim());
  if (provider === 'twilio') return Boolean(String(env.TWILIO_ACCOUNT_SID || '').trim() && String(env.TWILIO_AUTH_TOKEN || '').trim() && String(env.TWILIO_FROM_NUMBER || '').trim());
  return false;
}

/**
 * Dummy OTP mode is active whenever no real SMS gateway is configured (unless DUMMY_OTP_DISABLED=1).
 * Once SMS_PROVIDER (MSG91 or Twilio with valid credentials) is configured, dummy OTP automatically turns off.
 */
function dummyOtpEnabled(env = process.env) {
  if (String(env.DUMMY_OTP_DISABLED || '').trim() === '1') return false;
  return !hasSmsGateway(env);
}

function testLoginConfig(env = process.env) {
  if (String(env.TEST_LOGIN_DISABLED || '').trim() === '1') return null;
  const code = String(env.TEST_LOGIN_OTP || '').trim();
  const numbers = String(env.TEST_LOGIN_NUMBERS || '')
    .split(',')
    .map(last10)
    .filter((n) => n.length === 10);
  if (/^[0-9]{6}$/.test(code) && numbers.length > 0) return { code, numbers: new Set(numbers) };
  // nothing (valid) configured: the built-in test accounts, but never in production, where the code is published in this repository
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') return null;
  return { code: DEFAULT_TEST_CODE, numbers: new Set(DEFAULT_TEST_NUMBERS) };
}

/** A fresh 6-digit sign-in code for [phone]: the fixed test code for allow-listed numbers, otherwise random. */
function generateOtp(phone, env = process.env) {
  const cfg = testLoginConfig(env);
  if (cfg && cfg.numbers.has(last10(phone))) return cfg.code;
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * The fixed code for an allow-listed number, else undefined. Login responses include it for those numbers only, so a
 * test device can fill the code in by itself (the apps already read data.otp.otp); other numbers never see a code.
 */
function testCodeFor(phone, env = process.env) {
  const cfg = testLoginConfig(env);
  return cfg && cfg.numbers.has(last10(phone)) ? cfg.code : undefined;
}

/**
 * Issues an OTP for auth endpoints: uses allow-listed test code if configured, else dummy code ('123456' or DUMMY_OTP_CODE)
 * whenever no real SMS gateway is configured, else a cryptographic random 6-digit code.
 */
function issueOtpCode(phone, env = process.env) {
  const fixed = testCodeFor(phone, env);
  if (fixed) return fixed;
  if (dummyOtpEnabled(env)) {
    const dummyCode = String(env.DUMMY_OTP_CODE || '').trim();
    return /^[0-9]{6}$/.test(dummyCode) ? dummyCode : DEFAULT_TEST_CODE;
  }
  return crypto.randomInt(100000, 1000000).toString();
}

/** Response extras for data.otp: includes otp code when allow-listed or running in dummy OTP mode (no SMS gateway yet). */
function otpResponseExtras(phone, otp, env = process.env) {
  const fixed = testCodeFor(phone, env);
  if (fixed) return { otp: fixed };
  if (dummyOtpEnabled(env) && otp) return { otp: String(otp), dummy: true };
  return {};
}

module.exports = { generateOtp, testCodeFor, testLoginConfig, last10, hasSmsGateway, dummyOtpEnabled, issueOtpCode, otpResponseExtras };
