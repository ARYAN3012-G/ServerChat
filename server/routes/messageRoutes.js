const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { messageLimiter } = require('../middleware/rateLimiter');
const { requireChannelAccess } = require('../middleware/channelAccess');
const messageController = require('../controllers/messageController');

router.get('/channel/:channelId', auth, requireChannelAccess('read'), messageController.getMessages);
router.post('/channel/:channelId', auth, messageLimiter, requireChannelAccess('write'), messageController.sendMessage);
router.get('/thread/:messageId', auth, messageController.getThread);
router.get('/pinned/:channelId', auth, requireChannelAccess('read'), messageController.getPinnedMessages);
router.get('/search', auth, messageController.searchMessages);
router.put('/:messageId', auth, messageLimiter, messageController.editMessage);
router.delete('/:messageId', auth, messageController.deleteMessage);
router.post('/:messageId/react', auth, messageLimiter, messageController.toggleReaction);
router.post('/:messageId/read', auth, messageController.markAsRead);

module.exports = router;
