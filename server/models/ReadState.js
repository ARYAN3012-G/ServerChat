const mongoose = require('mongoose');

/**
 * Where a user has read up to in one channel. One small document per (user, channel)
 * instead of a growing `readBy` array on every message: unread count = messages from
 * others newer than `lastReadAt`, answered by the { channel, createdAt } index.
 * `mentionCount` is incremented when someone @mentions the user and reset on read.
 */
const readStateSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: mongoose.Schema.Types.ObjectId, ref: 'Channel', required: true },
    lastReadAt: { type: Date, default: () => new Date(0) },
    lastReadMessage: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
    mentionCount: { type: Number, default: 0 },
}, { timestamps: true });

readStateSchema.index({ user: 1, channel: 1 }, { unique: true });

module.exports = mongoose.model('ReadState', readStateSchema);
