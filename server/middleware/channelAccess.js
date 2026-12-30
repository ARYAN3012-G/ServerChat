const Channel = require('../models/Channel');
const Server = require('../models/Server');
const { channelAccess } = require('../utils/channelAccess');

/** Route guard: 403 unless the user may `need` ('read' | 'write') the :channelId channel. */
const requireChannelAccess = (need) => async (req, res, next) => {
    try {
        const access = await channelAccess(req.user._id, req.params.channelId, { role: req.user.role });
        if (!access[need]) return res.status(403).json({ message: 'You do not have access to this channel.' });
        next();
    } catch (error) {
        next(error);
    }
};

/** Same check for handlers that only know the message's channel. */
const canAccess = async (user, channelId, need) =>
    (await channelAccess(user._id, channelId, { role: user.role }))[need];

/** Channel ids a user belongs to (directly or through a server): scope for message search. */
const memberChannelIds = async (userId) => {
    const serverIds = await Server.find({ 'members.user': userId }).distinct('_id');
    return Channel.find({ $or: [{ 'members.user': userId }, { server: { $in: serverIds } }] }).distinct('_id');
};

module.exports = { requireChannelAccess, canAccess, memberChannelIds };
