const crypto = require('crypto');
const { RiderSavedPlace, RiderFavoriteDriver } = require('../models/riderPreferenceModel');
const { createModel } = require('../models/dynamicModel');
const { sameBusiness, tenantForAccount } = require('../lib/appTenant');

const MAX_CUSTOM_PLACES = 20;
const MAX_FAVORITE_DRIVERS = 50;
const LABELS = ['HOME', 'WORK', 'OTHER'];

function actorIdOf(req) {
  return String(req.authActorId || (req.user && req.user.userId) || (req.query && req.query.userId) || (req.body && req.body.userId) || '').trim();
}

async function resolveTenantId(req, userId) {
  if (req.user) return (await tenantForAccount(req.user))?.tenantId || null;
  if (req.appTenant?.tenantId) return req.appTenant.tenantId;
  const u = userId ? await createModel('users').findOne({ userId }).select('tenantId').lean() : null;
  return (u && u.tenantId) || null;
}

function formatPlace(doc) {
  return {
    placeId: doc.placeId,
    label: doc.label || 'OTHER',
    title: doc.title,
    address: doc.address,
    lat: Number(doc.lat),
    lng: Number(doc.lng),
    updatedAt: doc.updatedAt || doc.createdAt || null
  };
}

/** GET /api/users/saved-places */
exports.listSavedPlaces = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const tenantId = await resolveTenantId(req, userId);
    const docs = await RiderSavedPlace.find({ userId, tenantId }).sort({ updatedAt: -1 }).lean();
    const order = { HOME: 0, WORK: 1, OTHER: 2 };
    docs.sort((a, b) => (order[a.label] ?? 2) - (order[b.label] ?? 2));
    return res.status(200).json({ success: true, data: { places: docs.map(formatPlace) } });
  } catch (error) {
    console.error('[listSavedPlaces]', error);
    return res.status(500).json({ success: false, message: 'Failed to load saved places' });
  }
};

/** POST /api/users/saved-places */
exports.upsertSavedPlace = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const tenantId = await resolveTenantId(req, userId);

    const body = req.body || {};
    const labelRaw = String(body.label || 'OTHER').trim().toUpperCase();
    const label = LABELS.includes(labelRaw) ? labelRaw : 'OTHER';
    const defaultTitle = label === 'HOME' ? 'Home' : label === 'WORK' ? 'Work' : '';
    const title = String(body.title ?? defaultTitle).trim().slice(0, 60);
    const address = String(body.address ?? '').trim().slice(0, 300);
    const lat = Number(body.lat ?? body.latitude);
    const lng = Number(body.lng ?? body.longitude);

    if (!title) return res.status(400).json({ success: false, message: 'Place name is required' });
    if (!address) return res.status(400).json({ success: false, message: 'Place address is required' });
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return res.status(400).json({ success: false, message: 'Valid coordinates are required' });
    }

    const now = new Date();
    const requestedPlaceId = body.placeId ? String(body.placeId).trim() : '';

    let existing = null;
    if (label === 'HOME' || label === 'WORK') {
      existing = await RiderSavedPlace.findOne({ userId, tenantId, label });
    } else if (requestedPlaceId) {
      existing = await RiderSavedPlace.findOne({ userId, tenantId, placeId: requestedPlaceId });
    }

    if (existing) {
      const updated = await RiderSavedPlace.findOneAndUpdate(
        { placeId: existing.placeId, userId },
        { $set: { label, title, address, lat, lng, updatedAt: now } },
        { new: true }
      );
      return res.status(200).json({ success: true, message: `Saved as ${title}`, data: { place: formatPlace(updated) } });
    }

    if (label === 'OTHER') {
      const count = await RiderSavedPlace.countDocuments({ userId, tenantId, label: 'OTHER' });
      if (count >= MAX_CUSTOM_PLACES) {
        return res.status(400).json({ success: false, message: `You can save up to ${MAX_CUSTOM_PLACES} custom places` });
      }
    }

    const placeId = `plc_${crypto.randomBytes(6).toString('hex')}`;
    const created = await RiderSavedPlace.create({
      placeId, userId, tenantId, label, title, address, lat, lng, createdAt: now, updatedAt: now
    });
    return res.status(201).json({ success: true, message: `Saved as ${title}`, data: { place: formatPlace(created) } });
  } catch (error) {
    console.error('[upsertSavedPlace]', error);
    return res.status(500).json({ success: false, message: 'Failed to save place' });
  }
};

/** DELETE /api/users/saved-places/:placeId (accepts either placeId or 'HOME' / 'WORK') */
exports.deleteSavedPlace = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const tenantId = await resolveTenantId(req, userId);
    const key = String(req.params.placeId || '').trim();
    if (!key) return res.status(400).json({ success: false, message: 'Place ID is required' });

    const upper = key.toUpperCase();
    const query = (upper === 'HOME' || upper === 'WORK')
      ? { userId, tenantId, label: upper }
      : { userId, tenantId, placeId: key };

    const existing = await RiderSavedPlace.findOne(query).lean();
    if (!existing) return res.status(404).json({ success: false, message: 'Saved place not found' });
    await RiderSavedPlace.deleteOne({ placeId: existing.placeId, userId });
    return res.status(200).json({ success: true, message: 'Saved place removed', data: { placeId: existing.placeId } });
  } catch (error) {
    console.error('[deleteSavedPlace]', error);
    return res.status(500).json({ success: false, message: 'Failed to remove saved place' });
  }
};

/** GET /api/users/favorite-drivers */
exports.listFavoriteDrivers = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const tenantId = await resolveTenantId(req, userId);

    const favs = await RiderFavoriteDriver.find({ userId, tenantId }).sort({ createdAt: -1 }).lean();
    if (!favs.length) return res.status(200).json({ success: true, data: { drivers: [] } });

    const ids = favs.map((f) => f.driverId);
    const DriverModel = createModel('drivers');
    const docs = await DriverModel.find({ driverId: { $in: ids } }).lean();
    const byId = new Map(docs.map((d) => [d.driverId, d]));

    const drivers = favs.map((f) => {
      const d = byId.get(f.driverId);
      if (!d || d.deletedAt) return null;
      return {
        driverId: d.driverId,
        firstName: d.firstName || null,
        lastName: d.lastName || null,
        fullName: [d.firstName, d.lastName].filter(Boolean).join(' ').trim() || d.driverId,
        profilePhoto: d.profilePhoto && !String(d.profilePhoto).includes('cdn.example.com') ? d.profilePhoto : null,
        rating: d.rating != null ? Math.round(Number(d.rating) * 10) / 10 : null,
        totalRides: Number(d.totalRides) || 0,
        vehicleType: d.vehicleType || null,
        vehicleModel: d.vehicleModel || null,
        vehicleColor: d.vehicleColor || null,
        vehicleNumber: d.vehicleNumber || null,
        isOnline: Boolean(d.isOnline),
        addedAt: f.createdAt || null
      };
    }).filter(Boolean);

    return res.status(200).json({ success: true, data: { drivers } });
  } catch (error) {
    console.error('[listFavoriteDrivers]', error);
    return res.status(500).json({ success: false, message: 'Failed to load favorite drivers' });
  }
};

/** POST /api/users/favorite-drivers */
exports.addFavoriteDriver = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const driverId = String((req.body && (req.body.driverId ?? req.body.driver_id)) || '').trim();
    if (!driverId) return res.status(400).json({ success: false, message: 'driver_id is required' });

    const UserModel = createModel('users');
    const DriverModel = createModel('drivers');
    const [user, driver] = await Promise.all([
      req.user || UserModel.findOne({ userId }).lean(),
      DriverModel.findOne({ driverId }).lean()
    ]);
    if (!driver || driver.deletedAt) {
      return res.status(404).json({ success: false, message: 'Driver not found' });
    }
    if (user && !(await sameBusiness(user, driver))) {
      return res.status(403).json({ success: false, message: 'You can only favorite drivers from your service' });
    }

    const tenantId = await resolveTenantId(req, userId);
    const existing = await RiderFavoriteDriver.findOne({ userId, driverId }).lean();
    if (existing) {
      return res.status(200).json({ success: true, message: 'Driver saved to favourites', data: { driver_id: driverId, is_favorite: true } });
    }

    const count = await RiderFavoriteDriver.countDocuments({ userId, tenantId });
    if (count >= MAX_FAVORITE_DRIVERS) {
      return res.status(400).json({ success: false, message: `You can favorite up to ${MAX_FAVORITE_DRIVERS} drivers` });
    }

    await RiderFavoriteDriver.create({
      favoriteId: `fav_${crypto.randomBytes(6).toString('hex')}`,
      userId,
      driverId,
      tenantId,
      createdAt: new Date()
    });
    return res.status(201).json({ success: true, message: 'Driver saved to favourites', data: { driver_id: driverId, is_favorite: true } });
  } catch (error) {
    console.error('[addFavoriteDriver]', error);
    return res.status(500).json({ success: false, message: 'Failed to save favorite driver' });
  }
};

/** DELETE /api/users/favorite-drivers/:driverId */
exports.removeFavoriteDriver = async (req, res) => {
  try {
    const userId = actorIdOf(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const driverId = String(req.params.driverId || '').trim();
    if (!driverId) return res.status(400).json({ success: false, message: 'driverId is required' });

    await RiderFavoriteDriver.deleteOne({ userId, driverId });
    return res.status(200).json({ success: true, message: 'Driver removed from favourites', data: { driver_id: driverId, is_favorite: false } });
  } catch (error) {
    console.error('[removeFavoriteDriver]', error);
    return res.status(500).json({ success: false, message: 'Failed to remove favorite driver' });
  }
};

async function getFavoriteDriverIds(userId) {
  if (!userId) return [];
  try {
    const rows = await RiderFavoriteDriver.find({ userId }).select('driverId').lean();
    return rows.map((r) => r.driverId).filter(Boolean);
  } catch (_) {
    return [];
  }
}

async function isDriverFavorite(userId, driverId) {
  if (!userId || !driverId) return false;
  try {
    const row = await RiderFavoriteDriver.findOne({ userId, driverId }).select('favoriteId').lean();
    return Boolean(row);
  } catch (_) {
    return false;
  }
}

exports.getFavoriteDriverIds = getFavoriteDriverIds;
exports.isDriverFavorite = isDriverFavorite;
