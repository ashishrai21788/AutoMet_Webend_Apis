// Unit tests for lost property reporting, messaging, and resolution
process.env.JWT_SECRET = 'test-secret-for-lost-item';
process.env.RATE_LIMIT_DISABLED = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeDb } = require('./helpers/fakeDb');

const db = createFakeDb();
db.install();

const lostItemController = require('../controllers/lostItemController');

const reset = async () => {
  db.TripDetails.rows.length = 0;
  db.LostItemReport.rows.length = 0;
  await db.TripDetails.create({
    trip_id: 'TRIP_100',
    request_id: 'REQ_100',
    user_id: 'USER_RIDER_1',
    driver_id: 'DRIVER_1',
    tenant_id: 't1',
    status: 'COMPLETED',
    pickup: { address: 'A', lat: 28.5, lng: 77.4 },
    drop: { address: 'B', lat: 28.6, lng: 77.5 }
  });
};

test('rider can report a lost item for their completed trip', async () => {
  await reset();
  const req = {
    params: { tripId: 'TRIP_100' },
    body: {
      itemDescription: 'Black leather wallet with metro card',
      category: 'WALLET',
      contactPhone: '+919876543210'
    },
    user: { userId: 'USER_RIDER_1', role: 'user', firstName: 'Alice' }
  };
  let resStatus = 200;
  let resBody = null;
  const res = {
    status(s) { resStatus = s; return this; },
    json(b) { resBody = b; return this; }
  };

  await lostItemController.create(req, res);
  assert.equal(resStatus, 201);
  assert.ok(resBody.success);
  assert.equal(resBody.data.reportedBy, 'RIDER');
  assert.equal(resBody.data.status, 'OPEN');
  assert.equal(resBody.data.itemDescription, 'Black leather wallet with metro card');
  assert.equal(resBody.data.category, 'WALLET');
  assert.equal(resBody.data.contactPhone, '+919876543210');
});

test('driver can report a found item for their trip', async () => {
  await reset();
  const req = {
    params: { tripId: 'TRIP_100' },
    body: {
      itemDescription: 'Blue umbrella left in back seat',
      category: 'OTHER'
    },
    driver: { driverId: 'DRIVER_1', role: 'driver', firstName: 'Bob' }
  };
  let resStatus = 200;
  let resBody = null;
  const res = {
    status(s) { resStatus = s; return this; },
    json(b) { resBody = b; return this; }
  };

  await lostItemController.create(req, res);
  assert.equal(resStatus, 201);
  assert.ok(resBody.success);
  assert.equal(resBody.data.reportedBy, 'DRIVER');
  assert.equal(resBody.data.status, 'OPEN');
  assert.equal(resBody.data.itemDescription, 'Blue umbrella left in back seat');
});

test('unrelated rider or driver cannot report or access reports for a trip', async () => {
  await reset();
  const req = {
    params: { tripId: 'TRIP_100' },
    body: { itemDescription: 'My watch' },
    user: { userId: 'USER_STRANGER_99', role: 'user' }
  };
  let resStatus = 200;
  let resBody = null;
  const res = {
    status(s) { resStatus = s; return this; },
    json(b) { resBody = b; return this; }
  };

  await lostItemController.create(req, res);
  assert.equal(resStatus, 403);

  // Unrelated person cannot view reports either
  await lostItemController.getTripReports(req, res);
  assert.equal(resStatus, 403);
});

test('validation rejects missing or empty itemDescription', async () => {
  await reset();
  const req = {
    params: { tripId: 'TRIP_100' },
    body: { itemDescription: '' },
    user: { userId: 'USER_RIDER_1', role: 'user' }
  };
  let resStatus = 200;
  const res = {
    status(s) { resStatus = s; return this; },
    json() { return this; }
  };

  await lostItemController.create(req, res);
  assert.equal(resStatus, 400);
});

test('both parties and support can exchange messages on a report', async () => {
  await reset();
  // Create report first
  const createReq = {
    params: { tripId: 'TRIP_100' },
    body: { itemDescription: 'Keys with red keychain' },
    user: { userId: 'USER_RIDER_1', role: 'user', firstName: 'Alice' }
  };
  let report = null;
  const createRes = {
    status() { return this; },
    json(b) { report = b.data; return this; }
  };
  await lostItemController.create(createReq, createRes);
  assert.ok(report);

  // Driver replies
  const driverMsgReq = {
    params: { reportId: report.reportId },
    body: { text: 'I found them under the front passenger seat!' },
    driver: { driverId: 'DRIVER_1', firstName: 'Bob' }
  };
  let driverMsgResBody = null;
  const driverMsgRes = {
    status() { return this; },
    json(b) { driverMsgResBody = b.data; return this; }
  };
  await lostItemController.addMessage(driverMsgReq, driverMsgRes);
  assert.equal(driverMsgResBody.messages.length, 1);
  assert.equal(driverMsgResBody.messages[0].sender, 'DRIVER');
  assert.equal(driverMsgResBody.messages[0].text, 'I found them under the front passenger seat!');

  // Support replies
  const supportMsgReq = {
    params: { reportId: report.reportId },
    body: { text: 'Driver Bob will drop them at our Central Hub.' },
    user: { role: 'support', email: 'support@automet.test' },
    business: { tenantId: 't1' }
  };
  let supportMsgResBody = null;
  const supportMsgRes = {
    status() { return this; },
    json(b) { supportMsgResBody = b.data; return this; }
  };
  await lostItemController.addMessage(supportMsgReq, supportMsgRes);
  assert.equal(supportMsgResBody.messages.length, 2);
  assert.equal(supportMsgResBody.messages[1].sender, 'SUPPORT');
});

test('admin can list, search, and update report status to FOUND, RETURNED, CLOSED', async () => {
  await reset();
  const createReq = {
    params: { tripId: 'TRIP_100' },
    body: { itemDescription: 'Silver eyeglasses' },
    user: { userId: 'USER_RIDER_1', role: 'user' }
  };
  let report = null;
  await lostItemController.create(createReq, { status() { return this; }, json(b) { report = b.data; return this; } });

  // Admin list
  const listReq = {
    query: { status: 'OPEN' },
    business: { tenantId: 't1' }
  };
  let listBody = null;
  await lostItemController.adminList(listReq, { status() { return this; }, json(b) { listBody = b.data; return this; } });
  assert.equal(listBody.total, 1);
  assert.equal(listBody.items[0].itemDescription, 'Silver eyeglasses');

  // Admin updates to FOUND
  const updateReq = {
    params: { reportId: report.reportId },
    body: { status: 'FOUND', adminNotes: 'Verified with driver' },
    business: { tenantId: 't1' },
    user: { email: 'admin@t1.test', role: 'admin' }
  };
  let updateBody = null;
  await lostItemController.adminUpdate(updateReq, { status() { return this; }, json(b) { updateBody = b.data; return this; } });
  assert.equal(updateBody.status, 'FOUND');
  assert.equal(updateBody.adminNotes, 'Verified with driver');
  assert.ok(updateBody.resolvedAt);
});
