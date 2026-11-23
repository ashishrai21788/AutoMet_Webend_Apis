const mongoose = require('../lib/db/mongoose');

/**
 * Lost and found property reports tied to a completed/cancelled trip.
 * Either the rider reports what was left behind, or the driver reports what was found.
 * Both parties can communicate via messages, and support staff can monitor and resolve.
 */
const lostItemSchema = new mongoose.Schema({
  reportId: { type: String, required: true, unique: true, index: true },
  tripId: { type: String, required: true, index: true },
  tenantId: { type: String, default: null, index: true },
  reportedBy: { type: String, enum: ['RIDER', 'DRIVER'], required: true },
  userId: { type: String, required: true, index: true },
  driverId: { type: String, required: true, index: true },
  itemDescription: { type: String, required: true, trim: true, maxlength: 500 },
  category: { type: String, default: 'OTHER', trim: true },
  contactPhone: { type: String, default: null, trim: true },
  status: { type: String, enum: ['OPEN', 'FOUND', 'RETURNED', 'CLOSED'], default: 'OPEN', index: true },
  messages: [{
    sender: { type: String, enum: ['RIDER', 'DRIVER', 'SUPPORT'], required: true },
    senderName: { type: String, default: null },
    text: { type: String, required: true, maxlength: 500, trim: true },
    createdAt: { type: Date, default: Date.now }
  }],
  adminNotes: { type: String, default: null, trim: true },
  resolvedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { collection: 'lost_item_reports', strict: false });

const LostItemReport = mongoose.models.LostItemReport || mongoose.model('LostItemReport', lostItemSchema);

module.exports = { LostItemReport };
