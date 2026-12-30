const mongoose = require('mongoose');

/**
 * A message to post later, or a reminder to show the user later.
 * The scheduler claims due items atomically (pending -> processing), so several API
 * instances can run it at once without sending anything twice.
 */
const scheduledMessageSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['message', 'reminder'], default: 'message' },
    channel: { type: mongoose.Schema.Types.ObjectId, ref: 'Channel', required: true },
    content: { type: String, maxlength: 4000, default: '' },
    // Reminder: the message it points at (optional)
    message: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
    sendAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'processing', 'sent', 'failed', 'cancelled'], default: 'pending' },
    claimedAt: Date,
    sentMessage: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
    error: String,
}, { timestamps: true });

scheduledMessageSchema.index({ status: 1, sendAt: 1 });
scheduledMessageSchema.index({ user: 1, status: 1, sendAt: 1 });

module.exports = mongoose.model('ScheduledMessage', scheduledMessageSchema);
