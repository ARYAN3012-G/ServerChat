const mongoose = require('mongoose');

/**
 * Server moderation audit trail: who did what to whom, and when.
 * Entries expire after 90 days (TTL index) so the collection cannot grow without bound.
 */
const AUDIT_ACTIONS = [
    'member.kick', 'member.ban', 'member.unban', 'member.timeout', 'member.role',
    'message.delete', 'message.pin', 'message.unpin',
    'channel.update', 'invite.create', 'invite.revoke',
    'emoji.create', 'emoji.delete',
];

const auditLogSchema = new mongoose.Schema({
    server: { type: mongoose.Schema.Types.ObjectId, ref: 'Server', required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    target: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    channel: { type: mongoose.Schema.Types.ObjectId, ref: 'Channel' },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
});

auditLogSchema.index({ server: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
module.exports.AUDIT_ACTIONS = AUDIT_ACTIONS;
