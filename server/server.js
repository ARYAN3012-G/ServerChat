const dotenv = require('dotenv');
// Load environment variables FIRST (before any config that reads them)
dotenv.config({ path: '../.env' });

const crypto = require('crypto');
const express = require('express');
const http = require('http');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const mongoose = require('mongoose');
const session = require('express-session');
const passport = require('./config/passport');
const { connectDB } = require('./config/db');
const { connectRedis, getRedis } = require('./config/redis');
const { connectCloudinary } = require('./config/cloudinary');
const { initializeSocket, attachRedisAdapter } = require('./sockets');
const { startScheduler, stopScheduler } = require('./services/scheduler');
const { startSubscriptionSweep, stopSubscriptionSweep } = require('./services/subscription');
const { logger } = require('./config/logger');
const errorHandler = require('./middleware/errorHandler');

// Never fall back to a guessable secret: production must configure one.
const sessionSecret = () => {
  const secret = process.env.SESSION_SECRET || process.env.JWT_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET or JWT_SECRET must be set in production');
  return crypto.randomBytes(32).toString('hex');
};

/** Express app with every middleware and route, but no network listener or DB connection. */
const createApp = () => {
  const app = express();

  // Trust proxy (required for Render, Heroku, etc. — behind reverse proxy)
  app.set('trust proxy', 1);

  // Security middleware
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false,
  }));
  const clientOrigin = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
  app.use(cors({
    origin: clientOrigin,
    credentials: true,
  }));

  // Body parsing
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Logging
  if (process.env.NODE_ENV !== 'test') {
    app.use(morgan('combined', {
      stream: { write: (message) => logger.info(message.trim()) }
    }));
  }

  // Session middleware (Required for Passport OAuth)
  app.use(session({
    secret: sessionSecret(),
    resave: false,
    saveUninitialized: true,
    cookie: { secure: process.env.NODE_ENV === 'production' }
  }));

  // Initialize Passport
  app.use(passport.initialize());
  app.use(passport.session());

  // API Routes
  app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    setHeaders: (res, filePath) => {
      // Force audio MIME type for webm/weba files so HTML5 <audio> can play voice messages
      if (filePath.endsWith('.webm') || filePath.endsWith('.weba')) {
        res.setHeader('Content-Type', 'audio/webm');
        res.setHeader('Accept-Ranges', 'bytes');
      }
    }
  }));
  app.use('/api/upload', require('./routes/uploadRoutes'));
  app.use('/api/auth', require('./routes/authRoutes'));
  app.use('/api/servers', require('./routes/serverRoutes'));
  app.use('/api/users', require('./routes/userRoutes'));
  app.use('/api/channels', require('./routes/channelRoutes'));
  app.use('/api/messages', require('./routes/messageRoutes'));
  app.use('/api/friends', require('./routes/friendRoutes'));
  app.use('/api/games', require('./routes/gameRoutes'));
  app.use('/api/admin', require('./routes/adminRoutes'));
  app.use('/api/payments', require('./routes/paymentRoutes'));
  app.use('/api/calls', require('./routes/callRoutes'));
  app.use('/api/gifs', require('./routes/gifRoutes'));
  app.use('/api/contact', require('./routes/contactRoutes'));
  app.use('/api/music', require('./routes/musicRoutes'));
  app.use('/api/support', require('./routes/supportRoutes'));
  app.use('/api/scheduled', require('./routes/scheduledRoutes'));
  app.use('/api/push', require('./routes/pushRoutes'));

  // Health check: 503 while the database is unreachable, so load balancers stop routing here
  app.get('/api/health', (req, res) => {
    const db = mongoose.connection.readyState === 1 ? 'up' : 'down';
    const redis = getRedis()?.status === 'ready' ? 'up' : 'down';
    res.status(db === 'up' ? 200 : 503).json({
      status: db === 'up' ? 'ok' : 'degraded',
      checks: { db, redis },
      instance: process.env.INSTANCE_ID || undefined,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Error handling
  app.use(errorHandler);
  return app;
};

/** Connect services, attach Socket.IO and listen. */
const start = async () => {
  connectDB();
  connectRedis();
  connectCloudinary();

  const app = createApp();
  const server = http.createServer(app);
  const io = initializeSocket(server);
  try {
    await attachRedisAdapter(io);
  } catch (error) {
    logger.error(`Redis adapter unavailable, continuing single-instance: ${error.message}`);
  }

  const PORT = process.env.PORT || 5000;
  server.listen(PORT, '0.0.0.0', () => {
    logger.info(`🚀 ServerChat API running on port ${PORT}`);
    logger.info(`📡 Environment: ${process.env.NODE_ENV || 'development'}`);
  });
  startScheduler(io);
  startSubscriptionSweep();

  // Graceful shutdown: stop accepting connections, close sockets and the database, then exit
  const shutdown = (signal) => {
    logger.info(`${signal} received, shutting down`);
    stopScheduler();
    stopSubscriptionSweep();
    io.close();
    server.close(() => mongoose.connection.close(false).finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { app, server, io };
};

if (require.main === module) start();

module.exports = { createApp, start };
