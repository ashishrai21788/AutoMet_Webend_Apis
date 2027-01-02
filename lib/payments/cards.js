/**
 * Saved-card vault service powered by Stripe SetupIntents + PaymentMethods.
 *
 * Security & PCI boundaries:
 *  - Raw PAN/CVC never touches this server; the client tokenizes directly with Stripe SDK using SetupIntent `clientSecret`.
 *  - Only masked metadata (brand, last4, expMonth, expYear, fingerprint) + opaque `pm_...` / `cus_...` IDs are persisted.
 *  - Every read/update/delete validates `{ tenantId, userId, cardId }`.
 */
const crypto = require('crypto');
const { RiderStripeCustomer, RiderSavedCard, Payment } = require('../../models/paymentModels');
const { TripDetails } = require('../../models/tripDetailsModel');
const { createModel } = require('../../models/dynamicModel');
const { stripePublishableKey, tenantPayments } = require('./config');
const { getAdapter } = require('./adapters');
const svc = require('./service');

const { err, loadTenant } = svc;
const newId = (p) => `${p}_${crypto.randomBytes(8).toString('hex')}`;
const lean = (d) => (d && d.toObject ? d.toObject() : d);

function stripeAdapterOrThrow(cfg, env, adapterOverride, tenant = null) {
  if (adapterOverride) return adapterOverride;
  if (cfg.provider !== 'STRIPE' || !cfg.enabledMethods.includes('CARD')) {
    throw err('CARD_NOT_ENABLED', 'Card payments are not enabled for this business', 403);
  }
  return getAdapter('STRIPE', env, { tenant });
}

function publicCard(c) {
  if (!c) return null;
  return {
    card_id: c.cardId,
    brand: c.brand || 'card',
    last4: c.last4,
    exp_month: c.expMonth,
    exp_year: c.expYear,
    funding: c.funding || null,
    holder_name: c.holderName || null,
    is_default: !!c.isDefault,
    created_at: c.createdAt
  };
}

/** Find or create the rider's Stripe Customer for this tenant. */
async function ensureCustomer({ tenantId, userId, env = process.env, adapter: adapterOverride = null }) {
  const existing = lean(await RiderStripeCustomer.findOne({ tenantId, userId: String(userId) }).lean());
  if (existing) return existing.stripeCustomerId;

  const tenant = await loadTenant(tenantId);
  const adapter = stripeAdapterOrThrow(tenantPayments(tenant), env, adapterOverride, tenant);
  let riderProfile = null;
  try {
    riderProfile = await createModel('users').findOne({ userId: String(userId) }).lean();
  } catch (_) { riderProfile = null; }

  const customer = await adapter.createCustomer({
    tenantId,
    userId: String(userId),
    name: riderProfile && riderProfile.name ? riderProfile.name : undefined,
    email: riderProfile && riderProfile.email ? riderProfile.email : undefined,
    phone: riderProfile && (riderProfile.phoneNumber || riderProfile.phone) ? (riderProfile.phoneNumber || riderProfile.phone) : undefined,
    idempotencyKey: `cus:${tenantId}:${userId}`
  });

  try {
    await RiderStripeCustomer.create({ tenantId, userId: String(userId), stripeCustomerId: customer.id });
    return customer.id;
  } catch (e) {
    if (e && e.code === 11000) {
      const again = lean(await RiderStripeCustomer.findOne({ tenantId, userId: String(userId) }).lean());
      if (again) return again.stripeCustomerId;
    }
    throw e;
  }
}

/** Create a SetupIntent + EphemeralKey so the Rider App can securely collect & validate a card via Stripe SDK. */
async function createSetupSession({ tenantId, userId, env = process.env, adapter: adapterOverride = null }) {
  const tenant = await loadTenant(tenantId);
  const cfg = tenantPayments(tenant);
  const adapter = stripeAdapterOrThrow(cfg, env, adapterOverride, tenant);
  const pubKey = stripePublishableKey(env, tenant);
  if (!pubKey && !adapterOverride) throw err('STRIPE_NOT_CONFIGURED', 'Stripe publishable key is missing', 503);

  const customerId = await ensureCustomer({ tenantId, userId, env, adapter });
  const [setupIntent, eph] = await Promise.all([
    adapter.createSetupIntent({ customerId, tenantId, userId }),
    adapter.createEphemeralKey({ customerId })
  ]);

  return {
    setup_intent_id: setupIntent.id,
    client_secret: setupIntent.clientSecret,
    customer_id: customerId,
    ephemeral_key: eph.secret,
    publishable_key: pubKey
  };
}

/** Verify a completed SetupIntent with Stripe and store masked card metadata (idempotent + fingerprint deduped). */
async function confirmSetup({ tenantId, userId, setupIntentId, holderName = null, makeDefault = null, env = process.env, adapter: adapterOverride = null }) {
  const siId = String(setupIntentId || '').trim();
  if (!siId) throw err('BAD_REQUEST', 'setup_intent_id is required', 400);

  const tenant = await loadTenant(tenantId);
  const adapter = stripeAdapterOrThrow(tenantPayments(tenant), env, adapterOverride, tenant);
  const rec = lean(await RiderStripeCustomer.findOne({ tenantId, userId: String(userId) }).lean());
  if (!rec) throw err('NOT_FOUND', 'Stripe customer not initialized for this rider', 404);

  const si = await adapter.retrieveSetupIntent(siId);
  if (!si || si.status !== 'succeeded') {
    throw err('CARD_VALIDATION_INCOMPLETE', 'Card validation has not succeeded yet. Please finish verification.', 409);
  }
  const pmObj = typeof si.payment_method === 'object' && si.payment_method ? si.payment_method : null;
  const paymentMethodId = pmObj ? pmObj.id : String(si.payment_method || '');
  if (!paymentMethodId) throw err('CARD_MISSING', 'No payment method found on SetupIntent', 409);

  const siCustomer = typeof si.customer === 'object' && si.customer ? si.customer.id : si.customer;
  if (siCustomer && siCustomer !== rec.stripeCustomerId) {
    throw err('FORBIDDEN', 'This SetupIntent does not belong to your account', 403);
  }

  const pm = pmObj && pmObj.card ? pmObj : await adapter.retrievePaymentMethod(paymentMethodId);
  if (!pm || pm.type !== 'card' || !pm.card) {
    throw err('UNSUPPORTED_CARD', 'Only card payment methods can be saved', 400);
  }
  if (pm.customer && pm.customer !== rec.stripeCustomerId) {
    throw err('FORBIDDEN', 'This card belongs to another customer', 403);
  }

  const fingerprint = pm.card.fingerprint || null;
  const existingCards = ((await RiderSavedCard.find({ tenantId, userId: String(userId) }).lean()) || []).map(lean);
  const duplicate = existingCards.find((c) => c.paymentMethodId === paymentMethodId || (fingerprint && c.fingerprint && c.fingerprint === fingerprint));
  if (duplicate) {
    if (duplicate.paymentMethodId !== paymentMethodId) {
      // Remove duplicate PaymentMethod created on Stripe so customer wallet doesn't bloat
      try { await adapter.detachPaymentMethod(paymentMethodId); } catch (_) { /* best effort */ }
    }
    const updated = lean(await RiderSavedCard.findOneAndUpdate(
      { tenantId, cardId: duplicate.cardId },
      {
        $set: {
          brand: pm.card.brand || duplicate.brand,
          last4: pm.card.last4 || duplicate.last4,
          expMonth: pm.card.exp_month || duplicate.expMonth,
          expYear: pm.card.exp_year || duplicate.expYear,
          funding: pm.card.funding || duplicate.funding,
          holderName: holderName ? String(holderName).trim().slice(0, 80) : (pm.billing_details && pm.billing_details.name) || duplicate.holderName,
          updatedAt: new Date()
        }
      },
      { new: true }
    ));
    if (makeDefault === true && updated && !updated.isDefault) {
      return { card: await setDefaultCard({ tenantId, userId, cardId: updated.cardId }), duplicate: true };
    }
    return { card: updated, duplicate: true };
  }

  const shouldDefault = makeDefault === true || existingCards.length === 0;
  let created;
  try {
    created = lean(await RiderSavedCard.create({
      tenantId,
      cardId: newId('card'),
      userId: String(userId),
      stripeCustomerId: rec.stripeCustomerId,
      paymentMethodId,
      brand: pm.card.brand || 'card',
      last4: pm.card.last4,
      expMonth: pm.card.exp_month,
      expYear: pm.card.exp_year,
      funding: pm.card.funding || null,
      country: pm.card.country || null,
      holderName: holderName ? String(holderName).trim().slice(0, 80) : (pm.billing_details && pm.billing_details.name) || null,
      fingerprint,
      isDefault: shouldDefault
    }));
  } catch (e) {
    if (e && e.code === 11000) {
      const existing = lean(await RiderSavedCard.findOne({ tenantId, userId: String(userId), paymentMethodId }).lean());
      if (existing) return { card: existing, duplicate: true };
    }
    throw e;
  }

  if (shouldDefault) {
    await RiderSavedCard.updateMany(
      { tenantId, userId: String(userId), isDefault: true, cardId: { $ne: created.cardId } },
      { $set: { isDefault: false, updatedAt: new Date() } }
    );
  }

  return { card: created, duplicate: false };
}

async function listCards({ tenantId, userId }) {
  const rows = ((await RiderSavedCard.find({ tenantId, userId: String(userId) }).lean()) || []).map(lean);
  rows.sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault) || new Date(b.createdAt) - new Date(a.createdAt));
  return rows;
}

async function findOwnedCard({ tenantId, userId, cardId = null }) {
  if (cardId) {
    const exact = lean(await RiderSavedCard.findOne({ tenantId, userId: String(userId), cardId: String(cardId) }).lean());
    if (!exact) throw err('CARD_NOT_FOUND', 'Saved card not found', 404);
    return exact;
  }
  const cards = await listCards({ tenantId, userId });
  return cards.find((c) => c.isDefault) || cards[0] || null;
}

async function setDefaultCard({ tenantId, userId, cardId }) {
  const target = await findOwnedCard({ tenantId, userId, cardId });
  await RiderSavedCard.updateMany({ tenantId, userId: String(userId), isDefault: true }, { $set: { isDefault: false, updatedAt: new Date() } });
  return lean(await RiderSavedCard.findOneAndUpdate(
    { tenantId, userId: String(userId), cardId: target.cardId },
    { $set: { isDefault: true, updatedAt: new Date() } },
    { new: true }
  ));
}

async function deleteCard({ tenantId, userId, cardId, env = process.env, adapter: adapterOverride = null }) {
  const card = await findOwnedCard({ tenantId, userId, cardId });
  const activeTrip = await TripDetails.findOne({
    tenant_id: tenantId,
    user_id: String(userId),
    payment_method_id: card.cardId,
    status: { $in: ['REQUESTED', 'ACCEPTED', 'DRIVER_ON_THE_WAY', 'ARRIVED', 'ON_GOING'] }
  }).lean();
  if (activeTrip) {
    throw err('CARD_IN_USE', 'Finish your current ride before removing this card', 409);
  }
  const openPayment = await Payment.findOne({
    tenantId,
    riderId: String(userId),
    savedCardId: card.cardId,
    status: { $in: ['CREATED', 'PENDING'] }
  }).lean();
  if (openPayment) {
    throw err('CARD_IN_USE', 'Finish the pending card payment before removing this card', 409);
  }
  const tenant = await loadTenant(tenantId);
  const cfg = tenantPayments(tenant);

  if (cfg.provider === 'STRIPE' || adapterOverride) {
    const adapter = adapterOverride || getAdapter('STRIPE', env, { tenant });
    try {
      await adapter.detachPaymentMethod(card.paymentMethodId);
    } catch (e) {
      if (e && e.stripeCode !== 'resource_missing') throw e;
    }
  }

  await RiderSavedCard.deleteOne({ tenantId, userId: String(userId), cardId: card.cardId });

  // Promote the newest remaining card to default if the deleted one was default.
  let nextDefault = null;
  if (card.isDefault) {
    const remaining = await listCards({ tenantId, userId });
    if (remaining.length > 0) {
      nextDefault = lean(await RiderSavedCard.findOneAndUpdate(
        { tenantId, userId: String(userId), cardId: remaining[0].cardId },
        { $set: { isDefault: true, updatedAt: new Date() } },
        { new: true }
      ));
    }
  }
  return { deletedCardId: card.cardId, nextDefaultCardId: nextDefault ? nextDefault.cardId : null };
}

module.exports = {
  publicCard,
  ensureCustomer,
  createSetupSession,
  confirmSetup,
  listCards,
  findOwnedCard,
  setDefaultCard,
  deleteCard
};
