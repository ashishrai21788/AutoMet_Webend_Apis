/**
 * Which outside services this server is configured to use. Only yes/no: values, keys and account names are never read
 * out. "Configured" means the settings are present, not that the service has been exercised successfully.
 */
const { isPostgres } = require('./db/engine');
const { stripeConfigured, mockEnabled } = require('./payments/config');

function integrationStatus(env = process.env, mongoose = require('./db/mongoose')) {
  const has = (...names) => names.every((n) => !!String(env[n] || '').trim());
  const hasMsg91 = has('MSG91_AUTH_KEY', 'MSG91_TEMPLATE_ID');
  const hasTwilio = has('TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER');
  const smsProvider = String(env.SMS_PROVIDER || '').toLowerCase();
  const otpConfigured = (smsProvider === 'msg91' && hasMsg91) || (smsProvider === 'twilio' && hasTwilio) || (!smsProvider && (hasMsg91 || hasTwilio));
  const otpProvider = otpConfigured ? ((smsProvider === 'twilio' || (!hasMsg91 && hasTwilio)) ? 'Twilio' : 'MSG91') : null;
  const stripeOn = stripeConfigured(env);
  const mockOn = mockEnabled(env);
  const payProvider = stripeOn ? 'STRIPE' : mockOn ? 'MOCK' : null;
  return {
    database: { configured: isPostgres ? has('DATABASE_URL') : has('MONGODB_USERNAME', 'MONGODB_PASSWORD', 'MONGODB_CLUSTER') || has('MONGODB_URI'), connected: mongoose.connection.readyState === 1 },
    documentStorage: { provider: 'Cloudinary', configured: has('CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET') },
    pushNotifications: { provider: 'Firebase Cloud Messaging', configured: has('FIREBASE_SERVICE_ACCOUNT_KEY') || has('FIREBASE_SERVICE_ACCOUNT_PATH') },
    adminSecurity: { configured: has('JWT_SECRET') },
    otpDelivery: { provider: otpProvider, configured: otpConfigured },
    payments: { provider: payProvider, configured: Boolean(payProvider) }
  };
}

module.exports = { integrationStatus };
