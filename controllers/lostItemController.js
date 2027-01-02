const crypto = require('crypto');
const { LostItemReport } = require('../models/lostItemModel');
const { TripDetails } = require('../models/tripDetailsModel');
const { createModel } = require('../models/dynamicModel');
const { sendPushToDriver, sendPushToUser } = require('../lib/pushNotification');
const { AdminAudit } = require('../models/adminModels');
const c = require('./fleet/common');

const VALID_CATEGORIES = ['PHONE', 'WALLET', 'BAG', 'KEYS', 'CLOTHING', 'ELECTRONICS', 'DOCUMENTS', 'OTHER'];
const VALID_STATUSES = ['OPEN', 'FOUND', 'RETURNED', 'CLOSED'];
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 1. Create a lost/found report for a completed or cancelled trip
exports.create = c.handle(async (req, res) => {
  const tripId = String(req.params.tripId || req.body.tripId || '').trim();
  if (!tripId) return c.fail(res, 400, 'tripId is required');

  const trip = await TripDetails.findOne({ trip_id: tripId }).lean();
  if (!trip) return c.fail(res, 404, 'Trip not found');

  const userId = req.user ? (req.user.userId || req.authActorId) : null;
  const driverId = req.driver ? req.driver.driverId : (req.ownDriver ? req.ownDriver.driverId : null);

  let reportedBy;
  if (userId && trip.user_id === userId) {
    reportedBy = 'RIDER';
  } else if (driverId && trip.driver_id === driverId) {
    reportedBy = 'DRIVER';
  } else {
    return c.fail(res, 403, 'You are not a participant in this trip');
  }

  const desc = String(req.body.itemDescription || req.body.description || '').trim();
  if (!desc || desc.length > 500) {
    return c.fail(res, 400, 'itemDescription is required (max 500 characters)');
  }

  const category = String(req.body.category || 'OTHER').toUpperCase().trim();
  const validCategory = VALID_CATEGORIES.includes(category) ? category : 'OTHER';
  const contactPhone = req.body.contactPhone ? String(req.body.contactPhone).trim() : null;

  const reportId = 'LOST_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const report = await LostItemReport.create({
    reportId,
    tripId: trip.trip_id,
    tenantId: trip.tenant_id || (req.business ? req.business.tenantId : null),
    reportedBy,
    userId: trip.user_id,
    driverId: trip.driver_id,
    itemDescription: desc,
    category: validCategory,
    contactPhone,
    status: 'OPEN',
    messages: []
  });

  // Notify counterparty
  try {
    if (reportedBy === 'RIDER') {
      await sendPushToDriver(trip.driver_id, {
        notification: {
          title: 'Lost property reported',
          body: `A rider reported a lost item (${desc.slice(0, 60)}) for Trip #${trip.trip_id.slice(-4)}`
        },
        data: {
          type: 'LOST_ITEM_REPORTED',
          report_id: reportId,
          trip_id: trip.trip_id
        }
      });
    } else {
      await sendPushToUser(trip.user_id, {
        notification: {
          title: 'Item found from your ride',
          body: `Your driver reported finding an item (${desc.slice(0, 60)}) from Trip #${trip.trip_id.slice(-4)}`
        },
        data: {
          type: 'LOST_ITEM_FOUND',
          report_id: reportId,
          trip_id: trip.trip_id
        }
      });
    }
  } catch (err) {
    // push is best-effort
  }

  return c.ok(res, report, 201);
});

// 2. Get reports for a trip
exports.getTripReports = c.handle(async (req, res) => {
  const tripId = String(req.params.tripId || '').trim();
  if (!tripId) return c.fail(res, 400, 'tripId is required');

  const trip = await TripDetails.findOne({ trip_id: tripId }).lean();
  if (!trip) return c.fail(res, 404, 'Trip not found');

  const userId = req.user ? (req.user.userId || req.authActorId) : null;
  const driverId = req.driver ? req.driver.driverId : (req.ownDriver ? req.ownDriver.driverId : null);
  const isStaff = req.business || (req.user && ['admin', 'superadmin', 'support', 'operations'].includes(req.user.role));

  if (!isStaff && (!userId || trip.user_id !== userId) && (!driverId || trip.driver_id !== driverId)) {
    return c.fail(res, 403, 'You are not a participant in this trip');
  }

  const reports = await LostItemReport.find({ tripId }).sort({ createdAt: -1 }).lean();
  return c.ok(res, reports);
});

// 3. Get my reports (for rider or driver)
exports.getMyReports = c.handle(async (req, res) => {
  const userId = req.user ? (req.user.userId || req.authActorId) : null;
  const driverId = req.driver ? req.driver.driverId : (req.ownDriver ? req.ownDriver.driverId : null);

  const query = {};
  if (userId) {
    query.userId = userId;
  } else if (driverId) {
    query.driverId = driverId;
  } else {
    return c.fail(res, 401, 'Authentication required');
  }

  const reports = await LostItemReport.find(query).sort({ createdAt: -1 }).limit(50).lean();
  return c.ok(res, reports);
});

// 4. Add message/reply to report
exports.addMessage = c.handle(async (req, res) => {
  const reportId = String(req.params.reportId || '').trim();
  const text = String(req.body.text || req.body.message || '').trim();
  if (!text || text.length > 500) return c.fail(res, 400, 'Message text is required (max 500 chars)');

  const report = await LostItemReport.findOne({ reportId });
  if (!report) return c.fail(res, 404, 'Lost item report not found');
  if (req.business && report.tenantId && report.tenantId !== req.business.tenantId) {
    return c.fail(res, 404, 'Lost item report not found');
  }

  const userId = req.user ? (req.user.userId || req.authActorId) : null;
  const driverId = req.driver ? req.driver.driverId : (req.ownDriver ? req.ownDriver.driverId : null);
  const isStaff = req.business || Boolean(req.admin) || (req.user && ['admin', 'superadmin', 'support', 'operations'].includes(req.user.role));

  let sender;
  let senderName = null;
  if (userId && report.userId === userId && !isStaff) {
    sender = 'RIDER';
    senderName = req.user.firstName || req.user.name || 'Rider';
  } else if (driverId && report.driverId === driverId && !isStaff) {
    sender = 'DRIVER';
    senderName = (req.driver && req.driver.firstName) || 'Driver';
  } else if (isStaff) {
    sender = 'SUPPORT';
    senderName = req.admin?.name || req.admin?.email || req.user?.email || 'Support Team';
  } else {
    return c.fail(res, 403, 'Not authorized to message on this report');
  }

  report.messages.push({
    sender,
    senderName,
    text,
    createdAt: new Date()
  });
  report.updatedAt = new Date();
  await report.save();

  return c.ok(res, report);
});

// 5. Admin: list all reports for the tenant
exports.adminList = c.handle(async (req, res) => {
  const { page, pageSize, skip } = c.pageParams(req.query);
  const tenantId = req.business ? req.business.tenantId : (req.query.tenantId || req.tenantId || null);

  const query = {};
  if (tenantId) query.tenantId = tenantId;
  const status = String(req.query.status || '').toUpperCase().trim();
  if (status && VALID_STATUSES.includes(status)) {
    query.status = status;
  }
  if (req.query.q) {
    const q = escapeRegex(String(req.query.q).trim());
    query.$or = [
      { reportId: { $regex: q, $options: 'i' } },
      { tripId: { $regex: q, $options: 'i' } },
      { itemDescription: { $regex: q, $options: 'i' } }
    ];
  }

  const [total, open, reports] = await Promise.all([
    LostItemReport.countDocuments(query),
    LostItemReport.countDocuments({ ...query, status: 'OPEN' }),
    LostItemReport.find(query).sort({ createdAt: -1 }).skip(skip).limit(pageSize).lean()
  ]);

  return c.ok(res, {
    items: reports.map(r => ({ ...r, id: r.reportId })),
    total,
    open,
    page,
    pageSize,
    pages: Math.ceil(total / pageSize)
  });
});

// 6. Admin: update status or notes
exports.adminUpdate = c.handle(async (req, res) => {
  const reportId = String(req.params.reportId || '').trim();
  const report = await LostItemReport.findOne({ reportId });
  if (!report) return c.fail(res, 404, 'Report not found');

  if (req.business && report.tenantId && report.tenantId !== req.business.tenantId) {
    return c.fail(res, 403, 'Forbidden');
  }

  if (req.body.status) {
    const st = String(req.body.status).toUpperCase().trim();
    if (VALID_STATUSES.includes(st)) {
      report.status = st;
      if (['FOUND', 'RETURNED', 'CLOSED'].includes(st) && !report.resolvedAt) {
        report.resolvedAt = new Date();
      }
    }
  }

  if (req.body.adminNotes !== undefined) {
    report.adminNotes = req.body.adminNotes ? String(req.body.adminNotes).trim() : null;
  }

  report.updatedAt = new Date();
  await report.save();

  if ((req.user || req.admin) && AdminAudit) {
    try {
      await AdminAudit.create({
        tenantId: report.tenantId,
        actorId: req.admin?.adminId || req.user?.userId || req.user?.id || 'admin',
        actorEmail: req.admin?.email || req.user?.email,
        action: 'UPDATE_LOST_ITEM',
        targetType: 'LOST_ITEM',
        targetId: report.reportId,
        details: { status: report.status, adminNotes: report.adminNotes }
      });
    } catch (_) {}
  }

  return c.ok(res, report);
});
