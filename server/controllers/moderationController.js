const mongoose = require('mongoose');
const Server = require('../models/Server');
const Channel = require('../models/Channel');
const AuditLog = require('../models/AuditLog');
const { getIO } = require('../sockets');
const { atLeast, outranks, memberOf, isBanned } = require('../utils/permissions');
const { audit, invalidateEverywhere } = require('../services/audit');

/**
 * Server moderation: bans, timeouts, audit log, custom emoji, invite management.
 * Every action checks the role hierarchy (you can only act on members ranked below you)
 * and is written to the audit log.
 */
const MAX_TIMEOUT_MINUTES = 7 * 24 * 60;
const MAX_EMOJIS = 50;

async function loadServer(req, res, minimumRole) {
    if (!mongoose.isValidObjectId(req.params.id)) {
        res.status(400).json({ message: 'Invalid server id' });
        return null;
    }
    const server = await Server.findById(req.params.id);
    if (!server) {
        res.status(404).json({ message: 'Server not found' });
        return null;
    }
    const me = memberOf(server, req.user._id);
    if (!me || !atLeast(me.role, minimumRole)) {
        res.status(403).json({ message: 'Insufficient permissions' });
        return null;
    }
    return { server, me };
}

/** Remove a user's live sockets from the server's rooms so they stop receiving its messages. */
async function evictFromServerRooms(serverDoc, userId) {
    const io = getIO();
    if (!io) return;
    const channelIds = await Channel.find({ server: serverDoc._id }).distinct('_id');
    io.in(`user:${userId}`).socketsLeave([`server:${serverDoc._id}`, ...channelIds.map(id => `channel:${id}`)]);
}

// ── Bans ──────────────────────────────────────────────

exports.listBans = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        await ctx.server.populate([{ path: 'bans.user', select: 'username avatar' }, { path: 'bans.bannedBy', select: 'username' }]);
        res.json({ bans: ctx.server.bans });
    } catch (error) {
        next(error);
    }
};

exports.banMember = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        const { server, me } = ctx;
        const { userId } = req.params;
        const reason = String(req.body?.reason || '').slice(0, 300);
        if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ message: 'Invalid user id' });
        if (String(userId) === String(req.user._id)) return res.status(400).json({ message: 'You cannot ban yourself' });
        if (String(userId) === String(server.owner)) return res.status(400).json({ message: 'The owner cannot be banned' });
        const target = memberOf(server, userId);
        if (target && !outranks(me.role, target.role)) {
            return res.status(403).json({ message: 'You can only ban members ranked below you' });
        }
        if (isBanned(server, userId)) return res.status(400).json({ message: 'User is already banned' });

        if (target) {
            server.members = server.members.filter(m => String(m.user) !== String(userId));
            server.memberCount = Math.max(0, server.memberCount - 1);
        }
        server.bans.push({ user: userId, reason, bannedBy: req.user._id });
        await server.save();

        invalidateEverywhere(getIO(), { userId: String(userId) });
        await evictFromServerRooms(server, userId);
        getIO()?.to(`user:${userId}`).emit('server:banned', { serverId: String(server._id), serverName: server.name, reason });
        await audit(server._id, req.user._id, 'member.ban', { target: userId, details: { reason } });
        res.json({ message: 'Member banned' });
    } catch (error) {
        next(error);
    }
};

exports.unbanMember = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        const { server } = ctx;
        const { userId } = req.params;
        if (!isBanned(server, userId)) return res.status(404).json({ message: 'User is not banned' });
        server.bans = server.bans.filter(b => String(b.user) !== String(userId));
        await server.save();
        invalidateEverywhere(getIO(), { userId: String(userId) });
        await audit(server._id, req.user._id, 'member.unban', { target: userId });
        res.json({ message: 'Member unbanned' });
    } catch (error) {
        next(error);
    }
};

// ── Timeouts ──────────────────────────────────────────

/** POST /servers/:id/members/:userId/timeout { minutes, reason }   minutes = 0 lifts it */
exports.timeoutMember = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'moderator');
        if (!ctx) return;
        const { server, me } = ctx;
        const { userId } = req.params;
        const minutes = Number(req.body?.minutes);
        if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_TIMEOUT_MINUTES) {
            return res.status(400).json({ message: `minutes must be between 0 and ${MAX_TIMEOUT_MINUTES}` });
        }
        const target = memberOf(server, userId);
        if (!target) return res.status(404).json({ message: 'User not found in server' });
        if (!outranks(me.role, target.role)) return res.status(403).json({ message: 'You can only time out members ranked below you' });

        const until = minutes > 0 ? new Date(Date.now() + minutes * 60 * 1000) : null;
        target.timeoutUntil = until;
        await server.save();

        invalidateEverywhere(getIO(), { userId: String(userId) });
        getIO()?.to(`user:${userId}`).emit('server:timeout', { serverId: String(server._id), serverName: server.name, until });
        getIO()?.to(`server:${server._id}`).emit('server:member-updated', { serverId: String(server._id), userId: String(userId), timeoutUntil: until });
        await audit(server._id, req.user._id, 'member.timeout', {
            target: userId, details: { minutes, reason: String(req.body?.reason || '').slice(0, 300) },
        });
        res.json({ message: minutes > 0 ? `Timed out for ${minutes} minutes` : 'Timeout removed', until });
    } catch (error) {
        next(error);
    }
};

// ── Audit log ─────────────────────────────────────────

/** GET /servers/:id/audit-log?before=<ISO date>&limit=50&action=member.ban */
exports.getAuditLog = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'moderator');
        if (!ctx) return;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
        const query = { server: ctx.server._id };
        if (req.query.action) query.action = String(req.query.action);
        if (req.query.before) {
            const before = new Date(req.query.before);
            if (!Number.isNaN(before.getTime())) query.createdAt = { $lt: before };
        }
        const entries = await AuditLog.find(query)
            .sort({ createdAt: -1 })
            .limit(limit + 1)
            .populate('actor', 'username avatar')
            .populate('target', 'username avatar')
            .populate('channel', 'name')
            .lean();
        res.json({ entries: entries.slice(0, limit), hasMore: entries.length > limit });
    } catch (error) {
        next(error);
    }
};

// ── Custom emoji ──────────────────────────────────────

const allowedEmojiUrl = (raw) => {
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' && /(^|\.)cloudinary\.com$/.test(url.hostname);
    } catch {
        return false;
    }
};

exports.addEmoji = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        const { server } = ctx;
        const name = String(req.body?.name || '').toLowerCase().trim();
        const url = String(req.body?.url || '');
        if (!/^[a-z0-9_]{2,32}$/.test(name)) {
            return res.status(400).json({ message: 'Emoji names are 2-32 characters: lowercase letters, numbers and _' });
        }
        if (!allowedEmojiUrl(url)) return res.status(400).json({ message: 'Upload the image first; only uploaded images can be emoji' });
        if (server.emojis.length >= MAX_EMOJIS) return res.status(400).json({ message: `A server can have at most ${MAX_EMOJIS} emoji` });
        if (server.emojis.some(e => e.name === name)) return res.status(400).json({ message: `:${name}: already exists` });

        server.emojis.push({ name, url, createdBy: req.user._id });
        await server.save();
        const emoji = server.emojis[server.emojis.length - 1];
        getIO()?.to(`server:${server._id}`).emit('server:emojis', { serverId: String(server._id), emojis: server.emojis });
        await audit(server._id, req.user._id, 'emoji.create', { details: { name } });
        res.status(201).json({ emoji });
    } catch (error) {
        next(error);
    }
};

exports.deleteEmoji = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        const { server } = ctx;
        const emoji = server.emojis.id(req.params.emojiId);
        if (!emoji) return res.status(404).json({ message: 'Emoji not found' });
        const { name } = emoji;
        emoji.deleteOne();
        await server.save();
        getIO()?.to(`server:${server._id}`).emit('server:emojis', { serverId: String(server._id), emojis: server.emojis });
        await audit(server._id, req.user._id, 'emoji.delete', { details: { name } });
        res.json({ message: 'Emoji deleted' });
    } catch (error) {
        next(error);
    }
};

// ── Invites ───────────────────────────────────────────

exports.listInvites = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'admin');
        if (!ctx) return;
        await ctx.server.populate('inviteLinks.createdBy', 'username');
        const now = new Date();
        const invites = ctx.server.inviteLinks.map(l => ({
            code: l.code, createdBy: l.createdBy, createdAt: l.createdAt, expiresAt: l.expiresAt,
            maxUses: l.maxUses, uses: l.uses,
            expired: Boolean((l.expiresAt && l.expiresAt < now) || (l.maxUses > 0 && l.uses >= l.maxUses)),
        }));
        res.json({ invites });
    } catch (error) {
        next(error);
    }
};

exports.revokeInvite = async (req, res, next) => {
    try {
        const ctx = await loadServer(req, res, 'member');
        if (!ctx) return;
        const { server, me } = ctx;
        const invite = server.inviteLinks.find(l => l.code === req.params.code);
        if (!invite) return res.status(404).json({ message: 'Invite not found' });
        if (String(invite.createdBy) !== String(req.user._id) && !atLeast(me.role, 'admin')) {
            return res.status(403).json({ message: 'Only admins can revoke other people\'s invites' });
        }
        server.inviteLinks = server.inviteLinks.filter(l => l.code !== req.params.code);
        await server.save();
        await audit(server._id, req.user._id, 'invite.revoke', { details: { code: req.params.code } });
        res.json({ message: 'Invite revoked' });
    } catch (error) {
        next(error);
    }
};

module.exports.evictFromServerRooms = evictFromServerRooms;
