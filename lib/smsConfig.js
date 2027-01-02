const { seal, open, maskSecret } = require('./secretBox');

const E164_RE = /^\+[1-9]\d{6,14}$/;
const SID_RE = /^AC[a-f0-9]{16,}$/i;

function readEnvSms(env = process.env) {
  const rawProvider = String(env?.SMS_PROVIDER || '').trim().toLowerCase();
  const hasMsg91 = Boolean(env?.MSG91_AUTH_KEY && env?.MSG91_TEMPLATE_ID);
  const hasTwilio = Boolean(env?.TWILIO_ACCOUNT_SID && env?.TWILIO_AUTH_TOKEN && env?.TWILIO_FROM_NUMBER);

  if (rawProvider === 'msg91' || (!rawProvider && hasMsg91)) {
    if (!hasMsg91) return { source: 'none', provider: null, configured: false };
    return {
      source: 'env',
      provider: 'msg91',
      configured: true,
      msg91: {
        authKey: String(env.MSG91_AUTH_KEY).trim(),
        templateId: String(env.MSG91_TEMPLATE_ID).trim(),
        senderId: env.MSG91_SENDER_ID ? String(env.MSG91_SENDER_ID).trim() : null
      }
    };
  }
  if (rawProvider === 'twilio' || (!rawProvider && hasTwilio)) {
    if (!hasTwilio) return { source: 'none', provider: null, configured: false };
    return {
      source: 'env',
      provider: 'twilio',
      configured: true,
      twilio: {
        accountSid: String(env.TWILIO_ACCOUNT_SID).trim(),
        authToken: String(env.TWILIO_AUTH_TOKEN).trim(),
        fromNumber: String(env.TWILIO_FROM_NUMBER).trim()
      }
    };
  }
  return { source: 'none', provider: null, configured: false };
}

/**
 * Resolves the effective SMS gateway configuration for a business (tenant) with safe fallback to global env
 * when the business has not customized its SMS settings.
 */
function resolveSmsConfig(tenant, env = process.env) {
  const sms = tenant && tenant.sms && typeof tenant.sms === 'object' ? tenant.sms : null;
  if (sms) {
    if (sms.provider === 'MSG91') {
      const m = sms.msg91 || {};
      const authKey = open(m.authKeyEnc);
      const templateId = m.templateId ? String(m.templateId).trim() : '';
      if (authKey && templateId) {
        return {
          source: 'tenant',
          provider: 'msg91',
          configured: true,
          msg91: {
            authKey,
            templateId,
            senderId: m.senderId ? String(m.senderId).trim() : null
          }
        };
      }
      return { source: 'tenant', provider: 'msg91', configured: false };
    }
    if (sms.provider === 'TWILIO') {
      const t = sms.twilio || {};
      const authToken = open(t.authTokenEnc);
      const accountSid = t.accountSid ? String(t.accountSid).trim() : '';
      const fromNumber = t.fromNumber ? String(t.fromNumber).trim() : '';
      if (authToken && accountSid && fromNumber) {
        return {
          source: 'tenant',
          provider: 'twilio',
          configured: true,
          twilio: { accountSid, authToken, fromNumber }
        };
      }
      return { source: 'tenant', provider: 'twilio', configured: false };
    }
    if (sms.explicitlyOff === true) {
      return { source: 'tenant', provider: null, configured: false };
    }
  }
  return readEnvSms(env);
}

/** Validates and builds the persisted `tenant.sms` document. Secrets passed as blank keep existing sealed values unless `clearSecrets` is set. */
function validateSmsSettings(input, existingTenant) {
  const errors = {};
  const b = input && typeof input === 'object' ? input : {};
  const prev = existingTenant && existingTenant.sms && typeof existingTenant.sms === 'object' ? existingTenant.sms : {};
  const rawProv = b.provider === null || b.provider === undefined || b.provider === '' ? 'NONE' : String(b.provider).trim().toUpperCase();

  if (!['NONE', 'MSG91', 'TWILIO'].includes(rawProv)) {
    errors.provider = 'Choose Dummy OTP (Off), MSG91, or Twilio';
    return { errors };
  }

  const clearSecrets = b.clearSecrets === true;
  const prevMsg91 = clearSecrets ? {} : (prev.msg91 || {});
  const prevTwilio = clearSecrets ? {} : (prev.twilio || {});

  const nextMsg91Input = b.msg91 && typeof b.msg91 === 'object' ? b.msg91 : {};
  const nextTwilioInput = b.twilio && typeof b.twilio === 'object' ? b.twilio : {};

  const templateId = nextMsg91Input.templateId !== undefined ? String(nextMsg91Input.templateId || '').trim() : String(prevMsg91.templateId || '').trim();
  const senderId = nextMsg91Input.senderId !== undefined ? String(nextMsg91Input.senderId || '').trim() : String(prevMsg91.senderId || '').trim();
  const newAuthKey = nextMsg91Input.authKey !== undefined ? String(nextMsg91Input.authKey || '').trim() : '';

  const accountSid = nextTwilioInput.accountSid !== undefined ? String(nextTwilioInput.accountSid || '').trim() : String(prevTwilio.accountSid || '').trim();
  const fromNumber = nextTwilioInput.fromNumber !== undefined ? String(nextTwilioInput.fromNumber || '').trim() : String(prevTwilio.fromNumber || '').trim();
  const newAuthToken = nextTwilioInput.authToken !== undefined ? String(nextTwilioInput.authToken || '').trim() : '';

  if (rawProv === 'MSG91') {
    if (!templateId) errors['msg91.templateId'] = 'Enter your MSG91 Template ID';
    if (!newAuthKey && !prevMsg91.authKeyEnc) errors['msg91.authKey'] = 'Enter your MSG91 Auth Key';
  }
  if (rawProv === 'TWILIO') {
    if (!accountSid || !SID_RE.test(accountSid)) errors['twilio.accountSid'] = 'Enter a valid Twilio Account SID (starts with AC)';
    if (!fromNumber || !E164_RE.test(fromNumber)) errors['twilio.fromNumber'] = 'Enter the Twilio sender phone in E.164 format (e.g. +15551234567)';
    if (!newAuthToken && !prevTwilio.authTokenEnc) errors['twilio.authToken'] = 'Enter your Twilio Auth Token';
  }

  if (Object.keys(errors).length) return { errors };

  const smsDoc = {
    provider: rawProv === 'NONE' ? null : rawProv,
    explicitlyOff: rawProv === 'NONE',
    msg91: {
      templateId,
      senderId,
      authKeyEnc: newAuthKey ? seal(newAuthKey) : (prevMsg91.authKeyEnc || null),
      authKeyHint: newAuthKey ? maskSecret(newAuthKey) : (prevMsg91.authKeyHint || null)
    },
    twilio: {
      accountSid,
      fromNumber,
      authTokenEnc: newAuthToken ? seal(newAuthToken) : (prevTwilio.authTokenEnc || null),
      authTokenHint: newAuthToken ? maskSecret(newAuthToken) : (prevTwilio.authTokenHint || null)
    },
    updatedAt: new Date().toISOString()
  };

  return { value: smsDoc, errors: {} };
}

/** Safe Admin API response for GET/PUT /api/admin/business/sms-settings (never returns raw or sealed credentials). */
function publicSmsSettings(tenant, env = process.env) {
  const sms = tenant && tenant.sms && typeof tenant.sms === 'object' ? tenant.sms : {};
  const resolved = resolveSmsConfig(tenant, env);
  const m = sms.msg91 || {};
  const t = sms.twilio || {};
  return {
    provider: sms.provider === 'MSG91' || sms.provider === 'TWILIO' ? sms.provider : 'NONE',
    dummyOtpActive: !resolved.configured,
    configured: resolved.configured,
    source: resolved.source,
    msg91: {
      templateId: m.templateId || '',
      senderId: m.senderId || '',
      hasAuthKey: Boolean(m.authKeyEnc),
      authKeyMask: m.authKeyHint || null
    },
    twilio: {
      accountSid: t.accountSid || '',
      fromNumber: t.fromNumber || '',
      hasAuthToken: Boolean(t.authTokenEnc),
      authTokenMask: t.authTokenHint || null
    },
    updatedAt: sms.updatedAt || null
  };
}

module.exports = { resolveSmsConfig, validateSmsSettings, publicSmsSettings };
