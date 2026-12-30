const webpush = require('web-push');
const User = require('../models/User');
const { logger } = require('../config/logger');

/**
 * Web Push: notifications that arrive with the tab closed.
 * Enabled only when VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are set
 * (generate a pair with `npx web-push generate-vapid-keys`).
 *
 * Pushes go only to users with no live socket: someone looking at the app already gets the
 * in-app toast, so a second OS notification would be noise. Subscriptions the push service
 * reports as gone (404/410) are deleted.
 */
const MAX_SUBSCRIPTIONS = 5;
let configured = null;

function isEnabled() {
    if (configured !== null) return configured;
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
    configured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
    if (configured) {
        webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:support@serverchat.app', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    }
    return configured;
}

const publicKey = () => (isEnabled() ? process.env.VAPID_PUBLIC_KEY : null);

function validSubscription(sub) {
    return sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000 &&
        sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string';
}

async function subscribe(userId, sub) {
    const entry = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, createdAt: new Date() };
    await User.updateOne({ _id: userId }, { $pull: { pushSubscriptions: { endpoint: sub.endpoint } } });
    await User.updateOne({ _id: userId }, { $push: { pushSubscriptions: { $each: [entry], $slice: -MAX_SUBSCRIPTIONS } } });
}

async function unsubscribe(userId, endpoint) {
    await User.updateOne({ _id: userId }, { $pull: { pushSubscriptions: { endpoint } } });
}

async function isOnline(io, userId) {
    if (!io) return false;
    try {
        const sockets = await io.in(`user:${userId}`).fetchSockets();
        return sockets.length > 0;
    } catch {
        return false;
    }
}

/**
 * Notify users who are offline. `pref` names the user preference that must be on
 * ('messages' for DMs, 'mentions' for @mentions).
 * payload: { title, body, url, tag }
 */
async function notifyOffline(io, userIds, payload, { pref } = {}) {
    if (!isEnabled() || !userIds?.length) return 0;
    let sent = 0;
    const users = await User.find({ _id: { $in: userIds } }).select('+pushSubscriptions preferences.notifications').lean();
    await Promise.all(users.map(async (user) => {
        if (!user.pushSubscriptions?.length) return;
        if (pref && user.preferences?.notifications?.[pref] === false) return;
        if (await isOnline(io, String(user._id))) return;
        await Promise.all(user.pushSubscriptions.map(async (sub) => {
            try {
                await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 60 * 60, urgency: 'high' });
                sent += 1;
            } catch (error) {
                if (error.statusCode === 404 || error.statusCode === 410) {
                    await unsubscribe(user._id, sub.endpoint);
                } else {
                    logger.warn(`Push failed: ${error.statusCode || ''} ${error.message}`);
                }
            }
        }));
    }));
    return sent;
}

module.exports = { isEnabled, publicKey, validSubscription, subscribe, unsubscribe, notifyOffline };
