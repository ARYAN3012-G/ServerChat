const ScheduledMessage = require('../models/ScheduledMessage');
const User = require('../models/User');
const Message = require('../models/Message');
const { logger } = require('../config/logger');
const { createMessage } = require('./messageService');
const push = require('./push');

/**
 * Sends scheduled messages and fires reminders when they fall due.
 *
 * Safe with several API instances running it at once:
 *   - each due item is claimed with one atomic findOneAndUpdate (pending -> processing),
 *     so only one instance gets it;
 *   - the message is sent with clientId "sched:<id>", so if an instance crashes after sending
 *     but before marking it sent, the retry finds the stored message instead of posting twice;
 *   - items stuck in "processing" for 5 minutes (crashed instance) go back to pending.
 */
const TICK_MS = 10 * 1000;
const BATCH = 50;
const STALE_MS = 5 * 60 * 1000;
let timer = null;

async function deliver(io, item) {
    const user = await User.findById(item.user).select('username role').lean();
    if (!user) throw new Error('User no longer exists');
    const actor = { userId: String(user._id), username: user.username, role: user.role };

    if (item.kind === 'reminder') {
        const target = item.message
            ? await Message.findById(item.message).select('content channel').lean() : null;
        const payload = {
            id: String(item._id), note: item.content, channelId: String(item.channel),
            messageId: item.message ? String(item.message) : null,
            messagePreview: target?.content?.slice(0, 140) || '',
        };
        io?.to(`user:${actor.userId}`).emit('reminder', payload);
        await push.notifyOffline(io, [actor.userId], {
            title: 'Reminder', body: item.content || payload.messagePreview || 'You asked to be reminded',
            url: `/channels?channel=${payload.channelId}${payload.messageId ? `&message=${payload.messageId}` : ''}`,
            tag: `reminder:${item._id}`,
        });
        return null;
    }

    const { message } = await createMessage(io, actor, {
        channelId: String(item.channel), content: item.content, clientId: `sched:${item._id}`,
    });
    return message._id;
}

async function tick(io) {
    const now = new Date();
    await ScheduledMessage.updateMany(
        { status: 'processing', claimedAt: { $lt: new Date(now.getTime() - STALE_MS) } },
        { $set: { status: 'pending' } },
    );
    let processed = 0;
    for (; processed < BATCH; processed++) {
        const item = await ScheduledMessage.findOneAndUpdate(
            { status: 'pending', sendAt: { $lte: now } },
            { $set: { status: 'processing', claimedAt: new Date() } },
            { sort: { sendAt: 1 }, new: true },
        );
        if (!item) break;
        try {
            const sentMessage = await deliver(io, item);
            await ScheduledMessage.updateOne({ _id: item._id }, { $set: { status: 'sent', sentMessage } });
            io?.to(`user:${String(item.user)}`).emit('scheduled:sent', { id: String(item._id), kind: item.kind });
        } catch (error) {
            await ScheduledMessage.updateOne({ _id: item._id }, { $set: { status: 'failed', error: error.message } });
            io?.to(`user:${String(item.user)}`).emit('scheduled:failed', { id: String(item._id), error: error.message });
            logger.warn(`Scheduled ${item.kind} ${item._id} failed: ${error.message}`);
        }
    }
    return processed;
}

function startScheduler(io) {
    if (timer) return;
    timer = setInterval(() => tick(io).catch(error => logger.error(`Scheduler tick failed: ${error.message}`)), TICK_MS);
    timer.unref();
    logger.info('Scheduler started (scheduled messages and reminders)');
}

function stopScheduler() {
    clearInterval(timer);
    timer = null;
}

module.exports = { tick, startScheduler, stopScheduler };
