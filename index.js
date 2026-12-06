const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const dotenv = require('dotenv');
const mongoose = require('./lib/db/mongoose');

// Load .env from project root (where this file lives) so it works regardless of cwd
dotenv.config({ path: path.join(__dirname, '.env') });
require('./lib/payments/config').assertSafeStartup(); // a production server with the mock payment gateway switched on refuses to start

const connectDB = require('./config/db');
const { validateCloudinaryConfig, testCloudinaryConnection } = require('./config/cloudinary');
const { initializeFirestore, isFcmReady, getFcmStatus } = require('./config/firestore');
// Initialize FCM early so logs show push readiness even before MongoDB connects (ride requests need both).
try {
  initializeFirestore();
} catch (e) {
  console.warn('⚠️  FCM early init:', e.message);
}
const dynamicRoutes = require('./routes/dynamicRoutes');
const otpRoutes = require('./routes/otpRoutes');
const { logHardeningConfig } = require('./lib/hardeningConfig');
const { jsonBodyParser } = require('./lib/jsonBody');
const { corsMiddleware } = require('./lib/cors');
const { appTenantMiddleware } = require('./lib/appTenant');

// Server health monitoring
let serverHealth = {
  isHealthy: true,
  startTime: new Date(),
  lastHealthCheck: new Date(),
  memoryUsage: process.memoryUsage(),
  uptime: process.uptime(),
  dbConnected: false,
  totalRequests: 0,
  errorCount: 0
};

// Connect to MongoDB with retry logic
let connectionRetryCount = 0;
const maxRetries = 5;

const connectWithRetry = async () => {
  try {
    await connectDB();
    serverHealth.dbConnected = true;
    connectionRetryCount = 0;
    console.log('✅ Database connection established');
    
    // Validate Cloudinary configuration
    if (validateCloudinaryConfig()) {
      await testCloudinaryConnection();
    }
    
    // Default client + first super admin (idempotent, non-blocking)
    require('./lib/adminBootstrap').bootstrapAdmin().catch((e) => console.warn('⚠️  Admin bootstrap failed:', e.message));

    // Initialize Firestore (non-blocking)
    try {
      initializeFirestore();
    } catch (firestoreError) {
      console.warn('⚠️  Firestore initialization failed (non-critical):', firestoreError.message);
    }
  } catch (error) {
    serverHealth.dbConnected = false;
    connectionRetryCount++;
    console.error(`❌ Database connection failed (attempt ${connectionRetryCount}):`, error.message);

    // Keep retrying forever with a capped backoff (5s, 10s, 20s, 40s, 80s, then every 80s): giving up would leave every
    // /api call answering 503 until someone restarts the service, even after the database comes back.
    const retryDelay = Math.min(5000 * Math.pow(2, Math.min(connectionRetryCount, maxRetries) - 1), 80000);
    console.log(`🔄 Retrying database connection in ${retryDelay/1000} seconds...`);
    if (connectionRetryCount >= maxRetries) {
      console.log('💡 Please check your MongoDB credentials and network connection.');
    }
    setTimeout(connectWithRetry, retryDelay);
  }
};

connectWithRetry();

// Function to get local network IP address
function getLocalIP() {
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          return iface.address;
        }
      }
    }
  } catch (err) {
    if (process.env.NODE_ENV === 'development') {
      console.warn('[getLocalIP]', err.message || err);
    }
  }
  return '0.0.0.0';
}

const app = express();
app.disable('x-powered-by'); // do not announce the server software
app.use((req, res, next) => {
  // baseline response headers for an API: no sniffing, no framing, no referrer, https only
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});
// Render puts one proxy in front of the app; without this every client looks like the same IP to the rate limiters.
app.set('trust proxy', 1);

// Request logging and health monitoring middleware
app.use((req, res, next) => {
  serverHealth.totalRequests++;
  serverHealth.lastHealthCheck = new Date();
  
  // Log requests in development
  if (process.env.NODE_ENV === 'development') {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path} - ${req.ip}`);
  }
  
  next();
});

// Database connection check middleware for API routes
app.use('/api', (req, res, next) => {
  // Skip database check for API health (so clients can diagnose when DB is down)
  if (req.path === '/api/health' || req.path === '/health') {
    return next();
  }
  
  // Check if database is connected
  if (!serverHealth.dbConnected || mongoose.connection.readyState !== 1) {
    const { isPostgres } = require('./lib/db/engine');
    const dbName = isPostgres ? 'PostgreSQL' : 'MongoDB';
    const hint = isPostgres
      ? 'Check GET /health or GET /api/health for dbConnected status. Verify DATABASE_URL in .env and ensure PostgreSQL is reachable.'
      : 'Check GET /health or GET /api/health for dbConnected status. Fix MongoDB credentials in .env and restart the server.';
    return res.status(503).json({
      success: false,
      message: `Database connection not available. All /api/* routes need ${dbName}. Check server logs for connection errors and ensure database is reachable.`,
      error: 'DATABASE_CONNECTION_ERROR',
      timestamp: new Date().toISOString(),
      retryAfter: 30,
      hint
    });
  }
  
  next();
});

// The public ride-tracking page (a small PWA) behind a shared link. It is HTML, so it is answered before the JSON defaults.
const trackPage = require('./lib/trackPage');
app.get('/t/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(trackPage.MANIFEST));
app.get('/t/sw.js', (req, res) => res.set('Service-Worker-Allowed', '/t/').type('application/javascript').send(trackPage.SW));
app.get('/t/icon.svg', (req, res) => res.type('image/svg+xml').send(trackPage.ICON));
app.get('/t/:token', (req, res) => {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin-when-cross-origin', // the map tiles ask for a referrer
    'X-Robots-Tag': 'noindex, nofollow'
  });
  res.type('html').send(trackPage.PAGE);
});

// A business's published legal document as a web page (the address for the Play Store listing and the apps' links)
app.get('/legal/:appId/:type', require('./controllers/legalController').page);

// How to delete a rider account without opening the app (Google Play asks for this address). Static HTML.
app.get('/account-deletion', (req, res) => {
  res.set({ 'Cache-Control': 'public, max-age=3600', 'Referrer-Policy': 'no-referrer' });
  res.type('html').send(require('./lib/accountDeletionPage').PAGE);
});

// CORS: web pages only from the allowed dashboards; mobile apps and Postman send no Origin and are unaffected
app.use(corsMiddleware());
app.use((req, res, next) => {
  res.header('Content-Type', 'application/json; charset=utf-8');
  res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');
  
  next();
});

// Body parsing middleware with better error handling
app.use(jsonBodyParser());
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Custom JSON error handler
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.error('JSON Syntax Error:', err.message);
    return res.status(400).json({
      success: false,
      error: 'Invalid JSON in request body',
      message: err.message,
      errorType: 'SyntaxError',
      timestamp: new Date().toISOString()
    });
  }
  next(err);
});

// Liveness probe — process is up (Render deploy health check should use this path).
// Readiness (MongoDB + FCM) is reported in the body and on GET /api/health.
app.get('/health', (req, res) => {
  const currentMemory = process.memoryUsage();
  const memoryUsageMB = Math.round(currentMemory.heapUsed / 1024 / 1024);
  const fcmReady = isFcmReady();
  const dbConnected = serverHealth.dbConnected && mongoose.connection.readyState === 1;
  const memoryOk = memoryUsageMB < 500;
  const ready = dbConnected && memoryOk;

  serverHealth.memoryUsage = currentMemory;
  serverHealth.uptime = process.uptime();
  serverHealth.isHealthy = ready;

  res.status(200).json({
    success: true,
    message: ready ? 'Server is healthy' : 'Server is up but not fully ready (check dbConnected / fcmReady)',
    ready,
    timestamp: new Date().toISOString(),
    health: {
      isHealthy: ready,
      uptime: Math.round(serverHealth.uptime),
      memoryUsage: `${memoryUsageMB}MB`,
      dbConnected,
      fcmReady,
      // Fixed status code (e.g. OK, NOT_CONFIGURED, KEY_NOT_JSON, KEY_REJECTED) + project id of the key in use.
      fcmStatus: getFcmStatus().status,
      fcmProjectId: getFcmStatus().projectId,
      totalRequests: serverHealth.totalRequests,
      errorCount: serverHealth.errorCount,
      startTime: serverHealth.startTime,
      lastHealthCheck: serverHealth.lastHealthCheck
    }
  });
});

// Test endpoint for mobile debugging
app.get('/test', (req, res) => {
  res.json({
    success: true,
    message: 'Server is working',
    timestamp: new Date().toISOString(),
    headers: req.headers
  });
});

// API health (no DB required - use to check if APIs will work)
app.get('/api/health', (req, res) => {
  const dbConnected = serverHealth.dbConnected && mongoose.connection.readyState === 1;
  const fcmReady = isFcmReady();
  res.status(dbConnected ? 200 : 503).json({
    success: dbConnected,
    message: dbConnected
      ? 'API and database ready'
      : 'Server is up but database is not connected. All other /api/* routes will return 503 until the database connects.',
    dbConnected,
    /** False means ride-request push to drivers will fail until FIREBASE_SERVICE_ACCOUNT_* is set */
    fcmReady,
    fcmStatus: getFcmStatus().status,
    fcmProjectId: getFcmStatus().projectId,
    mongooseState: mongoose.connection.readyState,
    timestamp: new Date().toISOString()
  });
});

// Routes
app.use('/api/admin', require('./routes/adminRoutes'));
// Which business a rider/driver request belongs to (X-App-Id header, default business when absent). Admin routes above do not use it.
app.use('/api', appTenantMiddleware); // Admin dashboard API (collections: tenants, admin_users, admin_audit_logs)
app.use('/api', require('./lib/appVersions').enforceMinAppVersion); // builds below the business's minimum app version get 426 UPDATE_REQUIRED (public config stays reachable)
app.use('/api/users', require('./routes/userRoutes')); // User: register, login, verify-otp, profile, resend-otp, logout, notifications (collections: users, users_otp, users_notification)
app.use('/api/user-app-analytics', require('./routes/userAppAnalyticsRoutes')); // User app analytics (collection: user_app_analytics)
app.use('/api/driver-app-analytics', require('./routes/driverAppAnalyticsRoutes')); // Driver app analytics (collection: driver_app_analytics)
app.use('/api', dynamicRoutes); // Dynamic routes for any collection (includes drivers)
app.use('/api/otp', otpRoutes); // OTP routes for driver verification (collection: drivers_otp)
app.use('/api/images', require('./routes/imageRoutes')); // Image upload/delete routes
app.use('/api/v1/rides', require('./routes/rideRoutes')); // Ride request, accept, reject, status, timeline, check-timeouts
app.use('/api/v1/ride-actions', require('./routes/rideActionRoutes')); // Ride actions: request, accept, reject, cancel (atomic, idempotent)
app.use('/api/v1/driver/onboarding', require('./routes/driverOnboardingRoutes')); // Driver self-service onboarding: area, vehicle, documents (the dashboard's own records)
app.use('/api/v1/rider/presence', require('./routes/riderPresenceRoutes')); // Where a rider is while the map is open: the source of the demand drivers see
app.use('/api/v1/legal', require('./routes/legalRoutes')); // What a signed-in rider or driver still has to agree to, and recording consent
app.use('/api/v1/driver/earnings', require('./routes/driverEarningsRoutes')); // The driver's earnings, analytics, bank account and withdrawals
app.use('/api/v1/driver/account', require('./routes/driverAccountRoutes')); // The driver's own data rights: a copy of their data, and deleting the account
app.use('/api/v1/driver/summary', require('./routes/driverSummaryRoutes')); // The driver's own numbers: today's trips and earnings, rating, vehicle, area, alerts
app.use('/api/v1/public', require('./routes/publicRoutes')); // Public business config for the rider/driver apps (X-App-Id), no sign-in
app.use('/api/v1/payments', require('./routes/paymentRoutes')); // Payments: online (UPI) and cash collection, commission, provider webhooks
app.use('/api/v1/trips', require('./routes/tripRoutes')); // Trip create-request (30s wait), driver-response, check-timeouts
app.use('/api/v1/support/lost-items', require('./routes/lostItemRoutes')); // Lost and found reporting for completed rides

// JSON Syntax Error Handler - must come before general error handler
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.error('JSON Syntax Error:', err.message);
    const positionMatch = err.message.match(/position (\d+)/);
    const position = positionMatch ? positionMatch[1] : 'unknown';
    console.error('Error at position:', position);
    
    return res.status(400).json({
      success: false,
      error: 'Invalid JSON in request body',
      message: err.message,
      errorType: 'SyntaxError',
      hint: 'Check for unescaped control characters (newlines, tabs, etc.) or special characters in your JSON strings. Make sure all string values are properly escaped.',
      position: position,
      timestamp: new Date().toISOString()
    });
  }
  next(err);
});

// Error handling middleware
app.use((err, req, res, next) => {
  serverHealth.errorCount++;
  console.error(`${new Date().toISOString()} - Error:`, err);
  console.error('Error Stack:', err.stack);
  
  // Log error details (safely handle body serialization)
  const errorDetails = {
    message: err.message,
    name: err.name,
    stack: err.stack,
    url: req.url,
    method: req.method,
    ip: req.ip,
    userAgent: req.get('User-Agent')
  };
  
  // Try to log request body, but handle JSON errors
  try {
    if (req.body) {
      errorDetails.bodyKeys = Object.keys(req.body);
      // Only log body if it's not too large and can be serialized
      try {
        const bodyStr = JSON.stringify(req.body);
        if (bodyStr.length < 10000) {
          errorDetails.body = req.body;
        } else {
          errorDetails.bodySize = bodyStr.length;
        }
      } catch (bodyError) {
        errorDetails.bodyError = 'Could not serialize request body: ' + bodyError.message;
      }
    }
  } catch (e) {
    errorDetails.bodyError = 'Error accessing request body: ' + e.message;
  }
  
  console.error('Error Details:', errorDetails);
  
  // Handle Mongoose validation errors
  if (err.name === 'ValidationError') {
    const validationErrors = {};
    if (err.errors) {
      Object.keys(err.errors).forEach(key => {
        validationErrors[key] = err.errors[key].message;
      });
    }
    
    return res.status(400).json({
      success: false,
      error: 'Validation error',
      message: err.message,
      data: {
        validationErrors: validationErrors
      },
      timestamp: new Date().toISOString()
    });
  }
  
  res.status(500).json({ 
    success: false,
    error: 'Something went wrong!',
    message: err.message || 'Internal server error',
    errorType: err.name || 'UnknownError',
    timestamp: new Date().toISOString(),
    requestId: req.headers['x-request-id'] || 'unknown',
    ...(process.env.NODE_ENV === 'development' && {
      stack: err.stack
    })
  });
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0'; // Listen on all interfaces for mobile access
const LOCAL_IP = getLocalIP(); // Get actual network IP

// Create HTTP server
const httpServer = http.createServer(app);

// Socket.IO for real-time ride events (optional; requires socket.io dependency)
try {
  const { initSocket } = require('./config/socket');
  initSocket(httpServer);
} catch (e) {
  console.warn('⚠️  Socket.IO not initialized:', e.message);
}

// Graceful shutdown handling
let isShuttingDown = false;

const gracefulShutdown = (signal) => {
  if (isShuttingDown) {
    console.log('⚠️  Shutdown already in progress...');
    return;
  }
  
  isShuttingDown = true;
  console.log(`\n🛑 Received ${signal}. Starting graceful shutdown...`);
  
  // Check if server is still running
  if (httpServer && httpServer.listening) {
    httpServer.close(async (err) => {
      if (err) {
        console.error('❌ Error during server shutdown:', err);
      } else {
        console.log('✅ HTTP server closed');
      }
      
      // Close database connection
      if (mongoose.connection.readyState === 1) {
        try {
          await mongoose.connection.close(false);
          console.log('✅ Database connection closed');
        } catch (dbErr) {
          console.error('❌ Error closing database:', dbErr);
        }
      } else {
        console.log('✅ Database connection already closed');
      }
      console.log('👋 Server shutdown complete');
      process.exit(0);
    });
  } else {
    console.log('⚠️  Server was not running');
    // Close database connection
    if (mongoose.connection.readyState === 1) {
      mongoose.connection.close(false).then(() => {
        console.log('✅ Database connection closed');
        console.log('👋 Server shutdown complete');
        process.exit(0);
      }).catch((dbErr) => {
        console.error('❌ Error closing database:', dbErr);
        console.log('👋 Server shutdown complete');
        process.exit(0);
      });
    } else {
      console.log('✅ Database connection already closed');
      console.log('👋 Server shutdown complete');
      process.exit(0);
    }
  }
  
  // Force close after 10 seconds
  setTimeout(() => {
    console.error('❌ Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
};

// Handle shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('❌ Uncaught Exception:', err);
  console.error('Stack trace:', err.stack);
  serverHealth.errorCount++;
  
  // Log the error but don't crash the server for non-critical errors
  if (err.code === 'ERR_SERVER_NOT_RUNNING' || err.message.includes('Server is not running')) {
    console.log('⚠️  Server shutdown error - this is expected during shutdown');
    return;
  }
  
  // For other critical errors, shutdown gracefully
  gracefulShutdown('uncaughtException');
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
  serverHealth.errorCount++;
  
  // Log but don't crash for mongoose connection errors during shutdown
  if (reason && reason.message && reason.message.includes('Connection.prototype.close() no longer accepts a callback')) {
    console.log('⚠️  Mongoose connection close error - this is expected during shutdown');
    return;
  }
});

// Database connection monitoring
mongoose.connection.on('connected', () => {
  console.log('✅ MongoDB connected');
  serverHealth.dbConnected = true;
});

mongoose.connection.on('disconnected', () => {
  console.log('❌ MongoDB disconnected');
  serverHealth.dbConnected = false;
});

mongoose.connection.on('error', (err) => {
  console.error('❌ MongoDB connection error:', err);
  serverHealth.dbConnected = false;
  serverHealth.errorCount++;
});

// Memory monitoring
setInterval(() => {
  const memUsage = process.memoryUsage();
  const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);
  
  if (memUsageMB > 400) { // Warning at 400MB
    console.warn(`⚠️  High memory usage: ${memUsageMB}MB`);
  }
  
  if (memUsageMB > 500) { // Critical at 500MB
    console.error(`❌ Critical memory usage: ${memUsageMB}MB`);
    serverHealth.isHealthy = false;
  }
  
  serverHealth.memoryUsage = memUsage;
}, 60000); // Check every minute

// Start HTTP server
httpServer.listen(PORT, HOST, () => {
  require('./services/driverPresenceSweeper').startDriverPresenceSweeper(); // takes drivers offline when their location goes quiet
  require('./services/tripTimeoutSweeper').startTripTimeoutSweeper(); // expires ride requests the driver never answered
  require('./services/pricingScheduleSweeper').startPricingScheduleSweeper(); // applies scheduled pricing changes when their time comes
  require('./controllers/revenueController').startBillingJobs(); // invoice reminders and the lapse rule, every few hours
  console.log(`🚀 HTTP Server running on http://${HOST}:${PORT}`);
  logHardeningConfig();
  console.log(`📍 Local HTTP access: http://localhost:${PORT}`);
  console.log(`🌐 Network HTTP access: http://${LOCAL_IP}:${PORT}`);
  if (LOCAL_IP !== '0.0.0.0') {
    console.log(`📱 Use on physical device (same WiFi): http://${LOCAL_IP}:${PORT}`);
    console.log(`   API Base URL: http://${LOCAL_IP}:${PORT}/api`);
    console.log(`   Health: http://${LOCAL_IP}:${PORT}/health`);
  } else {
    console.log(`📱 For physical device: run \`node scripts/get-server-ip.js\` or use your machine's LAN IP with port ${PORT}`);
  }
  console.log(`🔧 Test Endpoint: http://${LOCAL_IP}:${PORT}/test`);
  console.log(`⏰ Server started at: ${new Date().toISOString()}`);
  console.log(`🔄 Database connection status: ${serverHealth.dbConnected ? 'Connected' : 'Connecting...'}`);
}); 