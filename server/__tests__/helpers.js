// Shared test harness: in-memory MongoDB, the real Express app and Socket.IO on a random port.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_dummy';

const http = require('http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { io: connectClient } = require('socket.io-client');

const { createApp } = require('../server');
const { initializeSocket } = require('../sockets');
const { invalidateChannelAccess } = require('../utils/channelAccess');
const User = require('../models/User');
const Server = require('../models/Server');
const Channel = require('../models/Channel');

let mongo, httpServer, ioServer, url;
const clients = [];

async function startStack() {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    const app = createApp();
    httpServer = http.createServer(app);
    ioServer = initializeSocket(httpServer);
    await new Promise(resolve => httpServer.listen(0, resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    return { app, url };
}

async function stopStack() {
    clients.forEach(c => c.close());
    ioServer?.close();
    await new Promise(resolve => (httpServer ? httpServer.close(resolve) : resolve()));
    await mongoose.disconnect();
    await mongo?.stop();
}

async function resetDb() {
    invalidateChannelAccess();
    await Promise.all(Object.values(mongoose.connection.collections).map(c => c.deleteMany({})));
}

let counter = 0;
async function makeUser(overrides = {}) {
    counter += 1;
    const user = await User.create({
        username: `user${counter}`, email: `user${counter}@test.local`, password: 'password123', ...overrides,
    });
    const token = jwt.sign({ id: user._id, username: user.username, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return { user, token };
}

/** A server with a text channel; `members` are added to the server (owner first). */
async function makeServerChannel({ owner, members = [], isPublic = false }) {
    const all = [owner, ...members];
    const server = await Server.create({
        name: 'test-server', owner: owner._id, isPublic,
        members: all.map((u, i) => ({ user: u._id, role: i === 0 ? 'owner' : 'member' })),
    });
    const channel = await Channel.create({
        name: 'general', type: 'text', server: server._id, owner: owner._id,
        members: [{ user: owner._id, role: 'owner' }],
    });
    return { server, channel };
}

async function makeDm(a, b) {
    return Channel.create({
        name: 'dm', type: 'dm', owner: a._id,
        members: [{ user: a._id, role: 'member' }, { user: b._id, role: 'member' }],
    });
}

function connect(token) {
    return new Promise((resolve, reject) => {
        const client = connectClient(url, { auth: { token }, transports: ['websocket'], reconnection: false });
        clients.push(client);
        client.on('connect', () => resolve(client));
        client.on('connect_error', reject);
    });
}

/** Resolve with the first `event` payload, or null after `ms`. */
function nextEvent(client, event, ms = 1500) {
    return new Promise(resolve => {
        const timer = setTimeout(() => { client.off(event, onEvent); resolve(null); }, ms);
        function onEvent(payload) { clearTimeout(timer); client.off(event, onEvent); resolve(payload); }
        client.on(event, onEvent);
    });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = { startStack, stopStack, resetDb, makeUser, makeServerChannel, makeDm, connect, nextEvent, sleep };
