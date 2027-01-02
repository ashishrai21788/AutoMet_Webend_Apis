const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const DOMAIN = 'automet-tenant-secret-v1';

function boxKey() {
  const base = process.env.JWT_SECRET;
  if (!base) throw new Error('JWT_SECRET is required to store encrypted business credentials');
  return crypto.createHmac('sha256', base).update(DOMAIN).digest();
}

/** Encrypts a tenant credential with AES-256-GCM. Returns null for empty values. */
function seal(plain) {
  if (plain === undefined || plain === null) return null;
  const text = String(plain).trim();
  if (!text) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, boxKey(), iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}

/** Decrypts a sealed tenant credential. Returns null on missing or unreadable input rather than throwing. */
function open(sealed) {
  if (!sealed || typeof sealed !== 'string') return null;
  const parts = sealed.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const [, iv, tag, data] = parts;
    const d = crypto.createDecipheriv(ALGO, boxKey(), Buffer.from(iv, 'hex'));
    d.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(data, 'hex')), d.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

/** Produces a non-sensitive display mask (prefix + last 4 chars) suitable for Admin UI feedback. */
function maskSecret(plain) {
  const s = plain === undefined || plain === null ? '' : String(plain).trim();
  if (!s) return null;
  if (s.length <= 6) return `••••${s.slice(-2)}`;
  const prefixLen = s.startsWith('sk_') || s.startsWith('pk_') || s.startsWith('rk_')
    ? Math.min(8, Math.max(3, s.indexOf('_', 3) + 1 || 7))
    : s.startsWith('whsec_') ? 6
    : s.startsWith('AC') ? 4
    : 2;
  const keepHead = Math.min(prefixLen, Math.max(0, s.length - 6));
  const head = s.slice(0, keepHead);
  const tail = s.slice(-4);
  return `${head}••••${tail}`;
}

module.exports = { seal, open, maskSecret };
