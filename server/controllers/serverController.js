const { limitsFor } = require('../services/subscription');

/** Server Boost: the member limit depends on the owner's plan (Pro 500, Free 100). */
async function memberLimit(server) {
    const User = require('../models/User');
    const owner = await User.findById(server.owner, 'role subscription').lean();
    return limitsFor(owner).serverMembers;
}
const Server = require('../models/Server');
const Channel = require('../models/Channel');
const JoinRequest = require('../models/JoinRequest');
const { logger } = require('../config/logger');
const { getIO } = require('../sockets');
const { ROLES, atLeast, outranks, memberOf, isBanned } = require('../utils/permissions');
const { audit, invalidateEverywhere } = require('../services/audit');
const { evictFromServerRooms } = require('./moderationController');

// Create a new server
exports.createServer = async (req, res, next) => {
    try {
        const { name, description, isPublic } = req.body;

        const server = await Server.create({
            name,
            description,
            isPublic: isPublic || false,
            owner: req.user._id,
            members: [{
                user: req.user._id,
                role: 'owner',
                joinedAt: new Date(),
            }],
            memberCount: 1,
        });

        // Create default channels
        const generalChannel = await Channel.create({
            name: 'general',
            type: 'text',
            server: server._id,
            owner: req.user._id,
        });

        const voiceChannel = await Channel.create({
            name: 'General Voice',
            type: 'voice',
            server: server._id,
            owner: req.user._id,
        });

        server.channels.push(generalChannel._id, voiceChannel._id);
        server.systemChannel = generalChannel._id;

        // Create default category
        server.categories.push({
            name: 'Text Channels',
            position: 0,
            channels: [generalChannel._id],
        });
        server.categories.push({
            name: 'Voice Channels',
            position: 1,
            channels: [voiceChannel._id],
        });

        await server.save();

        const populated = await Server.findById(server._id)
            .populate('owner', 'username avatar status')
            .populate('channels')
            .populate('members.user', 'username avatar status');

        res.status(201).json(populated);
    } catch (error) {
        next(error);
    }
};

// Get all servers for the current user
exports.getMyServers = async (req, res, next) => {
    try {
        const servers = await Server.find({ 'members.user': req.user._id })
            .populate('owner', 'username avatar')
            .populate('channels')
            .select('name icon description memberCount boostTier inviteCode');

        res.json(servers);
    } catch (error) {
        next(error);
    }
};

// Get single server by ID
exports.getServer = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id)
            .populate('owner', 'username avatar status')
            .populate('channels')
            .populate('members.user', 'username avatar status customStatus lastSeen');

        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        // Check if user is a member
        const isMember = server.members.some(m => m.user._id.toString() === req.user._id.toString());
        if (!isMember && !server.isPublic) {
            return res.status(403).json({ message: 'You are not a member of this server' });
        }

        // Ban list and invite links are for admins only
        const me = memberOf(server, req.user._id);
        const body = server.toObject();
        if (!me || !atLeast(me.role, 'admin')) {
            delete body.bans;
            body.inviteLinks = (body.inviteLinks || []).filter(l => String(l.createdBy) === String(req.user._id));
        }
        res.json(body);
    } catch (error) {
        next(error);
    }
};

// Join server via invite code
exports.joinServer = async (req, res, next) => {
    try {
        const { inviteCode } = req.params;

        // Check permanent invite code
        let server = await Server.findOne({ inviteCode });

        // Check invite links
        if (!server) {
            server = await Server.findOne({ 'inviteLinks.code': inviteCode });
            if (server) {
                const invite = server.inviteLinks.find(l => l.code === inviteCode);
                if (invite.expiresAt && invite.expiresAt < new Date()) {
                    return res.status(400).json({ message: 'Invite link has expired' });
                }
                if (invite.maxUses > 0 && invite.uses >= invite.maxUses) {
                    return res.status(400).json({ message: 'Invite link has reached maximum uses' });
                }
                invite.uses += 1;
            }
        }

        if (!server) {
            return res.status(404).json({ message: 'Invalid invite code' });
        }

        if (isBanned(server, req.user._id)) {
            return res.status(403).json({ message: 'You are banned from this server' });
        }

        // Check if already a member
        const isMember = server.members.some(m => m.user.toString() === req.user._id.toString());
        if (isMember) {
            return res.status(400).json({ message: 'You are already a member of this server', alreadyMember: true, serverId: server._id });
        }

        // Check if server is full (Server Boost: 500 members when the owner has Pro, 100 otherwise)
        const limit = await memberLimit(server);
        if (server.memberCount >= limit) {
            return res.status(400).json({ code: 'SERVER_FULL', message: `This server is full (${limit} members)` });
        }

        // ── PRIVATE SERVER: create join request instead of adding directly ──
        if (!server.isPublic) {
            // Check for existing pending request
            const existing = await JoinRequest.findOne({ server: server._id, user: req.user._id, status: 'pending' });
            if (existing) {
                return res.status(200).json({ pending: true, message: 'Your join request is already pending approval' });
            }
            await JoinRequest.create({
                server: server._id,
                user: req.user._id,
                message: req.body?.message || '',
                inviteCode,
            });
            // Notify server admins via socket
            try {
                const io = getIO();
                if (io) {
                    const adminIds = server.members.filter(m => ['owner', 'admin'].includes(m.role)).map(m => m.user.toString());
                    adminIds.forEach(aid => io.to(`user:${aid}`).emit('server:join-request', { serverId: server._id.toString(), username: req.user.username }));
                }
            } catch (e) { logger.error('Failed to notify admins:', e); }
            return res.status(200).json({ pending: true, message: 'Join request sent! Waiting for admin approval.' });
        }

        // ── PUBLIC SERVER: join directly ──
        server.members.push({ user: req.user._id, role: 'member', joinedAt: new Date() });
        server.memberCount += 1;
        await server.save();

        const populated = await Server.findById(server._id)
            .populate('owner', 'username avatar')
            .populate('channels')
            .populate('members.user', 'username avatar status');

        // Notify all existing members in real-time
        try {
            const io = getIO();
            if (io) {
                io.in(`user:${req.user._id}`).socketsJoin(`server:${server._id}`);
                const channelIds = populated.channels.map(ch => ch._id.toString());
                channelIds.forEach(chId => {
                    io.to(`channel:${chId}`).emit('server:member-joined', {
                        serverId: server._id.toString(),
                        member: {
                            user: { _id: req.user._id, username: req.user.username, avatar: req.user.avatar, status: req.user.status || 'online' },
                            role: 'member',
                            joinedAt: new Date(),
                        },
                    });
                });
            }
        } catch (socketErr) {
            logger.error('Failed to emit server:member-joined:', socketErr);
        }

        res.json(populated);
    } catch (error) {
        next(error);
    }
};

// Leave server
exports.leaveServer = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        if (server.owner.toString() === req.user._id.toString()) {
            return res.status(400).json({ message: 'Owner cannot leave. Transfer ownership or delete the server.' });
        }

        server.members = server.members.filter(m => m.user.toString() !== req.user._id.toString());
        server.memberCount = Math.max(0, server.memberCount - 1);
        await server.save();
        invalidateEverywhere(getIO(), { userId: String(req.user._id) });
        await evictFromServerRooms(server, req.user._id);

        res.json({ message: 'Left server successfully' });
    } catch (error) {
        next(error);
    }
};

// Update server
exports.updateServer = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        // Only owner and admins can update
        const member = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!member || !['owner', 'admin'].includes(member.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const { name, description, isPublic } = req.body;
        if (name) server.name = name;
        if (description !== undefined) server.description = description;
        if (isPublic !== undefined) server.isPublic = isPublic;

        await server.save();

        res.json(server);
    } catch (error) {
        next(error);
    }
};

// Delete server (owner only)
exports.deleteServer = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        if (server.owner.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'Only the owner can delete the server' });
        }

        // Delete all channels in this server
        await Channel.deleteMany({ server: server._id });
        await Server.findByIdAndDelete(server._id);

        res.json({ message: 'Server deleted' });
    } catch (error) {
        next(error);
    }
};

// Generate invite link
exports.createInvite = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        const member = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!member) {
            return res.status(403).json({ message: 'You are not a member of this server' });
        }

        const expiresIn = Number(req.body?.expiresIn) || 0;     // hours, 0 = never
        const maxUses = Math.floor(Number(req.body?.maxUses) || 0); // 0 = unlimited
        if (expiresIn < 0 || expiresIn > 24 * 30 || maxUses < 0 || maxUses > 1000) {
            return res.status(400).json({ message: 'Invites can last up to 30 days and allow up to 1000 uses' });
        }
        const activeMine = server.inviteLinks.filter(l => String(l.createdBy) === String(req.user._id)).length;
        if (activeMine >= 20) return res.status(400).json({ message: 'You already have 20 invites; revoke some first' });
        const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 60 * 60 * 1000) : null;

        const code = server.createInvite(req.user._id, { expiresAt, maxUses });
        await server.save();
        await audit(server._id, req.user._id, 'invite.create', { details: { code, expiresIn, maxUses } });

        res.json({
            code,
            inviteUrl: `${process.env.CLIENT_URL}/invite/${code}`,
            expiresAt,
            maxUses: maxUses || 'unlimited',
        });
    } catch (error) {
        next(error);
    }
};

// Discover public servers
exports.discoverServers = async (req, res, next) => {
    try {
        const { search, page = 1, limit = 20 } = req.query;
        const query = { isPublic: true };

        if (search) {
            query.$text = { $search: search };
        }

        const servers = await Server.find(query)
            .populate('owner', 'username avatar')
            .select('name icon description memberCount boostTier')
            .sort({ memberCount: -1 })
            .skip((page - 1) * limit)
            .limit(parseInt(limit));

        const total = await Server.countDocuments(query);

        res.json({ servers, total, page: parseInt(page), pages: Math.ceil(total / limit) });
    } catch (error) {
        next(error);
    }
};

// Update member role
exports.updateMemberRole = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const { userId, role } = req.body;
        if (!ROLES.includes(role)) return res.status(400).json({ message: 'Unknown role' });
        if (role === 'owner') {
            return res.status(400).json({ message: 'Cannot assign owner role this way' });
        }

        const target = server.members.find(m => m.user.toString() === userId);
        if (!target) {
            return res.status(404).json({ message: 'User not found in server' });
        }
        // Hierarchy: you can only change members below you, and only to a role below yours
        if (!outranks(requester.role, target.role) || !outranks(requester.role, role)) {
            return res.status(403).json({ message: 'You can only assign roles below your own, to members below you' });
        }

        const previous = target.role;
        target.role = role;
        await server.save();
        invalidateEverywhere(getIO(), { userId: String(userId) });
        await audit(server._id, req.user._id, 'member.role', { target: userId, details: { from: previous, to: role } });

        res.json({ message: `Role updated to ${role}` });
    } catch (error) {
        next(error);
    }
};

// Update member nickname
exports.updateMemberNickname = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const { userId, nickname } = req.body;
        const target = server.members.find(m => m.user.toString() === userId);
        if (!target) {
            return res.status(404).json({ message: 'User not found in server' });
        }

        target.nickname = nickname || '';
        await server.save();

        res.json({ message: 'Nickname updated', nickname: target.nickname });
    } catch (error) {
        next(error);
    }
};

// Transfer ownership
exports.transferOwnership = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        if (server.owner.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'Only the owner can transfer ownership' });
        }

        const { newOwnerId, leaveAfterTransfer } = req.body;
        if (!newOwnerId) {
            return res.status(400).json({ message: 'New owner ID is required' });
        }

        const newOwnerMember = server.members.find(m => m.user.toString() === newOwnerId);
        if (!newOwnerMember) {
            return res.status(404).json({ message: 'User not found in server' });
        }

        // Transfer ownership
        server.owner = newOwnerId;
        newOwnerMember.role = 'owner';

        // Demote old owner to member or remove
        const oldOwnerMember = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (leaveAfterTransfer) {
            server.members = server.members.filter(m => m.user.toString() !== req.user._id.toString());
            server.memberCount = Math.max(0, server.memberCount - 1);
        } else {
            if (oldOwnerMember) oldOwnerMember.role = 'member';
        }

        await server.save();

        const populated = await Server.findById(server._id)
            .populate('owner', 'username avatar status')
            .populate('channels')
            .populate('members.user', 'username avatar status');

        res.json(populated);
    } catch (error) {
        next(error);
    }
};

// Kick member
exports.kickMember = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) {
            return res.status(404).json({ message: 'Server not found' });
        }

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin', 'moderator'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const { userId } = req.params;
        if (userId === server.owner.toString()) {
            return res.status(400).json({ message: 'Cannot kick the owner' });
        }
        const target = memberOf(server, userId);
        if (!target) return res.status(404).json({ message: 'User not found in server' });
        if (!outranks(requester.role, target.role)) {
            return res.status(403).json({ message: 'You can only kick members ranked below you' });
        }

        server.members = server.members.filter(m => m.user.toString() !== userId);
        server.memberCount = Math.max(0, server.memberCount - 1);
        await server.save();
        invalidateEverywhere(getIO(), { userId: String(userId) });
        await evictFromServerRooms(server, userId);
        await audit(server._id, req.user._id, 'member.kick', { target: userId, details: { reason: String(req.body?.reason || '').slice(0, 300) } });

        // Notify kicked user via socket
        try {
            const io = getIO();
            if (io) io.to(`user:${userId}`).emit('server:kicked', { serverId: server._id.toString(), serverName: server.name });
        } catch (e) {}

        res.json({ message: 'Member kicked' });
    } catch (error) {
        next(error);
    }
};

// ══════════════════════════════════════════
// INVITE PREVIEW (NO AUTH — for invite page)
// ══════════════════════════════════════════
exports.getInvitePreview = async (req, res, next) => {
    try {
        const { code } = req.params;

        // Find by permanent code or invite link code
        let server = await Server.findOne({ inviteCode: code }).populate('owner', 'username avatar').select('name icon description memberCount isPublic owner createdAt');
        if (!server) {
            server = await Server.findOne({ 'inviteLinks.code': code }).populate('owner', 'username avatar').select('name icon description memberCount isPublic owner inviteLinks createdAt');
            if (server) {
                const invite = server.inviteLinks.find(l => l.code === code);
                if (invite?.expiresAt && invite.expiresAt < new Date()) {
                    return res.status(400).json({ message: 'Invite link has expired' });
                }
                if (invite?.maxUses > 0 && invite.uses >= invite.maxUses) {
                    return res.status(400).json({ message: 'Invite link has reached maximum uses' });
                }
            }
        }

        if (!server) {
            return res.status(404).json({ message: 'Invalid or expired invite link' });
        }

        res.json({
            _id: server._id,
            name: server.name,
            icon: server.icon,
            description: server.description,
            memberCount: server.memberCount,
            isPublic: server.isPublic,
            owner: server.owner,
            createdAt: server.createdAt,
        });
    } catch (error) {
        next(error);
    }
};

// ══════════════════════════════════════════
// JOIN REQUESTS (admin/owner only)
// ══════════════════════════════════════════
exports.getJoinRequests = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) return res.status(404).json({ message: 'Server not found' });

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const requests = await JoinRequest.find({ server: req.params.id, status: 'pending' })
            .populate('user', 'username avatar email')
            .sort({ createdAt: -1 });

        res.json(requests);
    } catch (error) {
        next(error);
    }
};

exports.approveJoinRequest = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) return res.status(404).json({ message: 'Server not found' });

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const joinReq = await JoinRequest.findById(req.params.requestId);
        if (!joinReq || joinReq.server.toString() !== req.params.id) {
            return res.status(404).json({ message: 'Join request not found' });
        }
        if (joinReq.status !== 'pending') {
            return res.status(400).json({ message: 'Request already processed' });
        }

        if (isBanned(server, joinReq.user)) {
            return res.status(400).json({ message: 'This user is banned from the server' });
        }

        // Check if already a member (edge case: joined via another invite)
        const alreadyMember = server.members.some(m => m.user.toString() === joinReq.user.toString());
        if (alreadyMember) {
            joinReq.status = 'approved';
            joinReq.reviewedBy = req.user._id;
            joinReq.reviewedAt = new Date();
            await joinReq.save();
            return res.json({ message: 'User is already a member' });
        }

        // Check server capacity (Server Boost)
        const limit = await memberLimit(server);
        if (server.memberCount >= limit) {
            return res.status(400).json({ code: 'SERVER_FULL', message: `This server is full (${limit} members)` });
        }

        // Add member
        server.members.push({ user: joinReq.user, role: 'member', joinedAt: new Date() });
        server.memberCount += 1;
        await server.save();

        // Update request status
        joinReq.status = 'approved';
        joinReq.reviewedBy = req.user._id;
        joinReq.reviewedAt = new Date();
        await joinReq.save();

        // Notify the approved user via socket
        try {
            const io = getIO();
            if (io) io.to(`user:${joinReq.user.toString()}`).emit('server:request-approved', { serverId: server._id.toString(), serverName: server.name });
        } catch (e) {}

        const populated = await Server.findById(server._id)
            .populate('members.user', 'username avatar status');

        res.json({ message: 'Request approved', members: populated.members });
    } catch (error) {
        next(error);
    }
};

exports.rejectJoinRequest = async (req, res, next) => {
    try {
        const server = await Server.findById(req.params.id);
        if (!server) return res.status(404).json({ message: 'Server not found' });

        const requester = server.members.find(m => m.user.toString() === req.user._id.toString());
        if (!requester || !['owner', 'admin'].includes(requester.role)) {
            return res.status(403).json({ message: 'Insufficient permissions' });
        }

        const joinReq = await JoinRequest.findById(req.params.requestId);
        if (!joinReq || joinReq.server.toString() !== req.params.id) {
            return res.status(404).json({ message: 'Join request not found' });
        }
        if (joinReq.status !== 'pending') {
            return res.status(400).json({ message: 'Request already processed' });
        }

        joinReq.status = 'rejected';
        joinReq.reviewedBy = req.user._id;
        joinReq.reviewedAt = new Date();
        await joinReq.save();

        // Notify rejected user
        try {
            const io = getIO();
            if (io) io.to(`user:${joinReq.user.toString()}`).emit('server:request-rejected', { serverId: server._id.toString(), serverName: server.name });
        } catch (e) {}

        res.json({ message: 'Request rejected' });
    } catch (error) {
        next(error);
    }
};
