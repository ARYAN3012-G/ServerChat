const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { validateInput } = require('../middleware/validate');
const serverController = require('../controllers/serverController');
const moderation = require('../controllers/moderationController');

// Server CRUD
router.post('/', auth, validateInput, serverController.createServer);
router.get('/me', auth, serverController.getMyServers);
router.get('/discover', auth, serverController.discoverServers);
router.get('/:id', auth, serverController.getServer);
router.put('/:id', auth, validateInput, serverController.updateServer);
router.delete('/:id', auth, serverController.deleteServer);

// Invite preview (NO AUTH — for invite page)
router.get('/invite-preview/:code', serverController.getInvitePreview);

// Join / Leave
router.post('/join/:inviteCode', auth, serverController.joinServer);
router.post('/:id/leave', auth, serverController.leaveServer);

// Invites
router.post('/:id/invite', auth, serverController.createInvite);

// Member management
router.put('/:id/members/role', auth, serverController.updateMemberRole);
router.put('/:id/members/nickname', auth, serverController.updateMemberNickname);
router.put('/:id/transfer-ownership', auth, serverController.transferOwnership);
router.delete('/:id/members/:userId', auth, serverController.kickMember);
router.post('/:id/members/:userId/timeout', auth, moderation.timeoutMember);

// Moderation
router.get('/:id/bans', auth, moderation.listBans);
router.post('/:id/bans/:userId', auth, moderation.banMember);
router.delete('/:id/bans/:userId', auth, moderation.unbanMember);
router.get('/:id/audit-log', auth, moderation.getAuditLog);

// Invite management
router.get('/:id/invites', auth, moderation.listInvites);
router.delete('/:id/invites/:code', auth, moderation.revokeInvite);

// Custom emoji
router.post('/:id/emojis', auth, moderation.addEmoji);
router.delete('/:id/emojis/:emojiId', auth, moderation.deleteEmoji);

// Join Requests (private servers)
router.get('/:id/join-requests', auth, serverController.getJoinRequests);
router.post('/:id/join-requests/:requestId/approve', auth, serverController.approveJoinRequest);
router.post('/:id/join-requests/:requestId/reject', auth, serverController.rejectJoinRequest);

module.exports = router;
