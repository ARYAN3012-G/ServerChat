const mongoose = require('mongoose');
const Message = require('../models/Message');
const Channel = require('../models/Channel');
const Server = require('../models/Server');
const User = require('../models/User');
const ReadState = require('../models/ReadState');
const { logger } = require('../config/logger');
const { channelAccess } = require('../utils/channelAccess');
const { atLeast } = require('../utils/permissions');
const { emitToChannel, isDirect } = require('../utils/broadcast');
const { audit } = require('./audit');
const { getLinkPreview, firstUrl } = require('./linkPreview');
const push = require('./push');
const { hasPro } = require('./subscription');

/**
 * Everything that happens when a message is sent, edited, deleted or voted on, in one place,
 * so the Socket.IO handlers, the REST API and the scheduler all follow the same rules.
 */
class ChatError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.code = code;
        Object.assign(this, extra);
    }
}

const MESSAGE_FIELDS = 'username avatar status subscription';
const USER_TYPES = ['text', 'image', 'video', 'audio', 'file', 'system', 'voice_message'];
const MAX_POLL_OPTIONS = 10;
const MAX_POLL_HOURS = 24 * 7;
const MENTION_RE = /@(\w+)/g;
const EVERYONE_RE = /@(everyone|here)\b/;

const populate = (query) => query
    .populate('sender', MESSAGE_FIELDS)
    .populate('replyTo', 'content sender');

const EMOJI_TOKEN_RE = /:([a-z0-9_]{2,32}):/gi;

/**
 * Custom emoji everywhere (Pro): `:name:` tokens that are not this server's own emoji are looked up
 * in every server the sender belongs to, and the matches are stored on the message, so they render
 * in any server or DM. Free users can use a server's emoji only inside that server.
 */
async function resolveCrossServerEmojis(content, userId, serverId) {
    if (!content || !content.includes(':')) return [];
    const names = [...new Set([...content.matchAll(EMOJI_TOKEN_RE)].map(m => m[1].toLowerCase()))].slice(0, 20);
    if (!names.length) return [];
    const sender = await User.findById(userId, 'role subscription').lean();
    if (!hasPro(sender)) return [];

    const servers = await Server.find({ 'members.user': userId, 'emojis.name': { $in: names } }, 'emojis').lean();
    const local = serverId ? servers.find(sv => String(sv._id) === String(serverId)) : null;
    const localNames = new Set((local?.emojis || []).map(e => e.name));
    const found = new Map();
    for (const sv of servers) {
        for (const e of sv.emojis || []) {
            if (names.includes(e.name) && !localNames.has(e.name) && !found.has(e.name)) found.set(e.name, e.url);
        }
    }
    return [...found].map(([name, url]) => ({ name, url }));
}

async function loadPopulated(id) {
    return populate(Message.findById(id));
}

function forbidden(access) {
    if (access.muted) {
        return new ChatError('TIMED_OUT', 'You are timed out in this server and cannot post yet.', { until: access.mutedUntil });
    }
    if (access.read && !access.write) {
        return new ChatError('FORBIDDEN', 'You do not have permission to post in this channel.');
    }
    return new ChatError('FORBIDDEN', 'You do not have access to this channel.');
}

function validatePoll(poll) {
    const question = String(poll?.question || '').trim();
    const options = (Array.isArray(poll?.options) ? poll.options : [])
        .map(o => String(typeof o === 'string' ? o : o?.text || '').trim()).filter(Boolean);
    if (!question || question.length > 300) throw new ChatError('INVALID', 'A poll needs a question (max 300 characters).');
    if (options.length < 2 || options.length > MAX_POLL_OPTIONS) {
        throw new ChatError('INVALID', `A poll needs 2 to ${MAX_POLL_OPTIONS} options.`);
    }
    if (options.some(o => o.length > 100)) throw new ChatError('INVALID', 'Poll options are limited to 100 characters.');
    if (new Set(options.map(o => o.toLowerCase())).size !== options.length) {
        throw new ChatError('INVALID', 'Poll options must be different.');
    }
    const hours = Number(poll?.durationHours) || 24;
    return {
        question,
        options: options.map(text => ({ text, votes: [] })),
        multi: Boolean(poll?.multi),
        closesAt: new Date(Date.now() + Math.min(Math.max(hours, 1), MAX_POLL_HOURS) * 3600 * 1000),
    };
}

async function enforceSlowMode(access, userId, channelId) {
    if (!access.slowMode || atLeast(access.role, 'moderator')) return;
    const last = await Message.findOne({ channel: channelId, sender: userId })
        .sort({ createdAt: -1 }).select('createdAt').lean();
    if (!last) return;
    const waitMs = access.slowMode * 1000 - (Date.now() - new Date(last.createdAt).getTime());
    if (waitMs > 0) {
        const retryAfter = Math.ceil(waitMs / 1000);
        throw new ChatError('SLOW_MODE', `Slow mode is on. You can send another message in ${retryAfter}s.`, { retryAfter });
    }
}

/** Users mentioned by name who can actually read the channel (no leaking private channels). */
async function resolveMentions(content, channelId, senderId) {
    if (!content) return [];
    const names = [...new Set([...content.matchAll(MENTION_RE)].map(m => m[1]))]
        .filter(n => !['everyone', 'here'].includes(n)).slice(0, 20);
    if (!names.length) return [];
    const users = await User.find({ username: { $in: names } }).select('_id username').lean();
    const allowed = await Promise.all(users.map(async u =>
        String(u._id) !== String(senderId) && (await channelAccess(u._id, channelId)).read ? u : null));
    return allowed.filter(Boolean);
}

async function bumpMentionCounts(userIds, channelId) {
    if (!userIds.length) return;
    await ReadState.bulkWrite(userIds.map(user => ({
        updateOne: {
            filter: { user, channel: channelId },
            update: { $inc: { mentionCount: 1 }, $setOnInsert: { lastReadAt: new Date(0) } },
            upsert: true,
        },
    })), { ordered: false });
}

/**
 * Create and deliver a message.
 * actor: { userId, username, role }   input: { channelId, content, type, attachments, replyTo, threadId, clientId, poll }
 * Returns { message, duplicate }. A retry with an already-stored clientId returns the stored
 * message (duplicate: true) and broadcasts nothing.
 */
async function createMessage(io, actor, input = {}) {
    const { channelId, type = 'text', attachments = [], replyTo, threadId, clientId } = input;
    const content = typeof input.content === 'string' ? input.content : '';
    if (!mongoose.isValidObjectId(channelId)) throw new ChatError('INVALID', 'Unknown channel.');
    if (content.length > 4000) throw new ChatError('INVALID', 'Messages are limited to 4000 characters.');
    if (clientId !== undefined && (typeof clientId !== 'string' || !/^[\w:-]{8,64}$/.test(clientId))) {
        throw new ChatError('INVALID', 'Invalid client message id.');
    }
    const isPoll = type === 'poll';
    if (!isPoll && !USER_TYPES.includes(type)) throw new ChatError('INVALID', 'Unknown message type.');
    if (!isPoll && !content.trim() && !(Array.isArray(attachments) && attachments.length)) {
        throw new ChatError('INVALID', 'Message is empty.');
    }

    const access = await channelAccess(actor.userId, channelId, { role: actor.role });
    if (!access.read || !access.write) throw forbidden(access);

    if (clientId) {
        const existing = await populate(Message.findOne({ sender: actor.userId, clientId }));
        if (existing) return { message: existing, duplicate: true };
    }
    await enforceSlowMode(access, actor.userId, channelId);

    const poll = isPoll ? validatePoll(input.poll) : undefined;
    const mentioned = await resolveMentions(content, channelId, actor.userId);
    const mentionEveryone = Boolean(content && EVERYONE_RE.test(content) &&
        (access.serverId ? atLeast(access.role, 'moderator') : true));
    const emojis = isPoll ? [] : await resolveCrossServerEmojis(content, actor.userId, access.serverId);

    let created;
    try {
        created = await Message.create({
            content: isPoll ? poll.question : content,
            sender: actor.userId,
            channel: channelId,
            type,
            attachments: Array.isArray(attachments) ? attachments.slice(0, 10) : [],
            replyTo: mongoose.isValidObjectId(replyTo) ? replyTo : undefined,
            threadId: mongoose.isValidObjectId(threadId) ? threadId : undefined,
            clientId,
            mentions: mentioned.map(u => u._id),
            mentionEveryone,
            emojis: emojis.length ? emojis : undefined,
            poll,
        });
    } catch (error) {
        if (error.code === 11000 && clientId) {   // a concurrent retry won the race
            return { message: await populate(Message.findOne({ sender: actor.userId, clientId })), duplicate: true };
        }
        throw error;
    }

    const message = await loadPopulated(created._id);
    if (created.threadId) await Message.updateOne({ _id: created.threadId }, { $inc: { threadCount: 1 } });
    const channel = await Channel.findByIdAndUpdate(channelId, { lastMessage: created._id, lastActivity: new Date() }, { new: true })
        .select('type members.user server name').lean();

    // Delivery. Thread replies are fetched by the thread panel, not pushed to the main timeline.
    if (isDirect(channel)) {
        emitToChannel(io, channel, 'message:new', message);
    } else if (!created.threadId) {
        io?.to(`channel:${channelId}`).emit('message:new', message);
    }
    // Lightweight signal for unread badges: everyone in the server, not just viewers of this channel
    if (channel?.server && !created.threadId && io) {
        io.to(`server:${String(channel.server)}`).emit('channel:activity', {
            channelId: String(channelId), serverId: String(channel.server), messageId: String(created._id),
            senderId: String(actor.userId), mentions: mentioned.map(u => String(u._id)), mentionEveryone,
            at: created.createdAt,
        });
    }

    // Side effects that must not delay or fail the send
    setImmediate(() => afterSend(io, actor, channel, message, mentioned, mentionEveryone).catch(error =>
        logger.error(`After-send tasks failed: ${error.message}`)));

    return { message, duplicate: false };
}

async function afterSend(io, actor, channel, message, mentioned, mentionEveryone) {
    const channelId = String(message.channel);
    const preview = (message.content || '').slice(0, 140) || 'Sent an attachment';

    // Mentions: in-app alert + unread mention badge + push to offline users
    let mentionIds = mentioned.map(u => String(u._id));
    if (mentionEveryone && channel?.server) {
        const server = await Server.findById(channel.server).select('members.user').lean();
        const everyone = (server?.members || []).map(m => String(m.user)).filter(id => id !== String(actor.userId));
        mentionIds = [...new Set([...mentionIds, ...everyone])];
    }
    if (mentionIds.length) {
        await bumpMentionCounts(mentionIds, channelId);
        mentionIds.forEach(id => io?.to(`user:${id}`).emit('notification:mention', {
            message, channelId, channelName: channel?.name || 'general',
            serverId: channel?.server ? String(channel.server) : null,
            mentionedBy: actor.username, type: 'mention',
        }));
        await push.notifyOffline(io, mentionIds, {
            title: `${actor.username} mentioned you${channel?.name && !isDirect(channel) ? ` in #${channel.name}` : ''}`,
            body: preview, url: isDirect(channel) ? `/dms?open=${channelId}` : `/channels?channel=${channelId}&message=${message._id}`,
            tag: `mention:${channelId}`,
        }, { pref: 'mentions' });
    }

    // DMs: push to the other participants who are offline
    if (isDirect(channel)) {
        const others = channel.members.map(m => String(m.user)).filter(id => id !== String(actor.userId) && !mentionIds.includes(id));
        await push.notifyOffline(io, others, {
            title: actor.username, body: preview, url: `/dms?open=${channelId}`, tag: `dm:${channelId}`,
        }, { pref: 'messages' });
    }

    // Link preview for the first URL of a plain text message
    const url = message.type === 'text' && !message.attachments?.length ? firstUrl(message.content) : null;
    if (url) {
        const linkPreview = await getLinkPreview(url);
        if (linkPreview) {
            await Message.updateOne({ _id: message._id }, { linkPreview });
            emitToChannel(io, channel, 'message:preview', { messageId: String(message._id), channelId, linkPreview });
        }
    }
}

/** Edit your own message; the previous text is kept in editHistory (last 20 versions). */
async function editMessage(io, actor, { messageId, content }) {
    if (!mongoose.isValidObjectId(messageId)) throw new ChatError('INVALID', 'Unknown message.');
    if (typeof content !== 'string' || !content.trim() || content.length > 4000) {
        throw new ChatError('INVALID', 'Messages must be 1 to 4000 characters.');
    }
    const message = await Message.findById(messageId).select('sender channel content editedAt createdAt isDeleted type');
    if (!message || message.isDeleted) throw new ChatError('NOT_FOUND', 'Message not found.');
    if (String(message.sender) !== String(actor.userId)) throw new ChatError('FORBIDDEN', 'You can only edit your own messages.');
    if (message.type === 'poll') throw new ChatError('INVALID', 'Polls cannot be edited.');
    const access = await channelAccess(actor.userId, message.channel, { role: actor.role });
    if (!access.write) throw forbidden(access);
    if (message.content === content) return loadPopulated(messageId);

    await Message.updateOne({ _id: messageId }, {
        $set: { content, isEdited: true, editedAt: new Date() },
        $push: { editHistory: { $each: [{ content: message.content, editedAt: message.editedAt || message.createdAt }], $slice: -20 } },
    });
    const updated = await loadPopulated(messageId);
    const channel = await Channel.findById(message.channel).select('type members.user').lean();
    emitToChannel(io, channel, 'message:updated', updated);
    return updated;
}

/** Authors delete their own messages; server moderators and above delete anyone's (audited). */
async function deleteMessage(io, actor, { messageId }) {
    if (!mongoose.isValidObjectId(messageId)) throw new ChatError('INVALID', 'Unknown message.');
    const message = await Message.findById(messageId).select('sender channel isDeleted');
    if (!message || message.isDeleted) throw new ChatError('NOT_FOUND', 'Message not found.');
    const own = String(message.sender) === String(actor.userId);
    const access = await channelAccess(actor.userId, message.channel, { role: actor.role });
    const moderator = Boolean(access.serverId) && atLeast(access.role, 'moderator');
    if (!own && !moderator && actor.role !== 'admin') throw new ChatError('FORBIDDEN', 'You cannot delete this message.');

    await Message.updateOne({ _id: messageId }, {
        $set: { isDeleted: true, content: '[Message deleted]', attachments: [], editHistory: [], linkPreview: null },
    });
    const channel = await Channel.findById(message.channel).select('type members.user').lean();
    emitToChannel(io, channel, 'message:deleted', { messageId: String(messageId), channelId: String(message.channel) });
    if (!own && access.serverId) {
        await audit(access.serverId, actor.userId, 'message.delete', { target: message.sender, channel: message.channel });
    }
    return true;
}

/** Pin or unpin. In server channels this needs moderator or above; in DMs any participant may. */
async function setPinned(io, actor, { messageId, channelId, pinned }) {
    if (!mongoose.isValidObjectId(messageId)) throw new ChatError('INVALID', 'Unknown message.');
    const access = await channelAccess(actor.userId, channelId, { role: actor.role });
    if (!access.read || !access.write) throw forbidden(access);
    if (access.serverId && !atLeast(access.role, 'moderator')) {
        throw new ChatError('FORBIDDEN', 'Only moderators can pin messages in this server.');
    }
    const updated = await Message.findOneAndUpdate({ _id: messageId, channel: channelId }, { isPinned: pinned }, { new: true });
    if (!updated) throw new ChatError('NOT_FOUND', 'Message not found in this channel.');
    await Channel.updateOne({ _id: channelId }, pinned ? { $addToSet: { pinnedMessages: messageId } } : { $pull: { pinnedMessages: messageId } });
    const channel = await Channel.findById(channelId).select('type members.user').lean();
    emitToChannel(io, channel, pinned ? 'message:pinned' : 'message:unpinned', { messageId: String(messageId), channelId: String(channelId) });
    if (access.serverId) {
        await audit(access.serverId, actor.userId, pinned ? 'message.pin' : 'message.unpin', { target: updated.sender, channel: channelId });
    }
    return updated;
}

/**
 * Vote on a poll option; voting again on the same option removes the vote.
 * Single-choice polls move the vote instead of adding a second one.
 */
async function votePoll(io, actor, { messageId, option }) {
    if (!mongoose.isValidObjectId(messageId)) throw new ChatError('INVALID', 'Unknown poll.');
    const message = await Message.findById(messageId).select('type channel poll isDeleted');
    if (!message || message.isDeleted || message.type !== 'poll') throw new ChatError('NOT_FOUND', 'Poll not found.');
    const index = Number(option);
    if (!Number.isInteger(index) || index < 0 || index >= message.poll.options.length) {
        throw new ChatError('INVALID', 'Unknown poll option.');
    }
    if (message.poll.closesAt && message.poll.closesAt < new Date()) throw new ChatError('CLOSED', 'This poll has closed.');
    const access = await channelAccess(actor.userId, message.channel, { role: actor.role });
    if (!access.write) throw forbidden(access);

    const userId = new mongoose.Types.ObjectId(String(actor.userId));
    const already = message.poll.options[index].votes.some(v => String(v) === String(userId));
    if (already) {
        await Message.updateOne({ _id: messageId }, { $pull: { [`poll.options.${index}.votes`]: userId } });
    } else {
        if (!message.poll.multi) await Message.updateOne({ _id: messageId }, { $pull: { 'poll.options.$[].votes': userId } });
        await Message.updateOne({ _id: messageId }, { $addToSet: { [`poll.options.${index}.votes`]: userId } });
    }
    const { poll } = await Message.findById(messageId).select('poll').lean();
    const channel = await Channel.findById(message.channel).select('type members.user').lean();
    emitToChannel(io, channel, 'poll:updated', { messageId: String(messageId), channelId: String(message.channel), poll });
    return poll;
}

/** Mark a channel read up to now: resets the unread and mention badges. */
async function markChannelRead(actor, channelId, messageId) {
    const access = await channelAccess(actor.userId, channelId, { role: actor.role });
    if (!access.read) throw forbidden(access);
    await ReadState.updateOne(
        { user: actor.userId, channel: channelId },
        { $set: { lastReadAt: new Date(), mentionCount: 0, ...(mongoose.isValidObjectId(messageId) ? { lastReadMessage: messageId } : {}) } },
        { upsert: true },
    );
}

/**
 * Unread and mention counts for the given channels (capped at 100 each).
 * With no read state yet, a server channel counts from when the user joined the server.
 */
async function unreadCounts(actor, channelIds) {
    const ids = [...new Set(channelIds.filter(id => mongoose.isValidObjectId(id)).map(String))].slice(0, 200);
    if (!ids.length) return {};
    const [states, channels] = await Promise.all([
        ReadState.find({ user: actor.userId, channel: { $in: ids } }).lean(),
        Channel.find({ _id: { $in: ids } }).select('server').lean(),
    ]);
    const stateBy = new Map(states.map(s => [String(s.channel), s]));
    const serverIds = [...new Set(channels.map(c => c.server && String(c.server)).filter(Boolean))];
    const servers = serverIds.length
        ? await Server.find({ _id: { $in: serverIds } }).select('members.user members.joinedAt').lean() : [];
    const joinedAt = new Map(servers.map(s => {
        const m = s.members.find(x => String(x.user) === String(actor.userId));
        return [String(s._id), m?.joinedAt || new Date(0)];
    }));

    const result = {};
    await Promise.all(channels.map(async (c) => {
        const id = String(c._id);
        if (!(await channelAccess(actor.userId, id, { role: actor.role })).read) return;
        const state = stateBy.get(id);
        const since = state?.lastReadAt?.getTime() > 0
            ? state.lastReadAt
            : (c.server ? joinedAt.get(String(c.server)) || new Date(0) : new Date(0));
        const count = await Message.countDocuments({
            channel: c._id, createdAt: { $gt: since }, sender: { $ne: actor.userId }, isDeleted: false, threadId: null,
        }, { limit: 100 });
        result[id] = { count, mentions: state?.mentionCount || 0 };
    }));
    return result;
}

module.exports = {
    ChatError, createMessage, editMessage, deleteMessage, setPinned, votePoll,
    markChannelRead, unreadCounts, loadPopulated, validatePoll,
};
