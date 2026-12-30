const AuditLog = require('../models/AuditLog');
const { logger } = require('../config/logger');
const { invalidateChannelAccess } = require('../utils/channelAccess');

/** Record a moderation action. Never throws: a failed log write must not undo the action. */
async function audit(serverId, actorId, action, { target, channel, details } = {}) {
    if (!serverId) return;
    try {
        await AuditLog.create({ server: serverId, actor: actorId, action, target, channel, details });
    } catch (error) {
        logger.error(`Audit log write failed (${action}): ${error.message}`);
    }
}

/**
 * Drop cached channel permissions for a user on this instance and, when the Redis adapter
 * is on, on every other instance too, so a ban or timeout applies everywhere at once.
 */
function invalidateEverywhere(io, filter) {
    invalidateChannelAccess(filter);
    if (!io?.multiInstance) return;   // single instance: nothing else to notify
    try {
        io.serverSideEmit('access:invalidate', filter);
    } catch (error) {
        // Adapter without server-side events: other instances expire their cache within the TTL
    }
}

module.exports = { audit, invalidateEverywhere };
