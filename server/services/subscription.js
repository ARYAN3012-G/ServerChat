/**
 * One place that decides who has ServerChat Pro and what each plan allows.
 *
 * - Site admins always have Pro, free of charge, and it never expires.
 * - A paid plan lasts until subscription.expiresAt (+ a short grace period for renewals
 *   that arrive late through the Razorpay webhook). After that the user is moved back to Free.
 * - Old records with tier 'pro' but no expiry date keep Pro (they predate expiry tracking).
 */
const User = require('../models/User');
const Subscription = require('../models/Subscription');

const GRACE_MS = 3 * 24 * 60 * 60 * 1000;

const PRO_FEATURES = Object.freeze({
    premiumBackgrounds: true,
    premiumBadge: true,
    uploadLimit: 100, // MB
    animatedAvatar: true,
    profileBanner: true,
    extendedBio: true,
    hdScreenShare: true,
    customEmoji: true,
    musicPriority: true,
    readReceipts: true,
    serverBoost: true,
});

const FREE_FEATURES = Object.freeze({
    premiumBackgrounds: false,
    premiumBadge: false,
    uploadLimit: 10,
    animatedAvatar: false,
    profileBanner: false,
    extendedBio: false,
    hdScreenShare: false,
    customEmoji: false,
    musicPriority: false,
    readReceipts: false,
    serverBoost: false,
});

const LIMITS = Object.freeze({
    free: { uploadMB: 10, bioChars: 200, serverMembers: 100 },
    pro: { uploadMB: 100, bioChars: 500, serverMembers: 500 },
});

const FREE_BACKGROUNDS = ['stars', 'matrix', 'cyberpunk'];
const PREMIUM_BACKGROUNDS = ['aurora', 'particles', 'waves'];

const isAdmin = (user) => user?.role === 'admin';

function paidProActive(user, now = Date.now()) {
    const sub = user?.subscription || {};
    if (sub.tier !== 'pro') return false;
    if (!sub.expiresAt) return true;
    return new Date(sub.expiresAt).getTime() + GRACE_MS > now;
}

function hasPro(user, now = Date.now()) {
    if (!user) return false;
    return isAdmin(user) || paidProActive(user, now);
}

const limitsFor = (user) => (hasPro(user) ? LIMITS.pro : LIMITS.free);

/** True when the stored tier disagrees with hasPro() and should be written back. */
function needsReconcile(user, now = Date.now()) {
    if (!user) return false;
    const tier = user.subscription?.tier || 'free';
    if (isAdmin(user)) return tier !== 'pro';
    return tier === 'pro' && !paidProActive(user, now);
}

/**
 * Write the correct tier back to the user (and the Subscription record), so every place that
 * reads user.subscription.tier — message badges, profile cards, the client — sees the truth.
 * Mutates the passed document in memory too. Never throws.
 */
async function reconcile(user, now = Date.now()) {
    if (!needsReconcile(user, now)) return false;
    try {
        if (isAdmin(user)) {
            await User.updateOne({ _id: user._id }, { $set: { 'subscription.tier': 'pro' }, $unset: { 'subscription.expiresAt': 1 } });
            await Subscription.updateOne(
                { user: user._id },
                { $set: { tier: 'pro', status: 'active', features: { ...PRO_FEATURES }, cancelAtPeriodEnd: false }, $unset: { currentPeriodEnd: 1 } },
                { upsert: true }
            );
            if (user.subscription) { user.subscription.tier = 'pro'; user.subscription.expiresAt = undefined; }
        } else {
            await User.updateOne({ _id: user._id }, { $set: { 'subscription.tier': 'free' } });
            await Subscription.updateOne(
                { user: user._id },
                { $set: { tier: 'free', status: 'inactive', features: { ...FREE_FEATURES }, cancelAtPeriodEnd: false } }
            );
            if (user.subscription) user.subscription.tier = 'free';
        }
        return true;
    } catch {
        return false;
    }
}

/** Hourly sweep: expire paid plans of users who have not been active since their plan ended. */
async function expireLapsedPlans(now = Date.now()) {
    const cutoff = new Date(now - GRACE_MS);
    const lapsed = await User.find(
        { role: { $ne: 'admin' }, 'subscription.tier': 'pro', 'subscription.expiresAt': { $lt: cutoff } },
        '_id'
    ).lean();
    if (!lapsed.length) return 0;
    const ids = lapsed.map(u => u._id);
    await User.updateMany({ _id: { $in: ids } }, { $set: { 'subscription.tier': 'free' } });
    await Subscription.updateMany(
        { user: { $in: ids } },
        { $set: { tier: 'free', status: 'inactive', features: { ...FREE_FEATURES }, cancelAtPeriodEnd: false } }
    );
    return ids.length;
}

let sweepTimer = null;
function startSubscriptionSweep() {
    if (sweepTimer) return;
    const run = () => expireLapsedPlans().catch(() => {});
    run();
    sweepTimer = setInterval(run, 60 * 60 * 1000);
    sweepTimer.unref?.();
}
function stopSubscriptionSweep() {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
}

/** What GET /payments/subscription returns for an admin: Pro, complimentary, never expires. */
function complimentarySubscription() {
    return {
        tier: 'pro',
        status: 'active',
        complimentary: true,
        features: { ...PRO_FEATURES },
        cancelAtPeriodEnd: false,
        currentPeriodEnd: null,
    };
}

module.exports = {
    PRO_FEATURES, FREE_FEATURES, LIMITS, FREE_BACKGROUNDS, PREMIUM_BACKGROUNDS, GRACE_MS,
    hasPro, isAdmin, limitsFor, needsReconcile, reconcile, expireLapsedPlans,
    startSubscriptionSweep, stopSubscriptionSweep, complimentarySubscription,
};
