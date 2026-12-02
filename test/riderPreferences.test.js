process.env.JWT_SECRET = 'test-secret-for-rider-prefs-tests';
process.env.RATE_LIMIT_DISABLED = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeDb } = require('./helpers/fakeDb');

const db = createFakeDb();
db.install();

const prefs = require('../controllers/riderPreferencesController');
const { tipDriver } = require('../controllers/rideController');
const { rankCandidates } = require('../lib/dispatch');

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
  return res;
}

const NOW = new Date('2026-12-02T10:00:00Z');

test('saved places: add HOME/WORK/OTHER, upsert replaces HOME, delete works', async () => {
  db.RiderSavedPlace.rows.length = 0;
  db.User.rows.length = 0;
  await db.User.create({ userId: 'u-pref-1', firstName: 'Riya', tenantId: 'ten-1' });

  const reqHome = { authActorId: 'u-pref-1', body: { label: 'HOME', title: 'Home', address: 'Sector 62, Noida', lat: 28.627, lng: 77.365 } };
  const resHome = mockRes();
  await prefs.upsertSavedPlace(reqHome, resHome);
  assert.equal(resHome.statusCode, 201);
  assert.equal(resHome.body.data.place.label, 'HOME');

  // Replace HOME
  const reqHome2 = { authActorId: 'u-pref-1', body: { label: 'HOME', title: 'Home', address: 'Indirapuram, Ghaziabad', lat: 28.641, lng: 77.372 } };
  const resHome2 = mockRes();
  await prefs.upsertSavedPlace(reqHome2, resHome2);
  assert.equal(resHome2.statusCode, 200);
  assert.equal(resHome2.body.data.place.address, 'Indirapuram, Ghaziabad');

  // Add custom place
  const reqGym = { authActorId: 'u-pref-1', body: { label: 'OTHER', title: 'Gym', address: 'Gold Gym, Noida', lat: 28.63, lng: 77.37 } };
  const resGym = mockRes();
  await prefs.upsertSavedPlace(reqGym, resGym);
  assert.equal(resGym.statusCode, 201);
  const gymId = resGym.body.data.place.placeId;

  // Invalid coords rejected
  const resBad = mockRes();
  await prefs.upsertSavedPlace({ authActorId: 'u-pref-1', body: { title: 'Mars', address: 'Nowhere', lat: 120, lng: 77 } }, resBad);
  assert.equal(resBad.statusCode, 400);

  // List saved places
  const resList = mockRes();
  await prefs.listSavedPlaces({ authActorId: 'u-pref-1' }, resList);
  assert.equal(resList.statusCode, 200);
  assert.equal(resList.body.data.places.length, 2);
  assert.equal(resList.body.data.places[0].label, 'HOME');

  // Delete custom place
  const resDel = mockRes();
  await prefs.deleteSavedPlace({ authActorId: 'u-pref-1', params: { placeId: gymId } }, resDel);
  assert.equal(resDel.statusCode, 200);

  const resList2 = mockRes();
  await prefs.listSavedPlaces({ authActorId: 'u-pref-1' }, resList2);
  assert.equal(resList2.body.data.places.length, 1);
});

test('favorite drivers: tenant scoped add/list/remove and dispatch boost', async () => {
  db.RiderFavoriteDriver.rows.length = 0;
  db.User.rows.length = 0;
  db.Driver.rows.length = 0;

  await db.User.create({ userId: 'u-fav-1', firstName: 'Amit', tenantId: 'ten-1' });
  await db.Driver.create({
    driverId: 'drv-fav-1', firstName: 'Vikram', lastName: 'Singh', email: 'v@t.in', phone: '+919999999901',
    tenantId: 'ten-1', isOnline: true, rating: 4.9, totalRides: 120, vehicleType: 'Sedan', vehicleModel: 'Dzire', vehicleNumber: 'DL01AB1234',
    lastLocation: { type: 'Point', coordinates: [77.48, 28.57 + 0.8 / 111.2] }, locationUpdatedAt: new Date(NOW.getTime() - 5000)
  });
  await db.Driver.create({
    driverId: 'drv-other-1', firstName: 'Raj', lastName: 'K', email: 'r@t.in', phone: '+919999999902',
    tenantId: 'ten-1', isOnline: true, rating: 4.6, totalRides: 40, vehicleType: 'Sedan',
    lastLocation: { type: 'Point', coordinates: [77.48, 28.57 + 0.6 / 111.2] }, locationUpdatedAt: new Date(NOW.getTime() - 5000)
  });
  await db.Driver.create({
    driverId: 'drv-other-tenant', firstName: 'Other', lastName: 'Biz', email: 'o@t.in', phone: '+919999999903',
    tenantId: 'ten-2', isOnline: true
  });

  // Cross-tenant driver refused
  const resCross = mockRes();
  await prefs.addFavoriteDriver({ authActorId: 'u-fav-1', body: { driver_id: 'drv-other-tenant' } }, resCross);
  assert.equal(resCross.statusCode, 403);

  // Add valid driver
  const resAdd = mockRes();
  await prefs.addFavoriteDriver({ authActorId: 'u-fav-1', body: { driver_id: 'drv-fav-1' } }, resAdd);
  assert.equal(resAdd.statusCode, 201);
  assert.equal(resAdd.body.data.is_favorite, true);

  // Idempotent add
  const resDup = mockRes();
  await prefs.addFavoriteDriver({ authActorId: 'u-fav-1', body: { driver_id: 'drv-fav-1' } }, resDup);
  assert.equal(resDup.statusCode, 200);

  // List favorites
  const resList = mockRes();
  await prefs.listFavoriteDrivers({ authActorId: 'u-fav-1' }, resList);
  assert.equal(resList.statusCode, 200);
  assert.equal(resList.body.data.drivers.length, 1);
  assert.equal(resList.body.data.drivers[0].driverId, 'drv-fav-1');

  // Dispatch boost prefers favorite driver at 0.8 km over non-favorite at 0.6 km
  const PICKUP = { lat: 28.57, lng: 77.48 };
  const drivers = db.Driver.rows.filter((d) => d.tenantId === 'ten-1');
  const normalRank = rankCandidates(drivers, PICKUP, { now: NOW });
  assert.equal(normalRank[0].driver.driverId, 'drv-other-1');

  const boostedRank = rankCandidates(drivers, PICKUP, { now: NOW, favoriteDriverIds: ['drv-fav-1'] });
  assert.equal(boostedRank[0].driver.driverId, 'drv-fav-1');
  assert.equal(boostedRank[0].isFavorite, true);

  // Remove favorite
  const resRem = mockRes();
  await prefs.removeFavoriteDriver({ authActorId: 'u-fav-1', params: { driverId: 'drv-fav-1' } }, resRem);
  assert.equal(resRem.statusCode, 200);
  assert.equal(resRem.body.data.is_favorite, false);
});

test('post-trip tipping supports initial tip, upward adjustment, cap enforcement, and prevents decreases', async () => {
  db.TripDetails.rows.length = 0;
  db.TripEvent.rows.length = 0;

  await db.TripDetails.create({
    trip_id: 'amt_tip_1',
    request_id: 'REQ_TIP_1',
    user_id: 'rider-tip-1',
    driver_id: 'drv-tip-1',
    pickup: { address: 'A', lat: 1, lng: 1 },
    drop: { address: 'B', lat: 2, lng: 2 },
    fare: 150,
    currency: 'INR',
    status: 'COMPLETED',
    tip_minor: 0,
    completed_at: new Date(),
    timeout_at: new Date()
  });

  // Add initial tip ₹20
  const r1 = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 20 } }, r1);
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.data.tip, 20);
  assert.equal(db.TripDetails.rows[0].tip_minor, 2000);

  // Decreasing tip is refused
  const rDec = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 10 } }, rDec);
  assert.equal(rDec.statusCode, 400);
  assert.match(rDec.body.message, /only be increased/);

  // Same amount is idempotent
  const rSame = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 20 } }, rSame);
  assert.equal(rSame.statusCode, 200);
  assert.equal(rSame.body.data.tip, 20);

  // Adjusting upward to ₹50 succeeds
  const rUp = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 50 } }, rUp);
  assert.equal(rUp.statusCode, 200);
  assert.equal(rUp.body.data.tip, 50);
  assert.equal(rUp.body.data.adjusted, true);
  assert.equal(rUp.body.data.previous_tip, 20);
  assert.equal(db.TripDetails.rows[0].tip_minor, 5000);

  // Above 2x fare cap (₹300) refused
  const rCap = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 301 } }, rCap);
  assert.equal(rCap.statusCode, 400);

  // Expired window (8 days old) refuses adjustment
  db.TripDetails.rows[0].completed_at = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const rOld = mockRes();
  await tipDriver({ body: { ride_id: 'amt_tip_1', user_id: 'rider-tip-1', amount: 60 } }, rOld);
  assert.equal(rOld.statusCode, 409);
});
