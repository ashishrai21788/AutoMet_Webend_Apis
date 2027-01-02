const express = require('express');
const { Tenant, AdminUser } = require('../models/adminModels');
const { createRequireAdmin } = require('../lib/adminAuth');
const { createBusinessContext } = require('../lib/businessContext');
const ctrl = require('../controllers/adminController');
const biz = require('../controllers/businessController');
const fleetDrivers = require('../controllers/fleet/drivers');
const fleetVehicles = require('../controllers/fleet/vehicles');
const fleetAssign = require('../controllers/fleet/assignments');
const fleetDocs = require('../controllers/fleet/documents');
const fleetAvailability = require('../controllers/fleet/availability');
const ops = require('../controllers/opsController');
const platform = require('../controllers/platformController');
const reports = require('../controllers/reportsController');
const support = require('../controllers/supportController');
const logo = require('../controllers/logoController');
const revenue = require('../controllers/revenueController');
const { can } = require('../lib/adminPermissions');
const { adminLoginLimiters, adminForgotLimiters, adminResetLimiters, adminTwoFactorLimiters } = require('../lib/rateLimit');

const requireAdmin = createRequireAdmin({
  loadAdmin: (adminId) => AdminUser.findOne({ adminId }),
  loadTenant: (tenantId) => Tenant.findOne({ tenantId })
});

const appVersionsAdmin = require('../controllers/appVersionsController');
const tollsAdmin = require('../controllers/tollsAdminController');
const configHistory = require('../controllers/configHistoryController');
const pricingAdmin = require('../controllers/pricingController');
const cancellationHistory = require('../controllers/cancellationHistoryController');
const driverPenaltyAdmin = require('../controllers/driverPenaltyAdminController');
const surgeAdmin = require('../controllers/surgeAdminController');
const chatAdmin = require('../controllers/chatController');
const setupDrafts = require('../controllers/setupDraftController');
const sosAdmin = require('../controllers/sosController');
const withBusiness = createBusinessContext({ loadTenant: (tenantId) => Tenant.findOne({ tenantId }) });

const router = express.Router();

// The apps read each business through a short cache (lib/appTenant). Any successful change made in the dashboard clears it, so a
// setting, a name or a suspension reaches riders and drivers at once rather than up to a minute later (on this instance).
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => { if (res.statusCode < 400) require('../lib/appTenant').clearAppTenantCache(); });
  }
  next();
});

router.post('/auth/login', ...adminLoginLimiters(), ctrl.login);
router.post('/auth/forgot-password', ...adminForgotLimiters(), ctrl.forgotPassword);
router.post('/auth/reset-password', ...adminResetLimiters(), ctrl.resetPassword);
router.get('/auth/me', requireAdmin(null, { setup: true }), ctrl.me);
router.post('/auth/change-password', requireAdmin(null, { setup: true }), ctrl.changePassword);
router.post('/auth/2fa/verify', ...adminTwoFactorLimiters(), ctrl.twoFactorVerify);
router.post('/auth/2fa/setup', requireAdmin(null, { setup: true }), ctrl.twoFactorSetup);
router.post('/auth/2fa/enable', requireAdmin(null, { setup: true }), ctrl.twoFactorEnable);
router.post('/auth/2fa/disable', requireAdmin(null, { setup: true }), ctrl.twoFactorDisable);

router.get('/tenants', requireAdmin(), ctrl.listTenants);
router.post('/tenants', requireAdmin('clients.manage'), ctrl.createTenant);
router.patch('/tenants/:id/status', requireAdmin('clients.manage'), ctrl.setTenantStatus);
router.patch('/tenants/:id', requireAdmin('clients.manage'), ctrl.updateTenant);
router.delete('/tenants/:id', requireAdmin('clients.manage'), ctrl.deleteTenant);
router.get('/tenants/:id/export', requireAdmin('clients.manage'), ctrl.exportTenant);

// a business's team: its own admin manages everyone; the platform owner (clients.manage) only its client_admin accounts (see the controller)
const teamAccess = requireAdmin(['team.manage', 'clients.manage']);
router.get('/users', teamAccess, ctrl.listUsers);
router.post('/users', teamAccess, ctrl.createUser);
router.patch('/users/:id/active', teamAccess, ctrl.setUserActive);
router.patch('/users/:id', teamAccess, ctrl.updateUser);
router.post('/users/:id/reset-password', teamAccess, ctrl.resetUserPassword);
router.post('/users/:id/reset-2fa', teamAccess, ctrl.resetUserTwoFactor);

// the platform owner's own accounts
router.get('/platform/team', requireAdmin('platform.team'), ctrl.platformTeamList);
router.post('/platform/team', requireAdmin('platform.team'), ctrl.platformTeamCreate);
router.patch('/platform/team/:id/active', requireAdmin('platform.team'), ctrl.platformTeamSetActive);
router.patch('/platform/team/:id', requireAdmin('platform.team'), ctrl.platformTeamRename);
router.post('/platform/team/:id/reset-password', requireAdmin('platform.team'), ctrl.platformTeamResetPassword);
router.post('/platform/team/:id/reset-2fa', requireAdmin('platform.team'), ctrl.resetPlatformTwoFactor);

router.get('/dashboard', requireAdmin('dashboard.view'), ctrl.dashboard);
router.get('/platform/overview', requireAdmin('clients.manage'), platform.overview);
router.get('/platform/audit', requireAdmin('platform.audit'), ctrl.platformAudit);

// platform revenue: what businesses pay the platform (super admin only)
router.get('/platform/revenue/summary', requireAdmin('platform.billing'), revenue.summary);
router.get('/platform/invoices', requireAdmin('platform.billing'), revenue.listInvoices);
router.get('/platform/invoices.csv', requireAdmin('platform.billing'), revenue.invoicesCsv);
router.get('/tenants/:id/billing', requireAdmin('platform.billing'), revenue.getBilling);
router.put('/tenants/:id/subscription', requireAdmin('platform.billing'), revenue.assignSubscription);
router.post('/tenants/:id/subscription/renew', requireAdmin('platform.billing'), revenue.renewSubscription);
router.post('/tenants/:id/subscription/cancel', requireAdmin('platform.billing'), revenue.cancelSubscription);
router.post('/tenants/:id/invoices', requireAdmin('platform.billing'), revenue.createInvoice);
router.post('/invoices/:id/pay', requireAdmin('platform.billing'), revenue.payInvoice);
router.post('/invoices/:id/void', requireAdmin('platform.billing'), revenue.voidInvoice);
router.post('/invoices/:id/refund', requireAdmin('platform.billing'), revenue.refundInvoice);
router.get('/invoices/:id/pdf', requireAdmin('platform.billing'), revenue.invoicePdf);
router.get('/invoices/:id/credit-notes/:number/pdf', requireAdmin('platform.billing'), revenue.creditNotePdf);
router.post('/invoices/:id/send', requireAdmin('platform.billing'), revenue.sendInvoice);
router.put('/tenants/:id/billing-details', requireAdmin('platform.billing'), revenue.updateBillingDetails);
router.post('/platform/billing/run', requireAdmin('platform.billing'), revenue.runBilling);
router.get('/platform/plans', requireAdmin('platform.billing'), revenue.listPlans);
router.post('/platform/plans', requireAdmin('platform.billing'), revenue.createPlan);
router.patch('/platform/plans/:id', requireAdmin('platform.billing'), revenue.updatePlan);
router.get('/platform/settings', requireAdmin('platform.settings'), revenue.getSettings);
router.put('/platform/settings', requireAdmin('platform.settings'), revenue.updateSettings);
router.get('/audit', requireAdmin('audit.view'), ctrl.listAudit);

// Business configuration. The business is named by the X-App-Id header and checked against the signed-in account.
// Reads need dashboard.view; changes need settings.manage (regions, categories, settings) or pricing.manage.
const read = [requireAdmin('dashboard.view'), withBusiness];
const manage = [requireAdmin('settings.manage'), withBusiness];
const pricing = [requireAdmin('pricing.manage'), withBusiness];

router.get('/business', ...read, biz.getBusiness);
router.get('/business/overview', ...read, biz.overview);
router.put('/business/settings', ...manage, biz.updateSettings);
router.get('/business/sms-settings', ...read, biz.getSmsSettings);
router.put('/business/sms-settings', ...manage, biz.updateSmsSettings);
router.get('/business/app-versions', ...read, appVersionsAdmin.get);
router.put('/business/app-versions', ...manage, appVersionsAdmin.update);
router.get('/business/config-history', ...read, configHistory.list);
router.get('/business/config-history/:version', ...read, configHistory.get);
router.post('/business/config-history/:version/rollback', ...manage, configHistory.rollback);
router.get('/business/toll-settings', ...read, tollsAdmin.get);
router.put('/business/toll-settings', ...manage, tollsAdmin.update);
router.post('/business/logo', ...manage, logo.parse, logo.upload);
router.delete('/business/logo', ...manage, logo.remove);
router.put('/business/market', ...manage, biz.setMarket);
router.post('/business/setup/complete', ...manage, biz.completeSetup);

router.get('/business/regions', ...read, biz.listRegions);
router.post('/business/regions', ...manage, biz.createRegions);
router.post('/business/regions/locate', ...read, biz.locate);
router.patch('/business/regions/:id', ...manage, biz.updateRegion);

router.get('/business/categories', ...read, biz.listCategories);
router.post('/business/categories', ...manage, biz.createCategory);
router.patch('/business/categories/:id', ...manage, biz.updateCategory);
// region and category drafts: with the workflow on "draft" the routes above save a draft; these review, publish and discard them
router.get('/business/setup/draft', ...read, setupDrafts.getDraft);
router.delete('/business/setup/draft/:id', ...manage, setupDrafts.discard);
router.delete('/business/setup/draft', ...manage, setupDrafts.discard);
router.post('/business/setup/publish', ...manage, setupDrafts.publish);
router.put('/business/setup/workflow', ...manage, setupDrafts.setWorkflow);

router.get('/business/fare-rules', ...read, biz.listFareRules);
router.put('/business/fare-rules', ...pricing, biz.saveFareRule);
router.delete('/business/fare-rules/:id', ...pricing, biz.deleteFareRule);
router.get('/business/pricing/draft', ...read, pricingAdmin.getDraft);
router.delete('/business/pricing/draft', ...pricing, pricingAdmin.discard);
router.delete('/business/pricing/draft/:key', ...pricing, pricingAdmin.discard);
router.post('/business/pricing/publish', ...pricing, pricingAdmin.publish);
router.put('/business/pricing/workflow', ...pricing, pricingAdmin.setWorkflow);
router.get('/business/surge', ...read, surgeAdmin.get);
router.get('/business/chat-settings', ...read, chatAdmin.getSettings);
router.put('/business/chat-settings', ...manage, chatAdmin.setSettings);
router.put('/business/surge-settings', ...pricing, surgeAdmin.update);
const weatherAdmin = require('../controllers/weatherAdminController');
router.get('/business/weather-pricing', ...read, weatherAdmin.get);
router.put('/business/weather-pricing', ...pricing, weatherAdmin.update);
router.get('/business/pricing/schedules', ...read, pricingAdmin.listSchedules);
router.post('/business/pricing/schedules/:id/cancel', ...pricing, pricingAdmin.cancelSchedule);
router.get('/business/pricing/versions', ...read, pricingAdmin.listVersions);
router.get('/business/pricing/versions/:version', ...read, pricingAdmin.getVersion);
router.post('/business/pricing/versions/:version/rollback', ...pricing, pricingAdmin.rollback);
router.post('/business/fare-preview', ...read, biz.previewFare);

router.get('/business/cancellation-policies', ...read, biz.listPolicies);
router.put('/business/cancellation-policies', ...pricing, biz.savePolicy);
router.delete('/business/cancellation-policies/:id', ...pricing, biz.deletePolicy);
router.get('/business/cancellation-policies/history', ...read, cancellationHistory.history);
router.post('/business/cancellation-policies/history/:id/restore', ...pricing, cancellationHistory.restore);

// ---- drivers, vehicles, documents and verification ----
// Every record is read and written through the signed-in business only (req.data / req.legacyData). Opening a
// document needs documents.view, deciding on one needs verification.review, and both are recorded in the audit log.
const viewDrivers = [requireAdmin('drivers.view'), withBusiness];
const manageDrivers = [requireAdmin('drivers.manage'), withBusiness];
const viewVehicles = [requireAdmin('vehicles.view'), withBusiness];
const manageVehicles = [requireAdmin('vehicles.manage'), withBusiness];
const openDocuments = [requireAdmin('documents.view'), withBusiness];
const reviewDocuments = [requireAdmin('verification.review'), withBusiness];
// assigning touches both a driver and a vehicle, so it needs both permissions
const needs = (permission) => (req, res, next) => (can(req.admin, permission) ? next() : res.status(403).json({ success: false, message: 'Your role does not include this action', data: null }));

router.get('/business/requirements', ...read, fleetDocs.getRequirements);
router.put('/business/requirements', ...manage, fleetDocs.updateRequirements);

router.get('/business/ride-settings', ...read, fleetAvailability.getSettings);
router.put('/business/ride-settings', ...manage, fleetAvailability.updateSettings);
router.get('/business/availability', ...viewDrivers, fleetAvailability.summary);

// ---- operations: audit log, alerts, statistics, riders, trips (read only) ----
router.get('/business/audit', requireAdmin('audit.view'), withBusiness, ops.audit);
router.get('/business/audit.csv', requireAdmin('audit.view'), withBusiness, ops.auditCsv);
router.get('/business/support/issues', requireAdmin('support.manage'), withBusiness, support.list);
router.get('/business/support/issues/:id', requireAdmin('support.manage'), withBusiness, support.get);
router.post('/business/support/issues/:id', requireAdmin('support.manage'), withBusiness, support.update);
// ---- lost & found property reports ----
const lostItems = require('../controllers/lostItemController');
router.get('/business/support/lost-items', requireAdmin('support.manage'), withBusiness, lostItems.adminList);
router.patch('/business/support/lost-items/:reportId', requireAdmin('support.manage'), withBusiness, lostItems.adminUpdate);
router.post('/business/support/lost-items/:reportId/messages', requireAdmin('support.manage'), withBusiness, lostItems.addMessage);
// ---- driver payouts (withdrawal requests the business pays and records) ----
const payouts = require('../controllers/payoutsController');
router.get('/business/payouts', requireAdmin('payments.view'), withBusiness, payouts.list);
router.get('/business/payouts/:id', requireAdmin('payments.manage'), withBusiness, payouts.get);
router.post('/business/payouts/:id/start', requireAdmin('payments.manage'), withBusiness, payouts.start);
router.post('/business/payouts/:id/pay', requireAdmin('payments.manage'), withBusiness, payouts.pay);
router.post('/business/payouts/:id/fail', requireAdmin('payments.manage'), withBusiness, payouts.fail);
const legalAdmin = require('../controllers/legalAdminController');
router.get('/business/legal', ...read, legalAdmin.overview);
router.get('/business/legal/acceptances', ...read, legalAdmin.acceptances);
router.get('/business/legal/:type/versions', ...read, legalAdmin.versions);
router.post('/business/legal/:type', ...manage, legalAdmin.createDraft);
router.put('/business/legal/doc/:id', ...manage, legalAdmin.updateDraft);
router.post('/business/legal/doc/:id/publish', ...manage, legalAdmin.publish);
router.delete('/business/legal/doc/:id', ...manage, legalAdmin.deleteDraft);
const couponsAdmin = require('../controllers/couponsAdminController');
router.get('/business/coupons', ...read, couponsAdmin.list);
router.post('/business/coupons', ...pricing, couponsAdmin.create);
router.put('/business/coupons/:id', ...pricing, couponsAdmin.update);
router.get('/business/coupons/:id/redemptions', ...read, couponsAdmin.redemptions);
const incentivesAdmin = require('../controllers/incentivesAdminController');
router.get('/business/incentives', requireAdmin('payments.view'), withBusiness, incentivesAdmin.list);
router.post('/business/incentives', requireAdmin('payments.manage'), withBusiness, incentivesAdmin.create);
router.put('/business/incentives/:id', requireAdmin('payments.manage'), withBusiness, incentivesAdmin.update);
router.get('/business/adjustments', requireAdmin('payments.view'), withBusiness, incentivesAdmin.adjustments);
router.post('/business/adjustments', requireAdmin('payments.manage'), withBusiness, incentivesAdmin.addAdjustment);
router.get('/business/payout-settings', requireAdmin('payments.view'), withBusiness, payouts.getSettings);
router.put('/business/payout-settings', requireAdmin('payments.manage'), withBusiness, payouts.updateSettings);

router.get('/business/alerts', ...read, ops.alerts);
// emergencies raised by riders and drivers during rides: they carry phone numbers and locations, so they need the support permission
router.get('/business/sos', requireAdmin('support.manage'), withBusiness, sosAdmin.list);
router.post('/business/sos/:id/acknowledge', requireAdmin('support.manage'), withBusiness, sosAdmin.acknowledge);
router.post('/business/sos/:id/resolve', requireAdmin('support.manage'), withBusiness, sosAdmin.resolve);

// ---- payments: online and cash collections, refunds, commission owed by drivers, reconciliation (see controllers/paymentsController.js)
const paymentsAdmin = require('../controllers/paymentsController');
router.get('/business/payment-settings', requireAdmin('payments.view'), withBusiness, paymentsAdmin.adminSettingsGet);
router.put('/business/payment-settings', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminSettingsUpdate);
router.get('/business/payments', requireAdmin('payments.view'), withBusiness, paymentsAdmin.adminList);
router.get('/business/payments/:id', requireAdmin('payments.view'), withBusiness, paymentsAdmin.adminGet);
router.post('/business/payments/:id/refund', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminRefund);
router.post('/business/payments/:id/cash/resolve', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminResolveCash);
router.get('/business/commission', requireAdmin('payments.view'), withBusiness, paymentsAdmin.adminCommission);
router.post('/business/commission/drivers/:driverId/recover', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminRecover);
router.get('/business/reconciliation', requireAdmin('payments.view'), withBusiness, paymentsAdmin.adminReconcileList);
router.post('/business/reconciliation/run', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminReconcileRun);
router.post('/business/reconciliation/:id/resolve', requireAdmin('payments.manage'), withBusiness, paymentsAdmin.adminReconcileResolve);
router.get('/business/reports/summary', requireAdmin('trips.view'), withBusiness, reports.summary);
router.get('/business/export/trips.csv', requireAdmin('trips.view'), withBusiness, reports.tripsCsv);
router.get('/business/export/riders.csv', requireAdmin('riders.view'), withBusiness, reports.ridersCsv);
router.get('/business/export/drivers.csv', requireAdmin('drivers.view'), withBusiness, reports.driversCsv);
router.get('/business/stats', ...read, ops.stats);
// the map lists each driver with name, phone and plate, so it needs the permission to see drivers (finance has none)
router.get('/business/live-map', requireAdmin('drivers.view'), withBusiness, ops.liveMap);
router.get('/business/riders', requireAdmin('riders.view'), withBusiness, ops.riders);
router.get('/business/riders/:id', requireAdmin('riders.view'), withBusiness, ops.rider);
router.post('/business/riders/:id/status', requireAdmin('riders.manage'), withBusiness, ops.setRiderStatus);
router.get('/business/trips', requireAdmin('trips.view'), withBusiness, ops.trips);
router.get('/business/trips/:id', requireAdmin('trips.view'), withBusiness, ops.trip);
router.get('/business/trips/:id/chat', requireAdmin('trips.view'), withBusiness, chatAdmin.adminTripChat);
router.post('/business/trips/:id/cancel', requireAdmin('trips.manage'), withBusiness, ops.cancelTrip);
router.post('/business/trips/:id/waive-driver-penalty', requireAdmin('payments.manage'), withBusiness, driverPenaltyAdmin.waive);

router.get('/business/drivers', ...viewDrivers, fleetDrivers.list);
router.post('/business/drivers', ...manageDrivers, fleetDrivers.create);
router.get('/business/drivers/:id', ...viewDrivers, fleetDrivers.get);
router.patch('/business/drivers/:id', ...manageDrivers, fleetDrivers.update);
router.post('/business/drivers/:id/status', ...manageDrivers, fleetDrivers.setStatus);
router.get('/business/drivers/:id/history', ...viewDrivers, fleetDrivers.history);
router.get('/business/drivers/:id/documents', ...viewDrivers, fleetDocs.listDriverDocuments);
router.post('/business/drivers/:id/documents', ...manageDrivers, fleetDocs.parseUpload, fleetDocs.submitDriverDocument);
router.post('/business/drivers/:id/assign-vehicle', ...manageDrivers, needs('vehicles.manage'), fleetAssign.assignVehicleToDriver);
router.post('/business/drivers/:id/unassign-vehicle', ...manageDrivers, needs('vehicles.manage'), fleetAssign.unassignFromDriver);
router.get('/business/driver-documents/:docId/url', ...openDocuments, fleetDocs.driverDocumentLink);
router.post('/business/driver-documents/:docId/review', ...reviewDocuments, fleetDocs.reviewDriverDocument);

router.get('/business/vehicles', ...viewVehicles, fleetVehicles.list);
router.post('/business/vehicles', ...manageVehicles, fleetVehicles.create);
router.get('/business/vehicles/:id', ...viewVehicles, fleetVehicles.get);
router.patch('/business/vehicles/:id', ...manageVehicles, fleetVehicles.update);
router.post('/business/vehicles/:id/status', ...manageVehicles, fleetVehicles.setStatus);
router.get('/business/vehicles/:id/history', ...viewVehicles, fleetVehicles.history);
router.get('/business/vehicles/:id/documents', ...viewVehicles, fleetDocs.listVehicleDocuments);
router.post('/business/vehicles/:id/documents', ...manageVehicles, fleetDocs.parseUpload, fleetDocs.submitVehicleDocument);
router.post('/business/vehicles/:id/assign-driver', ...manageVehicles, needs('drivers.manage'), fleetAssign.assignDriverToVehicle);
router.post('/business/vehicles/:id/unassign-driver', ...manageVehicles, needs('drivers.manage'), fleetAssign.unassignFromVehicle);
router.get('/business/vehicle-documents/:docId/url', ...openDocuments, fleetDocs.vehicleDocumentLink);
router.post('/business/vehicle-documents/:docId/review', ...reviewDocuments, fleetDocs.reviewVehicleDocument);

module.exports = router;
