process.env.JWT_SECRET = 'test-secret-for-stripe-payments';
process.env.NODE_ENV = 'test';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_key_for_unit_tests';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake_key_for_unit_tests';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_0123456789';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createFakeDb } = require('./helpers/fakeDb');

const db = createFakeDb();
db.install();

const config = require('../lib/payments/config');
const createStripeAdapter = require('../lib/payments/adapters/stripe');
const cards = require('../lib/payments/cards');
const svc = require('../lib/payments/service');
const refunds = require('../lib/payments/refunds');
const ledger = require('../lib/ledger');
const payCtrl = require('../controllers/paymentsController');

const MODELS = [
  'Tenant', 'TripDetails', 'Payment', 'PaymentEvent', 'PaymentRefund', 'PaymentDiscrepancy',
  'LedgerTxn', 'AdminAudit', 'User', 'Driver', 'RiderStripeCustomer', 'RiderSavedCard'
];

const earn = (fare) => ({
  fareMinor: fare,
  feeMinor: Math.round(fare * 0.15),
  netMinor: fare - Math.round(fare * 0.15),
  percent: 15,
  currency: 'INR'
});

function signStripeWebhook(rawBody, secret = process.env.STRIPE_WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const payload = `${ts}.${rawBody}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function makeFakeStripeServer() {
  let seq = 1;
  const state = {
    customers: new Map(),
    setupIntents: new Map(),
    paymentMethods: new Map(),
    paymentIntents: new Map(),
    refunds: new Map(),
    detached: [],
    nextPaymentBehavior: 'succeed', // 'succeed' | 'requires_action' | 'decline'
    calls: []
  };

  function seedSetupIntent({ id, customer, paymentMethodId, brand = 'visa', last4 = '4242', expMonth = 12, expYear = 2029, fingerprint = 'fp_visa_4242', status = 'succeeded' }) {
    const pm = {
      id: paymentMethodId,
      object: 'payment_method',
      customer,
      type: 'card',
      billing_details: { name: 'Riya Rider' },
      card: { brand, last4, exp_month: expMonth, exp_year: expYear, funding: 'credit', country: 'IN', fingerprint }
    };
    state.paymentMethods.set(pm.id, pm);
    state.setupIntents.set(id, {
      id,
      object: 'setup_intent',
      client_secret: `${id}_secret_${seq++}`,
      customer,
      status,
      payment_method: status === 'succeeded' ? pm : null
    });
  }

  async function transport({ method, path, headers, body }) {
    state.calls.push({ method, path, headers, body });
    const qIndex = path.indexOf('?');
    const cleanPath = qIndex >= 0 ? path.slice(0, qIndex) : path;
    const form = new URLSearchParams(body || '');

    if (method === 'POST' && cleanPath === '/v1/customers') {
      const cus = { id: `cus_test_${seq++}`, object: 'customer', name: form.get('name') || null };
      state.customers.set(cus.id, cus);
      return { status: 200, body: cus };
    }
    if (method === 'POST' && cleanPath === '/v1/ephemeral_keys') {
      return { status: 200, body: { id: `ephkey_${seq++}`, secret: `ek_test_${seq++}` } };
    }
    if (method === 'POST' && cleanPath === '/v1/setup_intents') {
      const id = `seti_test_${seq++}`;
      const si = { id, object: 'setup_intent', client_secret: `${id}_secret_abc`, customer: form.get('customer'), status: 'requires_payment_method', payment_method: null };
      state.setupIntents.set(id, si);
      return { status: 200, body: si };
    }
    if (method === 'GET' && cleanPath.startsWith('/v1/setup_intents/')) {
      const id = decodeURIComponent(cleanPath.replace('/v1/setup_intents/', ''));
      const si = state.setupIntents.get(id);
      return si ? { status: 200, body: si } : { status: 404, body: { error: { message: 'Missing setup intent', code: 'resource_missing' } } };
    }
    if (method === 'GET' && cleanPath.startsWith('/v1/payment_methods/')) {
      const id = decodeURIComponent(cleanPath.replace('/v1/payment_methods/', ''));
      const pm = state.paymentMethods.get(id);
      return pm ? { status: 200, body: pm } : { status: 404, body: { error: { message: 'Missing PM', code: 'resource_missing' } } };
    }
    if (method === 'POST' && /^\/v1\/payment_methods\/[^/]+\/detach$/.test(cleanPath)) {
      const id = decodeURIComponent(cleanPath.split('/')[3]);
      state.detached.push(id);
      const pm = state.paymentMethods.get(id);
      if (pm) pm.customer = null;
      return { status: 200, body: pm || { id, customer: null } };
    }
    if (method === 'POST' && cleanPath === '/v1/payment_intents') {
      const id = `pi_test_${seq++}`;
      const amount = Number(form.get('amount'));
      const currency = form.get('currency') || 'inr';
      const customer = form.get('customer') || null;
      const paymentMethod = form.get('payment_method') || null;
      const offSession = form.get('off_session') === 'true';

      if (state.nextPaymentBehavior === 'decline') {
        return { status: 402, body: { error: { code: 'card_declined', message: 'Your card was declined.' } } };
      }
      if (state.nextPaymentBehavior === 'requires_action') {
        const pi = {
          id,
          object: 'payment_intent',
          amount,
          amount_received: 0,
          currency,
          customer,
          payment_method: paymentMethod,
          client_secret: `${id}_secret_3ds`,
          status: 'requires_action',
          next_action: { type: 'use_stripe_sdk' }
        };
        state.paymentIntents.set(id, pi);
        if (offSession) {
          return {
            status: 402,
            body: {
              error: {
                code: 'authentication_required',
                message: 'This transaction requires authentication.',
                payment_intent: pi
              }
            }
          };
        }
        return { status: 200, body: pi };
      }

      const chargeId = `ch_test_${seq++}`;
      const pi = {
        id,
        object: 'payment_intent',
        amount,
        amount_received: amount,
        currency,
        customer,
        payment_method: paymentMethod,
        client_secret: `${id}_secret_ok`,
        status: 'succeeded',
        latest_charge: chargeId
      };
      state.paymentIntents.set(id, pi);
      return { status: 200, body: pi };
    }
    if (method === 'GET' && cleanPath.startsWith('/v1/payment_intents/')) {
      const id = decodeURIComponent(cleanPath.replace('/v1/payment_intents/', ''));
      const pi = state.paymentIntents.get(id);
      return pi ? { status: 200, body: pi } : { status: 404, body: { error: { message: 'Missing PI', code: 'resource_missing' } } };
    }
    if (method === 'POST' && cleanPath === '/v1/refunds') {
      const id = `re_test_${seq++}`;
      const r = { id, object: 'refund', amount: Number(form.get('amount')), status: 'succeeded' };
      state.refunds.set(id, r);
      return { status: 200, body: r };
    }
    return { status: 404, body: { error: { message: `Unhandled ${method} ${cleanPath}` } } };
  }

  return { state, transport, seedSetupIntent };
}

async function reset() {
  for (const m of MODELS) db[m].rows.length = 0;
  for (const m of MODELS) await db[m].find({});
  await db.Tenant.create({
    tenantId: 't1',
    name: 'AutoMet',
    slug: 'automet',
    appName: 'AutoMet',
    packageName: 'in.automet.user',
    isDefault: true,
    payments: { enabledMethods: ['CASH', 'CARD'], provider: 'STRIPE', commissionRecovery: 'DEDUCT_FROM_PAYABLE', paymentWindowMinutes: 15 }
  });
  await db.User.create({ userId: 'U1', tenantId: 't1', name: 'Riya Rider', phone: '+919800000001' });
  await db.User.create({ userId: 'U2', tenantId: 't1', name: 'Other Rider', phone: '+919800000002' });
  await db.Driver.create({ driverId: 'D1', tenantId: 't1', name: 'Dev Driver', phone: '+919800000010' });
  await db.TripDetails.create({
    trip_id: 'T_CARD_1',
    request_id: 'R_CARD_1',
    tenant_id: 't1',
    user_id: 'U1',
    driver_id: 'D1',
    status: 'COMPLETED',
    payment_mode: 'CARD',
    payment_status: 'UNPAID',
    timeout_at: new Date(),
    driver_earning: earn(30000)
  });
}

test('Stripe config validates usable providers and card settings', () => {
  assert.equal(config.usableProviders({}).includes('STRIPE'), false);
  assert.equal(config.usableProviders(process.env).includes('STRIPE'), true);

  const ok = config.validateSettings({ enabledMethods: ['CASH', 'CARD'], provider: 'STRIPE', commissionRecovery: 'DEDUCT_FROM_PAYABLE', paymentWindowMinutes: 15 }, process.env);
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(ok.value.enabledMethods, ['CASH', 'CARD']);
  assert.equal(ok.value.provider, 'STRIPE');

  const noStripe = config.validateSettings({ enabledMethods: ['CASH', 'CARD'], provider: 'STRIPE' }, {});
  assert.match(noStripe.errors.provider, /not available yet/);

  const wrongProvider = config.validateSettings({ enabledMethods: ['CASH', 'CARD'], provider: 'MOCK' }, { PAYMENTS_MOCK_ENABLED: '1' });
  assert.deepEqual(wrongProvider.errors, {});
});

test('Stripe webhook signature rejects tampered payloads and expired timestamps', () => {
  const fixedNow = 1700000000;
  const adapter = createStripeAdapter(process.env, { clock: () => fixedNow });
  const raw = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded', created: fixedNow, data: { object: { id: 'pi_1', object: 'payment_intent', amount_received: 30000, currency: 'inr', latest_charge: 'ch_1' } } });

  const goodSig = signStripeWebhook(raw, process.env.STRIPE_WEBHOOK_SECRET, fixedNow);
  assert.equal(adapter.verifyWebhook(Buffer.from(raw), { 'stripe-signature': goodSig }).valid, true);
  assert.equal(adapter.verifyWebhook(Buffer.from(raw + ' '), { 'stripe-signature': goodSig }).valid, false);
  assert.equal(adapter.verifyWebhook(Buffer.from(raw), { 'stripe-signature': signStripeWebhook(raw, 'wrong_secret', fixedNow) }).valid, false);
  assert.equal(adapter.verifyWebhook(Buffer.from(raw), { 'stripe-signature': signStripeWebhook(raw, process.env.STRIPE_WEBHOOK_SECRET, fixedNow - 600) }).valid, false);
});

test('Saved cards lifecycle: SetupIntent verification, dedupe, default selection, ownership, and delete + detach', async () => {
  await reset();
  const fake = makeFakeStripeServer();
  const adapter = createStripeAdapter(process.env, { transport: fake.transport });

  const sess1 = await cards.createSetupSession({ tenantId: 't1', userId: 'U1', adapter });
  assert.ok(sess1.setup_intent_id.startsWith('seti_'));
  assert.ok(sess1.customer_id.startsWith('cus_'));
  assert.ok(sess1.ephemeral_key.startsWith('ek_'));
  assert.equal(sess1.publishable_key, process.env.STRIPE_PUBLISHABLE_KEY);

  // Incomplete SetupIntent cannot be saved
  await assert.rejects(() => cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sess1.setup_intent_id, adapter }), /CARD_VALIDATION_INCOMPLETE|not succeeded/i);

  // Verified SetupIntent saves masked Visa 4242 as default card
  fake.seedSetupIntent({ id: sess1.setup_intent_id, customer: sess1.customer_id, paymentMethodId: 'pm_visa_1', brand: 'visa', last4: '4242', fingerprint: 'fp_visa_4242' });
  const saved1 = await cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sess1.setup_intent_id, adapter });
  assert.equal(saved1.duplicate, false);
  assert.equal(saved1.card.last4, '4242');
  assert.equal(saved1.card.brand, 'visa');
  assert.equal(saved1.card.isDefault, true);

  // Same fingerprint added again deduplicates and detaches extra PaymentMethod on Stripe
  const sessDup = await cards.createSetupSession({ tenantId: 't1', userId: 'U1', adapter });
  fake.seedSetupIntent({ id: sessDup.setup_intent_id, customer: sessDup.customer_id, paymentMethodId: 'pm_visa_dup', brand: 'visa', last4: '4242', fingerprint: 'fp_visa_4242' });
  const dupRes = await cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sessDup.setup_intent_id, adapter });
  assert.equal(dupRes.duplicate, true);
  assert.equal(dupRes.card.cardId, saved1.card.cardId);
  assert.equal(fake.state.detached.includes('pm_visa_dup'), true);

  // Second distinct card (Mastercard 5555), promoted to default
  const sess2 = await cards.createSetupSession({ tenantId: 't1', userId: 'U1', adapter });
  fake.seedSetupIntent({ id: sess2.setup_intent_id, customer: sess2.customer_id, paymentMethodId: 'pm_mc_2', brand: 'mastercard', last4: '5555', fingerprint: 'fp_mc_5555' });
  const saved2 = await cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sess2.setup_intent_id, makeDefault: true, adapter });
  assert.equal(saved2.card.isDefault, true);

  const list = await cards.listCards({ tenantId: 't1', userId: 'U1' });
  assert.equal(list.length, 2);
  assert.equal(list[0].cardId, saved2.card.cardId);

  // Another rider cannot delete U1's card
  await assert.rejects(() => cards.deleteCard({ tenantId: 't1', userId: 'U2', cardId: saved2.card.cardId, adapter }), /Saved card not found/);

  // Delete default card -> detached on Stripe & first card promoted back to default
  const del = await cards.deleteCard({ tenantId: 't1', userId: 'U1', cardId: saved2.card.cardId, adapter });
  assert.equal(del.deletedCardId, saved2.card.cardId);
  assert.equal(del.nextDefaultCardId, saved1.card.cardId);
  assert.equal(fake.state.detached.includes('pm_mc_2'), true);

  const afterDel = await cards.listCards({ tenantId: 't1', userId: 'U1' });
  assert.equal(afterDel.length, 1);
  assert.equal(afterDel[0].cardId, saved1.card.cardId);
  assert.equal(afterDel[0].isDefault, true);
});

async function withFakeHttps(transportFn, run) {
  const origRequest = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = (c) => { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); };
    req.destroy = () => {};
    req.end = () => {
      const body = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(transportFn({ method: opts.method, path: opts.path, headers: opts.headers || {}, body }))
        .then(({ status, body: resJson }) => {
          const res = new EventEmitter();
          res.statusCode = status;
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify(resJson || {})));
          res.emit('end');
        })
        .catch((e) => req.emit('error', e));
    };
    return req;
  };
  try {
    return await run();
  } finally {
    https.request = origRequest;
  }
}

test('Auto-debit succeeds off-session on completed ride, posts ledger, updates trip, and refunds cleanly', async () => {
  await reset();
  const fake = makeFakeStripeServer();

  await withFakeHttps(fake.transport, async () => {
    const sess = await cards.createSetupSession({ tenantId: 't1', userId: 'U1' });
    fake.seedSetupIntent({ id: sess.setup_intent_id, customer: sess.customer_id, paymentMethodId: 'pm_live_1', last4: '4242', fingerprint: 'fp_live_1' });
    await cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sess.setup_intent_id });

    const trip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    const res = await svc.autoChargeCompletedRide({ tenantId: 't1', trip });
    assert.ok(res && res.payment);
    assert.equal(res.payment.status, 'SUCCEEDED');
    assert.equal(res.payment.method, 'CARD');
    assert.equal(res.payment.provider, 'STRIPE');

    const updatedTrip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    assert.equal(updatedTrip.payment_status, 'PAID');
    assert.equal(updatedTrip.payment_mode, 'CARD');

    const ledCheck = await ledger.verify({ tenantId: 't1' });
    assert.deepEqual(ledCheck.problems, []);
    const driverOwed = await ledger.owedToDriver({ tenantId: 't1', driverId: 'D1' });
    assert.equal(driverOwed, 25500);

    // Admin refunds the card payment through Stripe HTTP adapter
    const rf = await refunds.requestRefund({ tenantId: 't1', paymentId: res.payment.paymentId, amountMinor: 30000, reason: 'Rider requested refund', requestedBy: 'admin:A1', idempotencyKey: 'rf_card_1' });
    assert.equal(rf.refund.status, 'PROCESSED');
    const refundedTrip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    assert.equal(refundedTrip.payment_status, 'REFUNDED');
    assert.equal(await ledger.owedToDriver({ tenantId: 't1', driverId: 'D1' }), 0);
  });
});

test('3DS authentication_required keeps payment PENDING until signed Stripe webhook settles it once', async () => {
  await reset();
  const fake = makeFakeStripeServer();

  await withFakeHttps(fake.transport, async () => {
    const sess = await cards.createSetupSession({ tenantId: 't1', userId: 'U1' });
    fake.seedSetupIntent({ id: sess.setup_intent_id, customer: sess.customer_id, paymentMethodId: 'pm_3ds_1', last4: '3155', fingerprint: 'fp_3ds_1' });
    await cards.confirmSetup({ tenantId: 't1', userId: 'U1', setupIntentId: sess.setup_intent_id });

    fake.state.nextPaymentBehavior = 'requires_action';
    const trip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    const pendingRes = await svc.autoChargeCompletedRide({ tenantId: 't1', trip });
    assert.equal(pendingRes.payment.status, 'PENDING');
    assert.equal(pendingRes.checkout.requiresAction, true);
    assert.ok(pendingRes.checkout.clientSecret);

    const midTrip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    assert.equal(midTrip.payment_status, 'UNPAID');

    // Simulate user completing 3DS on phone -> Stripe PaymentIntent moves to succeeded + webhook fires
    const pi = fake.state.paymentIntents.get(pendingRes.payment.providerOrderId);
    pi.status = 'succeeded';
    pi.amount_received = 30000;
    pi.latest_charge = 'ch_after_3ds';

    const rawWebhook = JSON.stringify({
      id: 'evt_3ds_done',
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: { object: pi }
    });
    const sig = signStripeWebhook(rawWebhook);

    let status1; let json1;
    await payCtrl.webhook(
      { params: { provider: 'stripe' }, rawBody: Buffer.from(rawWebhook), headers: { 'stripe-signature': sig } },
      { status: (c) => { status1 = c; return { json: (b) => { json1 = b; } }; } }
    );
    assert.equal(status1, 200);
    assert.equal(json1.outcome, 'APPLIED');

    let status2; let json2;
    await payCtrl.webhook(
      { params: { provider: 'stripe' }, rawBody: Buffer.from(rawWebhook), headers: { 'stripe-signature': sig } },
      { status: (c) => { status2 = c; return { json: (b) => { json2 = b; } }; } }
    );
    assert.equal(status2, 200);
    assert.equal(json2.outcome, 'DUPLICATE');

    const paidTrip = await db.TripDetails.findOne({ trip_id: 'T_CARD_1' }).lean();
    assert.equal(paidTrip.payment_status, 'PAID');
    assert.equal(paidTrip.payment_mode, 'CARD');
  });
});

test('HTTP payment controller exposes card methods, setup, list, delete, and card checkout', async () => {
  await reset();
  const fake = makeFakeStripeServer();
  const invoke = (handler, { id = 'U1', body = {}, params = {} } = {}) => new Promise((resolve) => {
    const req = {
      authRole: 'user', authActorId: id, user: { userId: id, tenantId: 't1' }, driver: null, body, params, query: {}, headers: {}, ip: '127.0.0.1',
      get: () => null
    };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); }
    };
    handler(req, res);
  });

  await withFakeHttps(fake.transport, async () => {
    const methodsRes = await invoke(payCtrl.methods);
    assert.equal(methodsRes.status, 200);
    assert.deepEqual(methodsRes.body.data.methods, ['CASH', 'CARD']);
    assert.equal(methodsRes.body.data.stripe_publishable_key, process.env.STRIPE_PUBLISHABLE_KEY);

    const setupRes = await invoke(payCtrl.cardsSetupIntent);
    assert.equal(setupRes.status, 201);
    const siId = setupRes.body.data.setup_intent_id;
    fake.seedSetupIntent({ id: siId, customer: setupRes.body.data.customer_id, paymentMethodId: 'pm_ctrl_1', last4: '1881', brand: 'mastercard', fingerprint: 'fp_ctrl_1' });

    const confirmRes = await invoke(payCtrl.cardsConfirm, { body: { setup_intent_id: siId } });
    assert.equal(confirmRes.status, 201);
    const cardId = confirmRes.body.data.card.card_id;
    assert.equal(confirmRes.body.data.card.last4, '1881');

    const listRes = await invoke(payCtrl.cardsList);
    assert.equal(listRes.body.data.cards.length, 1);

    const delRes = await invoke(payCtrl.cardsDelete, { params: { cardId } });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.data.deleted_card_id, cardId);

    const listAfter = await invoke(payCtrl.cardsList);
    assert.equal(listAfter.body.data.cards.length, 0);
  });
});
