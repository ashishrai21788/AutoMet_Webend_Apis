const mongoose = require('../lib/db/mongoose');

/**
 * Saved places per rider (Home, Work, and custom favorites like Airport or Gym).
 * One HOME and one WORK per rider per business, plus up to 20 custom OTHER places.
 */
const riderSavedPlaceSchema = new mongoose.Schema({
  placeId: { type: String, required: true, unique: true, index: true },
  userId: { type: String, required: true, index: true },
  tenantId: { type: String, default: null, index: true },
  label: { type: String, enum: ['HOME', 'WORK', 'OTHER'], default: 'OTHER' },
  title: { type: String, required: true, trim: true, maxlength: 60 },
  address: { type: String, required: true, trim: true, maxlength: 300 },
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { collection: 'rider_saved_places', strict: false });

riderSavedPlaceSchema.index({ userId: 1, tenantId: 1 });

/**
 * Rider's favorite drivers. Automatic dispatch prioritizes these drivers when nearby.
 */
const riderFavoriteDriverSchema = new mongoose.Schema({
  favoriteId: { type: String, required: true, unique: true, index: true },
  userId: { type: String, required: true, index: true },
  driverId: { type: String, required: true, index: true },
  tenantId: { type: String, default: null, index: true },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'rider_favorite_drivers', strict: false });

riderFavoriteDriverSchema.index({ userId: 1, driverId: 1 }, { unique: true });

const RiderSavedPlace = mongoose.models.RiderSavedPlace || mongoose.model('RiderSavedPlace', riderSavedPlaceSchema);
const RiderFavoriteDriver = mongoose.models.RiderFavoriteDriver || mongoose.model('RiderFavoriteDriver', riderFavoriteDriverSchema);

module.exports = { RiderSavedPlace, RiderFavoriteDriver };
