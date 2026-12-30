const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { auth } = require('../middleware/auth');
const ScheduledMessage = require('../models/ScheduledMessage');
const Message = require('../models/Message');
const { canAccess } = require('../middleware/channelAccess');

/**
 * Scheduled messages ("send at 9 AM") and reminders ("remind me in 1 hour").
 *   POST   /api/scheduled   { kind: 'message', channelId, content, sendAt }
 *                           { kind: 'reminder', channelId, messageId?, content?, sendAt }
 *   GET    /api/scheduled   my pending items, soonest first
 *   DELETE /api/scheduled/:id   cancel a pending item
 */
const MAX_PENDING = 25;
const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

router.post('/', auth, async (req, res, next) => {
    try {
        const { kind = 'message', channelId, messageId, sendAt } = req.body || {};
        const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
        if (!['message', 'reminder'].includes(kind)) return res.status(400).json({ message: 'Unknown kind' });
        if (!mongoose.isValidObjectId(channelId)) return res.status(400).json({ message: 'Unknown channel' });
        const when = new Date(sendAt);
        const ahead = when.getTime() - Date.now();
        if (Number.isNaN(ahead) || ahead < 30 * 1000 || ahead > MAX_AHEAD_MS) {
            return res.status(400).json({ message: 'Pick a time between 1 minute and 30 days from now.' });
        }
        if (content.length > 4000) return res.status(400).json({ message: 'Messages are limited to 4000 characters.' });
        if (kind === 'message' && !content) return res.status(400).json({ message: 'Message is empty.' });

        // Posting later needs permission to post now; a reminder only needs to see the channel
        if (!(await canAccess(req.user, channelId, kind === 'message' ? 'write' : 'read'))) {
            return res.status(403).json({ message: 'You do not have access to this channel.' });
        }
        if (messageId !== undefined && messageId !== null) {
            if (!mongoose.isValidObjectId(messageId) || !(await Message.exists({ _id: messageId, channel: channelId }))) {
                return res.status(400).json({ message: 'Message not found in this channel.' });
            }
        }
        const pending = await ScheduledMessage.countDocuments({ user: req.user._id, status: 'pending' });
        if (pending >= MAX_PENDING) return res.status(400).json({ message: `You can have at most ${MAX_PENDING} scheduled items.` });

        const item = await ScheduledMessage.create({
            user: req.user._id, kind, channel: channelId, content, sendAt: when,
            message: kind === 'reminder' && messageId ? messageId : undefined,
        });
        res.status(201).json({ scheduled: item });
    } catch (error) {
        next(error);
    }
});

router.get('/', auth, async (req, res, next) => {
    try {
        const items = await ScheduledMessage.find({ user: req.user._id, status: 'pending' })
            .sort({ sendAt: 1 })
            .populate('channel', 'name type server')
            .lean();
        res.json({ scheduled: items });
    } catch (error) {
        next(error);
    }
});

router.delete('/:id', auth, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
        const item = await ScheduledMessage.findOneAndUpdate(
            { _id: req.params.id, user: req.user._id, status: 'pending' },
            { $set: { status: 'cancelled' } },
            { new: true },
        );
        if (!item) return res.status(404).json({ message: 'Nothing pending with that id' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
