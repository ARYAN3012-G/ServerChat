const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
    content: {
        type: String,
        maxlength: 4000,
    },
    sender: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
    channel: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Channel',
        required: true,
    },
    type: {
        type: String,
        enum: ['text', 'image', 'video', 'audio', 'file', 'system', 'voice_message', 'poll'],
        default: 'text',
    },
    attachments: [{
        url: String,
        publicId: String,
        filename: String,
        name: String,
        mimetype: String,
        type: { type: String },
        size: Number,
    }],
    // Reply / Thread
    replyTo: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Message',
    },
    threadId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Message',
    },
    threadCount: {
        type: Number,
        default: 0,
    },
    // Reactions
    reactions: [{
        emoji: String,
        users: [{
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        }],
    }],
    // Read receipts
    readBy: [{
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        readAt: {
            type: Date,
            default: Date.now,
        },
    }],
    // Status
    isPinned: {
        type: Boolean,
        default: false,
    },
    isEdited: {
        type: Boolean,
        default: false,
    },
    isDeleted: {
        type: Boolean,
        default: false,
    },
    editedAt: Date,
    // Previous versions, oldest first (capped at 20)
    editHistory: [{
        content: String,
        editedAt: Date,
        _id: false,
    }],
    // Sender-generated id: a retried send with the same id is stored only once
    clientId: { type: String, maxlength: 64 },
    // @mentions resolved at send time (only users who can read the channel)
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    mentionEveryone: { type: Boolean, default: false },
    // Custom emoji from the sender's other servers (Pro), so they render anywhere
    emojis: {
        type: [{ _id: false, name: { type: String, maxlength: 32 }, url: { type: String, maxlength: 500 } }],
        default: undefined,
    },
    // Open Graph card for the first link in the message (filled in after sending)
    linkPreview: {
        url: String,
        title: String,
        description: String,
        image: String,
        siteName: String,
    },
    // Poll (type === 'poll')
    poll: {
        question: String,
        options: [{
            text: String,
            votes: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        }],
        multi: { type: Boolean, default: false },
        closesAt: Date,
    },
    // Game challenge message
    gameSessionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'GameSession',
    },
    gameChallenge: {
        game: String,
        status: { type: String, enum: ['waiting', 'in_progress', 'finished', 'cancelled'], default: 'waiting' },
        players: [{ type: String }],
        winner: String,
    },
}, { timestamps: true });

// Indexes
messageSchema.index({ channel: 1, createdAt: -1 });
messageSchema.index({ sender: 1 });
messageSchema.index({ content: 'text' });
messageSchema.index({ threadId: 1 });
// Idempotent sends: one message per (sender, clientId)
messageSchema.index({ sender: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });
// Slow mode lookup: a user's latest message in a channel
messageSchema.index({ channel: 1, sender: 1, createdAt: -1 });

module.exports = mongoose.model('Message', messageSchema);
