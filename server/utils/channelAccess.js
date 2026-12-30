const mongoose = require('mongoose');
const Channel = require('../models/Channel');
const Server = require('../models/Server');

/**
 * Channel authorization shared by REST routes and Socket.IO handlers.
 *
 *   DM / group DM        -> only its members can read or write
 *   server channel       -> server members can read and write;
 *                           anyone can read a non-private channel of a public server
 *   standalone channel   -> its members can read and write; anyone can read it unless private
 *   site admin           -> full access
 *
 * Decisions are cached per (user, channel) for a short TTL so a busy channel does not
 * cost two database reads per message. A kicked or departed member therefore keeps
 * access for at most CACHE_TTL_MS; `invalidateChannelAccess` clears it immediately.
 */
const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX = 50000;
const NONE = Object.freeze({ read: false, write: false });
const FULL = Object.freeze({ read: true, write: true });
const READ_ONLY = Object.freeze({ read: true, write: false });

const cache = new Map();

const isMember = (members, userId) => (members || []).some(m => String(m.user) === String(userId));

async function resolveAccess(userId, channelId) {
    const channel = await Channel.findById(channelId).select('type isPrivate server members.user').lean();
    if (!channel) return NONE;
    const inChannel = isMember(channel.members, userId);

    if (channel.type === 'dm' || channel.type === 'group_dm') return inChannel ? FULL : NONE;

    if (channel.server) {
        const server = await Server.findById(channel.server).select('isPublic members.user').lean();
        if (!server) return NONE;
        if (isMember(server.members, userId) || inChannel) return FULL;
        return server.isPublic && !channel.isPrivate ? READ_ONLY : NONE;
    }

    if (inChannel) return FULL;
    return channel.isPrivate ? NONE : READ_ONLY;
}

async function channelAccess(userId, channelId, { role } = {}) {
    if (!userId || !mongoose.isValidObjectId(channelId)) return NONE;
    if (role === 'admin') return FULL;

    const key = `${userId}:${channelId}`;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.access;

    const access = await resolveAccess(userId, channelId);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);   // drop the oldest entry
    cache.set(key, { access, expires: Date.now() + CACHE_TTL_MS });
    return access;
}

function invalidateChannelAccess({ userId, channelId } = {}) {
    if (!userId && !channelId) return cache.clear();
    for (const key of cache.keys()) {
        const [u, c] = key.split(':');
        if ((!userId || u === String(userId)) && (!channelId || c === String(channelId))) cache.delete(key);
    }
}

module.exports = { channelAccess, invalidateChannelAccess, CACHE_TTL_MS };
