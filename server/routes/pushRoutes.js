const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const push = require('../services/push');

/**
 * Web Push subscription management.
 *   GET  /api/push/public-key     VAPID public key, or 404 when push is not configured
 *   POST /api/push/subscribe      { subscription }  (PushSubscription.toJSON() from the browser)
 *   POST /api/push/unsubscribe    { endpoint }
 */
router.get('/public-key', (req, res) => {
    const key = push.publicKey();
    if (!key) return res.status(404).json({ message: 'Push notifications are not configured' });
    res.json({ publicKey: key });
});

router.post('/subscribe', auth, async (req, res, next) => {
    try {
        if (!push.isEnabled()) return res.status(404).json({ message: 'Push notifications are not configured' });
        const { subscription } = req.body || {};
        if (!push.validSubscription(subscription)) return res.status(400).json({ message: 'Invalid subscription' });
        await push.subscribe(req.user._id, subscription);
        res.status(201).json({ success: true });
    } catch (error) {
        next(error);
    }
});

router.post('/unsubscribe', auth, async (req, res, next) => {
    try {
        const { endpoint } = req.body || {};
        if (typeof endpoint !== 'string') return res.status(400).json({ message: 'endpoint is required' });
        await push.unsubscribe(req.user._id, endpoint);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
