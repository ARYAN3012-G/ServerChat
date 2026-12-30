const mongoose = require('mongoose');
const Channel = require('../models/Channel');
const Server = require('../models/Server');
const { atLeast, memberOf, isBanned } = require('./permissions');

/**
 * Channel authorization shared by REST routes and Socket.IO handlers.
 *
 *   DM / group DM        -> only its members can read or write
 *   server channel       -> server members can read; they can write if their role reaches the
 *                           channel's postRole and they are not timed out;
 *                           anyone can read a non-private channel of a public server;
 *                           banned users get nothing
 *   standalone channel   -> its members can read and write; anyone can read it unless private
 *   site admin           -> full access
 *
 * The result also carries what message handlers need without another query:
 *   role       the user's server role (null outside servers)
 *   serverId   the channel's server (null for DMs)
 *   slowMode   seconds between messages for non-moderators
 *   mutedUntil end of a timeout, if any
 *
 * Decisions are cached per (user, channel) for a short TTL so a busy channel does not cost
 * two database reads per message. Timeouts are re-checked against the clock on every call,
 * so they expire on time; moderation actions call `invalidateChannelAccess` to apply at once.
 */
const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX = 50000;
const NONE = Object.freeze({ read: false, write: false, role: null, serverId: null, slowMode: 0, mutedUntil: null });

const cache = new Map();

const inMembers = (members, userId) => (members || []).some(m => String(m.user) === String(userId));
const grant = (read, write, extra = {}) => ({ ...NONE, read, write, ...extra });

async function resolveAccess(userId, channelId) {
    const channel = await Channel.findById(channelId)
        .select('type isPrivate server members.user postRole slowMode').lean();
    if (!channel) return NONE;
    const inChannel = inMembers(channel.members, userId);

    if (channel.type === 'dm' || channel.type === 'group_dm') return inChannel ? grant(true, true) : NONE;

    if (channel.server) {
        const server = await Server.findById(channel.server)
            .select('isPublic members.user members.role members.timeoutUntil bans.user').lean();
        if (!server || isBanned(server, userId)) return NONE;
        const serverId = String(server._id);
        const slowMode = channel.slowMode || 0;
        const member = memberOf(server, userId);
        if (member) {
            return grant(true, atLeast(member.role, channel.postRole || 'member'), {
                role: member.role, serverId, slowMode, mutedUntil: member.timeoutUntil || null,
            });
        }
        if (inChannel) return grant(true, true, { role: 'member', serverId, slowMode });
        return server.isPublic && !channel.isPrivate ? grant(true, false, { serverId, slowMode }) : NONE;
    }

    if (inChannel) return grant(true, true);
    return channel.isPrivate ? NONE : grant(true, false);
}

const isMuted = (access) => Boolean(access.mutedUntil && new Date(access.mutedUntil).getTime() > Date.now());

async function channelAccess(userId, channelId, { role } = {}) {
    if (!userId || !mongoose.isValidObjectId(channelId)) return NONE;
    if (role === 'admin') return grant(true, true, { role: 'owner' });

    const key = `${userId}:${channelId}`;
    let access;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
        access = hit.access;
    } else {
        access = await resolveAccess(userId, channelId);
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);   // drop the oldest entry
        cache.set(key, { access, expires: Date.now() + CACHE_TTL_MS });
    }
    // A timeout blocks writing until it ends; checked on every call so it lifts on time
    return isMuted(access) ? { ...access, write: false, muted: true } : access;
}

function invalidateChannelAccess({ userId, channelId } = {}) {
    if (!userId && !channelId) return cache.clear();
    for (const key of cache.keys()) {
        const [u, c] = key.split(':');
        if ((!userId || u === String(userId)) && (!channelId || c === String(channelId))) cache.delete(key);
    }
}

module.exports = { channelAccess, invalidateChannelAccess, CACHE_TTL_MS };
