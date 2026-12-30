const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { logger } = require('../config/logger');
const { getRedis } = require('../config/redis');
const chatSocket = require('./chatSocket');
const presenceSocket = require('./presenceSocket');
const gameSocket = require('./gameSocket');
const callSocket = require('./callSocket');
const streamSocket = require('./streamSocket');
const { tokenBucket, MESSAGE_LIMIT } = require('../utils/socketRateLimit');
const { invalidateChannelAccess } = require('../utils/channelAccess');
const ServerModel = require('../models/Server');

let io;

/**
 * Horizontal scaling: with SOCKET_ADAPTER=redis, every instance publishes room broadcasts
 * through Redis pub/sub, so a message sent on instance A reaches sockets on instance B.
 * Off by default: a single instance needs no Redis round-trip per broadcast.
 */
const attachRedisAdapter = async (ioServer) => {
    if (process.env.SOCKET_ADAPTER !== 'redis') return false;
    const Redis = require('ioredis');
    const { createAdapter } = require('@socket.io/redis-adapter');
    const url = process.env.REDIS_URL || 'redis://localhost:6379';
    const pub = new Redis(url, { maxRetriesPerRequest: 3 });
    const sub = pub.duplicate();
    await Promise.all([pub.ping(), sub.ping()]);
    ioServer.adapter(createAdapter(pub, sub));
    ioServer.multiInstance = true;
    logger.info('Socket.IO Redis adapter enabled (multi-instance mode)');
    return true;
};

const initializeSocket = (server) => {
    io = new Server(server, {
        cors: {
            origin: (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, ''),
            methods: ['GET', 'POST'],
            credentials: true,
        },
        transports: ['websocket', 'polling'],
    });

    // Auth middleware
    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth.token;
            if (!token) {
                return next(new Error('Authentication required'));
            }
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            socket.userId = decoded.id;
            socket.username = decoded.username;
            socket.role = decoded.role;
            socket.allowMessage = tokenBucket(MESSAGE_LIMIT);
            next();
        } catch (error) {
            next(new Error('Invalid token'));
        }
    });

    io.on('connection', (socket) => {
        logger.info(`🔌 User connected: ${socket.username} (${socket.userId})`);

        // Set user online
        presenceSocket.handleConnect(io, socket);

        // Server activity rooms: unread badges update for every channel of the user's servers
        ServerModel.find({ 'members.user': socket.userId }).distinct('_id')
            .then(ids => ids.forEach(id => socket.join(`server:${id}`)))
            .catch(error => logger.error(`Server room join failed: ${error.message}`));

        // Register event handlers
        chatSocket(io, socket);
        gameSocket(io, socket);
        callSocket(io, socket);
        streamSocket(io, socket);

        // Status change handler
        socket.on('presence:status', (data) => presenceSocket.handleStatusChange(io, socket, data));

        // Handle disconnect
        socket.on('disconnect', (reason) => {
            logger.info(`🔌 User disconnected: ${socket.username} - ${reason}`);
            
            // Clean up voice channel if user was in one
            if (socket.currentVoiceChannel) {
                const channelId = socket.currentVoiceChannel;
                io.to(`channel:${channelId}`).emit('voice:user-left', {
                    channelId,
                    userId: socket.userId,
                });
                io.to(`voice:${channelId}`).emit('voice:peer-left', {
                    channelId,
                    userId: socket.userId,
                });
                socket.currentVoiceChannel = null;
            }
            
            presenceSocket.handleDisconnect(io, socket);
        });

        // Error handling
        socket.on('error', (error) => {
            logger.error(`Socket error for ${socket.username}: ${error.message}`);
        });
    });

    // Another instance changed someone's permissions (ban, timeout, role): drop our cached copy too
    io.on('access:invalidate', (filter) => invalidateChannelAccess(filter || {}));

    logger.info('⚡ Socket.io initialized');
    return io;
};

const getIO = () => io;

module.exports = { initializeSocket, getIO, attachRedisAdapter };
