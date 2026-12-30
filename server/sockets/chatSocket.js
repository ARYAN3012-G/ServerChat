const mongoose = require('mongoose');
const Message = require('../models/Message');
const Channel = require('../models/Channel');
const Server = require('../models/Server');
const { logger } = require('../config/logger');
const { channelAccess } = require('../utils/channelAccess');
const { emitToChannel } = require('../utils/broadcast');
const {
    ChatError, createMessage, editMessage, deleteMessage, setPinned, votePoll, markChannelRead,
} = require('../services/messageService');

module.exports = (io, socket) => {
    const actor = () => ({ userId: socket.userId, username: socket.username, role: socket.role });
    // Authorization: may this socket read / write in the channel? (cached, see utils/channelAccess)
    const can = async (channelId, need) =>
        (await channelAccess(socket.userId, channelId, { role: socket.role }))[need];
    const deny = (event, channelId) =>
        socket.emit('chat:error', { event, channelId, message: 'You do not have access to this channel.' });
    const reply = (ack, payload) => { if (typeof ack === 'function') ack(payload); };
    // Report a failure through the ack if the client sent one, otherwise as a chat:error event
    const fail = (event, error, ack, channelId) => {
        const known = error instanceof ChatError;
        if (!known) logger.error(`${event} failed: ${error.message}`);
        const payload = {
            ok: false, event, channelId, code: known ? error.code : 'ERROR',
            message: known ? error.message : 'Something went wrong. Please try again.',
            ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
            ...(error.until ? { until: error.until } : {}),
        };
        if (typeof ack === 'function') ack(payload);
        else socket.emit('chat:error', payload);
    };
    // Per-socket token bucket for message writes (see utils/socketRateLimit)
    const throttled = (event, ack) => {
        if (!socket.allowMessage || socket.allowMessage()) return false;
        const payload = { ok: false, event, code: 'RATE_LIMITED', retryAfter: 1, message: 'You are sending messages too fast. Please slow down.' };
        if (typeof ack === 'function') ack(payload);
        else socket.emit('chat:error', payload);
        return true;
    };

    // Simple command bot for channels named "integration"
    const runBot = (populated, channelId, content, type, threadId) => {
        if (threadId || type === 'system' || typeof content !== 'string') return;
        Channel.findById(channelId).select('name').lean().then((channel) => {
            if (channel?.name !== 'integration') return;
            setTimeout(async () => {
                let botReply = '';
                const msgContent = content.toLowerCase().trim();

                if (msgContent === '/help') {
                    botReply = `🤖 **Available Commands:**\n\`/help\` - This menu\n\`/joke\` - Random joke\n\`/quote\` - Inspiration\n\`/flip\` - Flip a coin\n\`/roll\` - Roll a dice`;
                } else if (msgContent === '/joke') {
                    const jokes = [
                        "Why do programmers prefer dark mode? Because light attracts bugs.",
                        "There are 10 types of people in the world: those who understand binary, and those who don't.",
                        "A SQL query goes into a bar, walks up to two tables and asks... 'Can I join you?'"
                    ];
                    botReply = `🤖 ${jokes[Math.floor(Math.random() * jokes.length)]}`;
                } else if (msgContent === '/quote') {
                    const quotes = [
                        "The only way to do great work is to love what you do. - Steve Jobs",
                        "Life is what happens when you're busy making other plans. - John Lennon",
                        "The future belongs to those who believe in the beauty of their dreams. - Eleanor Roosevelt"
                    ];
                    botReply = `💬 *"${quotes[Math.floor(Math.random() * quotes.length)]}"*`;
                } else if (msgContent === '/flip') {
                    botReply = `🪙 The coin landed on: **${Math.random() > 0.5 ? 'Heads' : 'Tails'}**`;
                } else if (msgContent.startsWith('/roll')) {
                    const sides = parseInt(msgContent.split(' ')[1]) || 6;
                    botReply = `🎲 You rolled a **${Math.floor(Math.random() * sides) + 1}** (1-${sides})`;
                } else if (msgContent.includes('hello') || msgContent.includes('hi')) {
                    botReply = `👋 Hello there <@${socket.userId}>! How can I help you today? Type \`/help\` to see what I can do.`;
                } else {
                    botReply = `🤖 I'm a simple integration bot. I don't understand "${content}". Try \`/help\` for a list of commands I do know!`;
                }

                try {
                    const botMsg = await Message.create({
                        content: botReply,
                        sender: socket.userId,
                        channel: channelId,
                        type: 'system',
                    });

                    const popBotMsg = await Message.findById(botMsg._id).populate('sender', 'username avatar status');
                    
                    io.to(`channel:${channelId}`).emit('message:new', popBotMsg);
                    
                    await Channel.findByIdAndUpdate(channelId, {
                        lastMessage: botMsg._id,
                        lastActivity: new Date(),
                    });
                } catch (err) {
                    logger.error(`Failed to send bot response: ${err.message}`);
                }
            }, 800);
        }).catch(error => logger.error(`Bot lookup failed: ${error.message}`));
    };

    // Join a channel room (only channels the user may read)
    socket.on('channel:join', async (channelId) => {
        try {
            if (!(await can(channelId, 'read'))) return deny('channel:join', channelId);
            socket.join(`channel:${channelId}`);
            logger.debug(`${socket.username} joined channel ${channelId}`);
        } catch (error) {
            logger.error(`Channel join error: ${error.message}`);
        }
    });

    // Leave a channel room
    socket.on('channel:leave', (channelId) => {
        socket.leave(`channel:${channelId}`);
    });

    // Voice channel join (enforces single channel at a time)
    socket.on('voice:join', async ({ channelId }) => {
        if (!(await can(channelId, 'read').catch(() => false))) return deny('voice:join', channelId);
        // Auto-leave previous voice channel
        if (socket.currentVoiceChannel && socket.currentVoiceChannel !== channelId) {
            socket.leave(`voice:${socket.currentVoiceChannel}`);
            io.to(`channel:${socket.currentVoiceChannel}`).emit('voice:user-left', {
                channelId: socket.currentVoiceChannel,
                userId: socket.userId,
            });
        }
        socket.currentVoiceChannel = channelId;
        socket.join(`voice:${channelId}`);

        // Get list of existing users in this voice channel (before broadcasting join)
        const room = io.sockets.adapter.rooms.get(`voice:${channelId}`);
        const existingUsers = [];
        if (room) {
            for (const socketId of room) {
                const memberSocket = io.sockets.sockets.get(socketId);
                if (memberSocket && memberSocket.userId !== socket.userId) {
                    existingUsers.push({
                        userId: memberSocket.userId,
                        username: memberSocket.username,
                        socketId: memberSocket.id,
                    });
                }
            }
        }

        // Tell the joining user who is already in the channel (so they can create peer connections)
        socket.emit('voice:existing-users', {
            channelId,
            users: existingUsers,
        });

        // Tell everyone else that a new user joined
        socket.to(`voice:${channelId}`).emit('voice:user-joined', {
            channelId,
            userId: socket.userId,
            username: socket.username,
            socketId: socket.id,
        });
        // Also emit to the channel room for sidebar display
        io.to(`channel:${channelId}`).emit('voice:user-joined', {
            channelId,
            userId: socket.userId,
            username: socket.username,
        });

        logger.debug(`${socket.username} joined voice channel ${channelId} (${existingUsers.length} existing users)`);
    });

    // Voice channel leave
    socket.on('voice:leave', ({ channelId }) => {
        socket.currentVoiceChannel = null;
        socket.leave(`voice:${channelId}`);
        io.to(`channel:${channelId}`).emit('voice:user-left', {
            channelId,
            userId: socket.userId,
        });
        // Also notify voice room peers so they tear down peer connections
        io.to(`voice:${channelId}`).emit('voice:peer-left', {
            channelId,
            userId: socket.userId,
        });
    });

    // WebRTC signaling for voice channels (mesh networking)
    socket.on('voice:offer', ({ targetSocketId, offer, channelId }) => {
        io.to(targetSocketId).emit('voice:offer', {
            offer,
            from: socket.userId,
            fromSocketId: socket.id,
            channelId,
        });
    });

    socket.on('voice:answer', ({ targetSocketId, answer, channelId }) => {
        io.to(targetSocketId).emit('voice:answer', {
            answer,
            from: socket.userId,
            fromSocketId: socket.id,
            channelId,
        });
    });

    socket.on('voice:ice-candidate', ({ targetSocketId, candidate, channelId }) => {
        io.to(targetSocketId).emit('voice:ice-candidate', {
            candidate,
            from: socket.userId,
            fromSocketId: socket.id,
            channelId,
        });
    });

    // Broadcast user media state changes (mute/video/screen) to voice channel peers
    socket.on('voice:user-state', ({ channelId, isMuted, isVideoOn, isScreenSharing }) => {
        if (channelId) {
            socket.to(`voice:${channelId}`).emit('voice:user-state', {
                userId: socket.userId,
                isMuted,
                isVideoOn,
                isScreenSharing,
            });
        }
    });

    // Admin force mute: server owner can mute others' audio/video
    socket.on('voice:admin-mute', async ({ channelId, targetUserId, type }) => {
        try {
            const channel = await Channel.findById(channelId).populate('server');
            if (!channel) return;

            const Server = require('../models/Server');
            const serverId = channel.server?._id || channel.server;
            const server = await Server.findById(serverId);
            if (!server) return;

            // Check if requester is the server owner
            if (server.owner.toString() !== socket.userId) {
                socket.emit('error', { message: 'Only the server owner can mute others' });
                return;
            }

            // Find target user's socket and send mute command
            const room = io.sockets.adapter.rooms.get(`voice:${channelId}`);
            if (room) {
                for (const socketId of room) {
                    const memberSocket = io.sockets.sockets.get(socketId);
                    if (memberSocket && memberSocket.userId === targetUserId) {
                        memberSocket.emit('voice:admin-muted', { type });
                        // Broadcast state change to all peers
                        io.to(`voice:${channelId}`).emit('voice:user-state', {
                            userId: targetUserId,
                            ...(type === 'audio' ? { isMuted: true } : { isVideoOn: false }),
                        });
                        break;
                    }
                }
            }
            logger.debug(`${socket.username} admin-muted ${targetUserId} (${type}) in channel ${channelId}`);
        } catch (error) {
            logger.error(`Admin mute error: ${error.message}`);
        }
    });

    // Invite users to a voice channel call
    socket.on('voice:invite', async ({ channelId, targetUserIds, callType }) => {
        try {
            const channel = await Channel.findById(channelId).populate('server');
            const channelName = channel?.name || 'Voice Channel';
            const serverName = channel?.server?.name || 'Server';

            (targetUserIds || []).forEach(userId => {
                io.to(`user:${userId}`).emit('voice:call-invite', {
                    channelId,
                    channelName,
                    serverName,
                    callType: callType || 'voice',
                    from: {
                        userId: socket.userId,
                        username: socket.username,
                    },
                });
            });

            logger.debug(`${socket.username} invited ${targetUserIds?.length} users to voice channel ${channelId}`);
        } catch (error) {
            logger.error(`Voice invite error: ${error.message}`);
        }
    });

    // Send a message. With an ack callback the client learns the outcome:
    //   { ok: true, message, duplicate }  or  { ok: false, code, message, retryAfter? }
    // Retries carry the same clientId, so a message is stored at most once.
    socket.on('message:send', async (data, ack) => {
        const { channelId, content, type = 'text', attachments = [], replyTo, threadId, clientId } = data || {};
        try {
            if (throttled('message:send', ack)) return;
            const { message, duplicate } = await createMessage(io, actor(), {
                channelId, content, type, attachments, replyTo, threadId, clientId,
            });
            reply(ack, { ok: true, duplicate, message });
            if (!duplicate) runBot(message, channelId, content, type, threadId);
        } catch (error) {
            fail('message:send', error, ack, channelId);
        }
    });

    // Create a poll: { channelId, question, options: [..], multi, durationHours, clientId }
    socket.on('poll:create', async (data, ack) => {
        const { channelId, clientId, ...poll } = data || {};
        try {
            if (throttled('poll:create', ack)) return;
            const { message, duplicate } = await createMessage(io, actor(), { channelId, type: 'poll', clientId, poll });
            reply(ack, { ok: true, duplicate, message });
        } catch (error) {
            fail('poll:create', error, ack, channelId);
        }
    });

    // Vote (or un-vote) on a poll option: { messageId, option }
    socket.on('poll:vote', async (data, ack) => {
        try {
            if (throttled('poll:vote', ack)) return;
            const poll = await votePoll(io, actor(), data || {});
            reply(ack, { ok: true, poll });
        } catch (error) {
            fail('poll:vote', error, ack);
        }
    });

    // Edit a message (own messages only; previous text goes to editHistory)
    socket.on('message:edit', async (data, ack) => {
        try {
            if (throttled('message:edit', ack)) return;
            const message = await editMessage(io, actor(), data || {});
            reply(ack, { ok: true, message });
        } catch (error) {
            fail('message:edit', error, ack);
        }
    });

    // Delete a message (own, or anyone's for server moderators)
    socket.on('message:delete', async (data, ack) => {
        try {
            await deleteMessage(io, actor(), data || {});
            reply(ack, { ok: true });
        } catch (error) {
            fail('message:delete', error, ack);
        }
    });

    // Typing indicator (only members who can post may announce typing)
    socket.on('typing:start', async (channelId) => {
        if (!(await can(channelId, 'write').catch(() => false))) return;
        socket.to(`channel:${channelId}`).emit('typing:start', {
            userId: socket.userId,
            username: socket.username,
            channelId,
        });
    });

    socket.on('typing:stop', async (channelId) => {
        if (!(await can(channelId, 'write').catch(() => false))) return;
        socket.to(`channel:${channelId}`).emit('typing:stop', {
            userId: socket.userId,
            channelId,
        });
    });

    // Read receipts ("Seen" ticks) for one message
    socket.on('message:read', async (data) => {
        try {
            const { channelId, messageId } = data || {};
            if (!(await can(channelId, 'read'))) return;
            const updated = await Message.findOneAndUpdate(
                { _id: messageId, channel: channelId, 'readBy.user': { $ne: socket.userId } },
                { $push: { readBy: { user: socket.userId, readAt: new Date() } } },
            ).select('_id');
            if (!updated) return;
            const channel = await Channel.findById(channelId).select('type members.user').lean();
            emitToChannel(io, channel, 'message:read', { messageId, userId: socket.userId, channelId });
        } catch (error) {
            logger.error(`Read receipt error: ${error.message}`);
        }
    });

    // Channel read up to now: clears its unread and mention badges on all of this user's devices
    socket.on('channel:read', async (data, ack) => {
        try {
            const { channelId, messageId } = data || {};
            await markChannelRead(actor(), channelId, messageId);
            io.to(`user:${socket.userId}`).emit('channel:read', { channelId });
            reply(ack, { ok: true });
        } catch (error) {
            fail('channel:read', error, ack, data?.channelId);
        }
    });

    // Subscribe to a server's activity feed (unread badges) after joining or creating it
    socket.on('server:subscribe', async (serverId) => {
        try {
            if (!mongoose.isValidObjectId(serverId)) return;
            const isMember = await Server.exists({ _id: serverId, 'members.user': socket.userId });
            if (isMember) socket.join(`server:${serverId}`);
        } catch (error) {
            logger.error(`Server subscribe error: ${error.message}`);
        }
    });

    // Reaction
    socket.on('message:react', async (data) => {
        try {
            const { messageId, emoji } = data || {};
            if (throttled('message:react')) return;
            if (typeof emoji !== 'string' || !emoji || emoji.length > 40) return;
            const message = await Message.findById(messageId);

            if (!message) return;
            if (!(await can(message.channel, 'write'))) return deny('message:react', message.channel);

            const existingReaction = message.reactions.find(r => r.emoji === emoji);
            if (existingReaction) {
                const userIndex = existingReaction.users.findIndex(u => String(u) === socket.userId);
                if (userIndex > -1) {
                    existingReaction.users.splice(userIndex, 1);
                    if (existingReaction.users.length === 0) {
                        message.reactions = message.reactions.filter(r => r.emoji !== emoji);
                    }
                } else {
                    existingReaction.users.push(socket.userId);
                }
            } else {
                if (message.reactions.length >= 20) return;
                message.reactions.push({ emoji, users: [socket.userId] });
            }

            await message.save();

            const channel = await Channel.findById(message.channel).select('type members.user').lean();
            emitToChannel(io, channel, 'message:reacted', { messageId, reactions: message.reactions });
        } catch (error) {
            logger.error(`Reaction error: ${error.message}`);
        }
    });

    // Pin / unpin (moderators in server channels; any participant in DMs)
    socket.on('message:pin', async (data, ack) => {
        try {
            if (throttled('message:pin', ack)) return;
            await setPinned(io, actor(), { ...(data || {}), pinned: true });
            reply(ack, { ok: true });
        } catch (error) {
            fail('message:pin', error, ack, data?.channelId);
        }
    });

    socket.on('message:unpin', async (data, ack) => {
        try {
            if (throttled('message:unpin', ack)) return;
            await setPinned(io, actor(), { ...(data || {}), pinned: false });
            reply(ack, { ok: true });
        } catch (error) {
            fail('message:unpin', error, ack, data?.channelId);
        }
    });

    // DM Chat Background sync
    socket.on('dm:background', async (data) => {
        try {
            const { channelId, background } = data || {};
            if (!channelId) return;
            if (!(await can(channelId, 'write'))) return deny('dm:background', channelId);

            // Save background to channel
            await Channel.findByIdAndUpdate(channelId, {
                $set: { background: background || '' }
            });

            // Broadcast to all members in the channel (including the sender so they get confirmation)
            const channel = await Channel.findById(channelId);
            if (channel && (channel.type === 'dm' || channel.type === 'group_dm')) {
                channel.members.forEach(member => {
                    io.to(`user:${member.user.toString()}`).emit('dm:background:changed', {
                        channelId,
                        background: background || '',
                        changedBy: socket.userId,
                    });
                });
            }

            logger.debug(`${socket.username} changed background for channel ${channelId}`);
        } catch (error) {
            logger.error(`Background change error: ${error.message}`);
        }
    });
};
