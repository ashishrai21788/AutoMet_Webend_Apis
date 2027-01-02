const mongoose = require('../lib/db/mongoose');
const { ROLES } = require('../lib/adminPermissions');

const marketSchema = new mongoose.Schema({
  country: { type: String, trim: true }, // ISO 3166-1 alpha-2
  currency: { type: String, trim: true }, // ISO 4217
  timezone: { type: String, trim: true }, // IANA
  /** The share of each fare the business keeps from its drivers, 0 to 100 (0: drivers receive the whole fare). */
  driverCommissionPercent: { type: Number, default: 0, min: 0, max: 100 }
}, { _id: false });

/** A client of the platform: one white-label app with its own data, admins and settings. */
const tenantSchema = new mongoose.Schema({
  /** The business's appId. Assigned once at creation and never changes. */
  tenantId: { type: String, required: true, unique: true, trim: true, immutable: true },
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, unique: true, trim: true, lowercase: true },
  appName: { type: String, required: true, trim: true },
  packageName: { type: String, required: true, unique: true, trim: true },
  city: { type: String, default: '', trim: true },
  plan: { type: String, enum: ['trial', 'standard', 'enterprise'], default: 'trial' },
  status: { type: String, enum: ['active', 'trial', 'suspended'], default: 'trial', index: true },
  brandColor: { type: String, default: '#f5a300', trim: true },
  supportEmail: { type: String, default: '', trim: true },
  supportPhone: { type: String, default: '', trim: true },
  /** How this business pays its drivers: its share of each fare, the smallest withdrawal (minor units) and whether cash earnings can be withdrawn. */
  payoutSettings: {
    type: new mongoose.Schema({ commissionPercent: { type: Number, default: 0, min: 0, max: 100 }, minWithdrawalMinor: { type: Number, default: 0, min: 0 }, cashWithdrawable: { type: Boolean, default: false }, processingNote: { type: String, default: '', trim: true, maxlength: 140 } }, { _id: false }),
    default: () => ({})
  },
  /** How this business takes payment: { enabledMethods: ['CASH','UPI'], provider, merchantId, commissionRecovery, fundsFlow }. Read through lib/payments/config.js, which supplies the safe defaults (cash only). */
  payments: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  /** Encrypted per-business payment gateway credentials (e.g. Stripe keys/webhook secret). Never returned in plaintext via API. */
  paymentCredentials: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  /** Per-business SMS gateway configuration (MSG91 / Twilio credentials encrypted via lib/secretBox.js). */
  sms: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  /** Weather-based pricing: { enabled, multipliers: { HEAVY_RAIN: 1.3, ... }, maxMultiplier }. Off by default; read through lib/weather.js. */
  weatherPricing: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  /** Surge pricing switch for the whole business: paused stops every surge at once (which rules may surge is set on each fare rule). See lib/surge.js. */
  surgeSettings: {
    type: new mongoose.Schema({ paused: { type: Boolean, default: false } }, { _id: false }),
    default: () => ({})
  },
  /** How fare rule changes reach riders: direct (a save is live at once) or draft (saves wait to be published together). See controllers/pricingController.js. */
  pricingWorkflow: { type: String, enum: ['direct', 'draft'], default: 'direct' },
  // ride chat between a rider and their driver: on unless the business switches it off
  chatEnabled: { type: Boolean, default: true },
  /** 'direct': a saved region or category is live at once; 'draft': it waits as a draft until the drafts are published together */
  setupWorkflow: { type: String, enum: ['direct', 'draft'], default: 'direct' },
  /** Whether drivers may enter a toll when ending a trip, and the most they may enter for one trip (minor units). See lib/tolls.js. */
  tollSettings: {
    type: new mongoose.Schema({ enabled: { type: Boolean, default: false }, maxTollMinor: { type: Number, default: 0, min: 0 } }, { _id: false }),
    default: () => ({})
  },
  /** Smallest build of each app that may still be used (rider, driver); older builds are told to update. See lib/appVersions.js. */
  appVersions: {
    type: new mongoose.Schema({
      rider: { type: new mongoose.Schema({ minVersionCode: { type: Number, default: 0, min: 0 }, message: { type: String, default: '', trim: true, maxlength: 200 }, storeUrl: { type: String, default: '', trim: true, maxlength: 300 } }, { _id: false }), default: () => ({}) },
      driver: { type: new mongoose.Schema({ minVersionCode: { type: Number, default: 0, min: 0 }, message: { type: String, default: '', trim: true, maxlength: 200 }, storeUrl: { type: String, default: '', trim: true, maxlength: 300 } }, { _id: false }), default: () => ({}) }
    }, { _id: false }),
    default: () => ({})
  },
  /** https link to the business's logo, shown in its apps. */
  logoUrl: { type: String, default: '', trim: true },
  /** Operating country of the business; null until the owner completes the first onboarding step. */
  market: { type: marketSchema, default: null },
  /** This business's subscription to the platform: { planId, planName, price, cycle, setupFee, status: 'trialing' | 'active' | 'cancelled', startDate, trialEndsAt, renewalDate, notes } (see lib/revenue.js). null until a plan is assigned. */
  subscription: { type: mongoose.Schema.Types.Mixed, default: null },
  /** who is invoiced: { legalName, gstin, address, stateCode, email } (see lib/revenue.js validateBillingDetails) */
  billingDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  /** Ride rules: { requireEligibleDrivers } (see lib/driverAvailability.js). */
  rideSettings: { type: mongoose.Schema.Types.Mixed, default: {} },
  /** Overrides of which optional documents are mandatory for drivers and vehicles: { driver: {TYPE: bool}, vehicle: {TYPE: bool} }. */
  verificationRequirements: { type: mongoose.Schema.Types.Mixed, default: {} },
  /** The client that owns records created before multi-client support (they carry no tenant tag). */
  isDefault: { type: Boolean, default: false }
}, { timestamps: true, collection: 'tenants' });

const adminUserSchema = new mongoose.Schema({
  adminId: { type: String, required: true, unique: true, trim: true },
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  passwordHash: { type: String, required: true, select: false },
  role: { type: String, enum: ROLES, required: true },
  /** null for super admins. */
  tenantId: { type: String, default: null, index: true },
  active: { type: Boolean, default: true },
  mustChangePassword: { type: Boolean, default: false },
  /** Bumped on logout-everywhere, password change and deactivation; tokens carry the value they were issued with. */
  tokenVersion: { type: Number, default: 0 },
  failedLogins: { type: Number, default: 0 },
  lockUntil: { type: Date, default: null },
  lastLoginAt: { type: Date, default: null },
  /** Forgot-password: only a hash of the emailed token is stored, and it works once until it expires. */
  /** Two-step verification (authenticator app). The secret is stored encrypted; recovery codes only as hashes. */
  totpEnabled: { type: Boolean, default: false },
  totpSecret: { type: String, default: null, select: false },
  totpPending: { type: String, default: null, select: false },
  totpLastStep: { type: Number, default: -1, select: false },
  recoveryHashes: { type: [String], default: [], select: false },
  resetTokenHash: { type: String, default: null, select: false },
  resetTokenExpires: { type: Date, default: null }
}, { timestamps: true, collection: 'admin_users' });

const adminAuditSchema = new mongoose.Schema({
  tenantId: { type: String, default: null, index: true },
  actorId: { type: String, default: null },
  actorEmail: { type: String, default: null },
  action: { type: String, required: true },
  targetType: { type: String, default: null },
  targetId: { type: String, default: null },
  meta: { type: mongoose.Schema.Types.Mixed, default: null },
  ip: { type: String, default: null },
  at: { type: Date, default: Date.now, index: true }
}, { collection: 'admin_audit_logs' });

// Optional retention: set AUDIT_RETENTION_DAYS (at least 90) and entries older than that are deleted by the database itself.
// Unset (the default) keeps everything. Changing the number later needs the old index dropped in MongoDB first.
const retentionDays = Number(process.env.AUDIT_RETENTION_DAYS);
if (Number.isInteger(retentionDays) && retentionDays >= 90) adminAuditSchema.index({ at: 1 }, { expireAfterSeconds: retentionDays * 86400, name: 'audit_retention' });

const Tenant = mongoose.models.Tenant || mongoose.model('Tenant', tenantSchema);
const AdminUser = mongoose.models.AdminUser || mongoose.model('AdminUser', adminUserSchema);
const AdminAudit = mongoose.models.AdminAudit || mongoose.model('AdminAudit', adminAuditSchema);

module.exports = { Tenant, AdminUser, AdminAudit };
