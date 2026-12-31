const mongoose = require('mongoose');
const Message = require('../models/Message');
const { canAccess, memberChannelIds } = require('../middleware/channelAccess');
const { getIO } = require('../sockets');
const service = require('../services/messageService');
const ReadState = require('../models/ReadState');
const User = require('../models/User');
const { hasPro } = require('../services/subscription');

const STATUS = { INVALID: 400, FORBIDDEN: 403, TIMED_OUT: 403, NOT_FOUND: 404, CLOSED: 409, SLOW_MODE: 429, RATE_LIMITED: 429 };
const actorOf = (req) => ({ userId: String(req.user._id), username: req.user.username, role: req.user.role });

/** Turn a ChatError into an HTTP response; anything else goes to the error handler. */
const handle = (fn) => async (req, res, next) => {
    try {
        await fn(req, res);
    } catch (error) {
        if (error instanceof service.ChatError) {
            return res.status(STATUS[error.code] || 400).json({
                message: error.message, code: error.code,
                ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
                ...(error.until ? { until: error.until } : {}),
            });
        }
        next(error);
    }
};

const SENDER = 'username avatar status subscription';
const withSender = (q) => q.populate('sender', SENDER).populate('replyTo', 'content sender');

/** A cursor is a message id (from this channel) or an ISO date. Returns { at, id } or null. */
async function resolveCursor(channelId, value) {
    if (!value) return null;
    if (mongoose.isValidObjectId(value)) {
        const m = await Message.findOne({ _id: value, channel: channelId }).select('createdAt').lean();
        return m ? { at: m.createdAt, id: m._id } : null;
    }
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? null : { at, id: null };
}

// (createdAt, _id) keyset conditions, so messages in the same millisecond are neither skipped nor repeated
const olderThan = ({ at, id }) => (id
    ? { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }] }
    : { createdAt: { $lt: at } });
const newerThan = ({ at, id }) => (id
    ? { $or: [{ createdAt: { $gt: at } }, { createdAt: at, _id: { $gt: id } }] }
    : { createdAt: { $gt: at } });

/**
 * GET /messages/channel/:channelId
 *   ?before=<id|date>  older page (infinite scroll up)       -> { messages, hasMore }
 *   ?after=<id|date>   newer messages (catch-up after reconnect) -> { messages, hasNewer }
 *   ?around=<id>       a window centred on one message (jump to message)
 *   (none)             the latest page
 * Keyset pagination: no skip, no countDocuments, constant cost however deep you scroll.
 */
exports.getMessages = handle(async (req, res) => {
    const { channelId } = req.params;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const base = { channel: channelId, isDeleted: false, threadId: null };

    if (req.query.around) {
        if (!mongoose.isValidObjectId(req.query.around)) return res.status(400).json({ message: 'Invalid message id' });
        const target = await Message.findOne({ _id: req.query.around, channel: channelId }).select('createdAt').lean();
        if (!target) return res.status(404).json({ message: 'Message not found in this channel' });
        const half = Math.floor(limit / 2);
        const cursor = { at: target.createdAt, id: target._id };
        const [older, newer] = await Promise.all([
            withSender(Message.find({ ...base, ...olderThan(cursor) }).sort({ createdAt: -1, _id: -1 }).limit(half)),
            withSender(Message.find({ ...base, $or: [{ _id: target._id }, newerThan(cursor)] }).sort({ createdAt: 1, _id: 1 }).limit(half + 1)),
        ]);
        const hasNewer = newer.length > half;
        return res.json({
            messages: [...older.reverse(), ...newer.slice(0, half)],
            hasMore: older.length === half,
            hasNewer,
            target: String(target._id),
        });
    }

    if (req.query.after) {
        const cursor = await resolveCursor(channelId, req.query.after);
        if (!cursor) return res.status(400).json({ message: 'Invalid cursor' });
        const rows = await withSender(Message.find({ ...base, ...newerThan(cursor) }).sort({ createdAt: 1, _id: 1 }).limit(limit + 1));
        return res.json({ messages: rows.slice(0, limit), hasNewer: rows.length > limit });
    }

    const query = { ...base };
    if (req.query.before) {
        const cursor = await resolveCursor(channelId, req.query.before);
        if (!cursor) return res.status(400).json({ message: 'Invalid cursor' });
        Object.assign(query, olderThan(cursor));
    }
    const rows = await withSender(Message.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit + 1));
    res.json({ messages: rows.slice(0, limit).reverse(), hasMore: rows.length > limit });
});

// Get thread messages
exports.getThread = handle(async (req, res) => {
    const { messageId } = req.params;
    if (!mongoose.isValidObjectId(messageId)) return res.status(400).json({ message: 'Invalid message id' });
    const parent = await Message.findById(messageId).populate('sender', SENDER);
    if (!parent) return res.status(404).json({ message: 'Message not found' });
    if (!(await canAccess(req.user, parent.channel, 'read'))) {
        return res.status(403).json({ message: 'You do not have access to this channel.' });
    }
    const replies = await Message.find({ threadId: messageId, isDeleted: false })
        .populate('sender', SENDER)
        .sort({ createdAt: 1 });
    res.json({ parent, replies });
});

// Get pinned messages
exports.getPinnedMessages = handle(async (req, res) => {
    const messages = await Message.find({ channel: req.params.channelId, isPinned: true, isDeleted: false })
        .populate('sender', SENDER)
        .sort({ createdAt: -1 });
    res.json({ messages });
});

// Search messages (only channels the user may read)
exports.searchMessages = handle(async (req, res) => {
    const { q, channelId, page = 1 } = req.query;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);
    const query = { isDeleted: false };
    if (q) query.$text = { $search: String(q).slice(0, 200) };
    if (channelId) {
        if (!(await canAccess(req.user, channelId, 'read'))) {
            return res.status(403).json({ message: 'You do not have access to this channel.' });
        }
        query.channel = channelId;
    } else if (req.user.role !== 'admin') {
        query.channel = { $in: await memberChannelIds(req.user._id) };
    }
    const messages = await Message.find(query)
        .populate('sender', SENDER)
        .populate('channel', 'name server type')
        .sort({ createdAt: -1 })
        .limit(limit)
        .skip((Number(page) - 1) * limit);
    const total = await Message.countDocuments(query);
    res.json({ messages, total });
});

// Send a message via REST (same rules as the socket path; supports clientId for safe retries)
exports.sendMessage = handle(async (req, res) => {
    const { content, type = 'text', attachments, replyTo, threadId, clientId } = req.body || {};
    const { message, duplicate } = await service.createMessage(getIO(), actorOf(req), {
        channelId: req.params.channelId, content, type, attachments, replyTo, threadId, clientId,
    });
    res.status(duplicate ? 200 : 201).json({ message, duplicate });
});

// Edit a message (own only; previous version saved to editHistory)
exports.editMessage = handle(async (req, res) => {
    const message = await service.editMessage(getIO(), actorOf(req), { messageId: req.params.messageId, content: req.body?.content });
    res.json({ message });
});

// Edit history of a message
exports.getEditHistory = handle(async (req, res) => {
    const { messageId } = req.params;
    if (!mongoose.isValidObjectId(messageId)) return res.status(400).json({ message: 'Invalid message id' });
    const message = await Message.findById(messageId).select('channel content editedAt createdAt editHistory isDeleted').lean();
    if (!message || message.isDeleted) return res.status(404).json({ message: 'Message not found' });
    if (!(await canAccess(req.user, message.channel, 'read'))) {
        return res.status(403).json({ message: 'You do not have access to this channel.' });
    }
    res.json({
        current: { content: message.content, editedAt: message.editedAt || message.createdAt },
        history: (message.editHistory || []).slice().reverse(),   // newest first
    });
});

// Read receipts (Pro): who has read one of your messages, and when.
// A reader is anyone whose read marker for the channel is at or past the message, or who marked it read.
exports.getReaders = handle(async (req, res) => {
    const { messageId } = req.params;
    if (!mongoose.isValidObjectId(messageId)) return res.status(400).json({ message: 'Invalid message id' });
    if (!hasPro(req.user)) {
        return res.status(403).json({ code: 'PRO_REQUIRED', message: 'Seeing who read your messages requires ServerChat Pro' });
    }
    const message = await Message.findById(messageId).select('channel sender createdAt readBy isDeleted').lean();
    if (!message || message.isDeleted) return res.status(404).json({ message: 'Message not found' });
    if (String(message.sender) !== String(req.user._id)) {
        return res.status(403).json({ message: 'You can only see who read your own messages' });
    }
    if (!(await canAccess(req.user, message.channel, 'read'))) {
        return res.status(403).json({ message: 'You do not have access to this channel.' });
    }

    const readAt = new Map();
    for (const r of message.readBy || []) if (r.user) readAt.set(String(r.user), r.readAt || message.createdAt);
    const states = await ReadState.find({ channel: message.channel, lastReadAt: { $gte: message.createdAt } })
        .select('user lastReadAt').limit(500).lean();
    for (const st of states) {
        const id = String(st.user);
        if (!readAt.has(id)) readAt.set(id, st.lastReadAt);
    }
    readAt.delete(String(req.user._id));

    // Only people who can still read the channel
    const users = await User.find({ _id: { $in: [...readAt.keys()] } }).select('username avatar role').limit(500).lean();
    const readers = [];
    for (const u of users) {
        if (await canAccess(u, message.channel, 'read')) readers.push({ _id: u._id, username: u.username, avatar: u.avatar, readAt: readAt.get(String(u._id)) });
    }
    readers.sort((a, b) => new Date(a.readAt) - new Date(b.readAt));
    res.json({ readers });
});

// Delete a message (own, or any as a server moderator)
exports.deleteMessage = handle(async (req, res) => {
    await service.deleteMessage(getIO(), actorOf(req), { messageId: req.params.messageId });
    res.json({ message: 'Message deleted' });
});

// Toggle reaction on a message
exports.toggleReaction = handle(async (req, res) => {
    const { messageId } = req.params;
    const { emoji } = req.body || {};
    if (typeof emoji !== 'string' || !emoji || emoji.length > 40) return res.status(400).json({ message: 'Invalid emoji' });
    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ message: 'Message not found' });
    if (!(await canAccess(req.user, message.channel, 'write'))) {
        return res.status(403).json({ message: 'You do not have access to this channel.' });
    }
    const existingReaction = message.reactions.find(r => r.emoji === emoji);
    if (existingReaction) {
        const userIdx = existingReaction.users.findIndex(u => String(u) === String(req.user._id));
        if (userIdx > -1) {
            existingReaction.users.splice(userIdx, 1);
            if (existingReaction.users.length === 0) message.reactions = message.reactions.filter(r => r.emoji !== emoji);
        } else {
            existingReaction.users.push(req.user._id);
        }
    } else {
        message.reactions.push({ emoji, users: [req.user._id] });
    }
    await message.save();
    const populated = await message.populate('sender', SENDER);
    res.json({ message: populated });
});

// Vote on a poll
exports.votePoll = handle(async (req, res) => {
    const poll = await service.votePoll(getIO(), actorOf(req), { messageId: req.params.messageId, option: req.body?.option });
    res.json({ poll });
});

// Mark a message as read (read receipt)
exports.markAsRead = handle(async (req, res) => {
    const { messageId } = req.params;
    if (!mongoose.isValidObjectId(messageId)) return res.status(400).json({ message: 'Invalid message id' });
    const message = await Message.findById(messageId).select('channel');
    if (!message) return res.status(404).json({ message: 'Message not found' });
    if (!(await canAccess(req.user, message.channel, 'read'))) {
        return res.status(403).json({ message: 'You do not have access to this channel.' });
    }
    await Message.updateOne(
        { _id: messageId, 'readBy.user': { $ne: req.user._id } },
        { $push: { readBy: { user: req.user._id, readAt: new Date() } } },
    );
    res.json({ success: true, messageId });
});

// Mark a whole channel read (clears unread + mention badges)
exports.markChannelRead = handle(async (req, res) => {
    await service.markChannelRead(actorOf(req), req.params.channelId, req.body?.messageId);
    getIO()?.to(`user:${req.user._id}`).emit('channel:read', { channelId: req.params.channelId });
    res.json({ success: true });
});

// Unread + mention counts: GET /messages/unread?channels=id1,id2,...
exports.getUnread = handle(async (req, res) => {
    const ids = String(req.query.channels || '').split(',').map(s => s.trim()).filter(Boolean);
    res.json({ unread: await service.unreadCounts(actorOf(req), ids) });
});
