/**
 * Where a channel event goes: DMs fan out to each member's personal `user:<id>` room
 * (so a DM reaches you on any page), server channels go to the `channel:<id>` room
 * of whoever has the channel open.
 */
const isDirect = (channel) => channel && (channel.type === 'dm' || channel.type === 'group_dm');

function emitToChannel(io, channel, event, payload) {
    if (!io || !channel) return;
    if (isDirect(channel)) {
        const rooms = (channel.members || []).map(m => `user:${String(m.user?._id || m.user)}`);
        if (rooms.length) io.to(rooms).emit(event, payload);
    } else {
        io.to(`channel:${String(channel._id)}`).emit(event, payload);
    }
}

module.exports = { emitToChannel, isDirect };
