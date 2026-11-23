const express = require('express');
const router = express.Router();
const lostItemController = require('../controllers/lostItemController');
const { requireAuth, requireTenantAccess } = require('../lib/authMiddleware');

// Rider or driver report creation & tracking
router.post('/', requireAuth({ roles: ['user', 'driver'] }), lostItemController.create);
router.post('/report', requireAuth({ roles: ['user', 'driver'] }), lostItemController.create);
router.post('/trip/:tripId', requireAuth({ roles: ['user', 'driver'] }), lostItemController.create);
router.get('/mine', requireAuth({ roles: ['user', 'driver'] }), lostItemController.getMyReports);
router.get('/trip/:tripId', requireAuth({ roles: ['user', 'driver', 'admin', 'superadmin', 'support', 'operations'] }), lostItemController.getTripReports);
router.post('/:reportId/messages', requireAuth({ roles: ['user', 'driver', 'admin', 'superadmin', 'support', 'operations'] }), lostItemController.addMessage);

// Support & Admin dashboard endpoints
router.get('/admin', requireAuth({ roles: ['admin', 'superadmin', 'support', 'operations'] }), requireTenantAccess, lostItemController.adminList);
router.patch('/admin/:reportId', requireAuth({ roles: ['admin', 'superadmin', 'support', 'operations'] }), requireTenantAccess, lostItemController.adminUpdate);

module.exports = router;
