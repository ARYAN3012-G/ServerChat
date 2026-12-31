const { hasPro, limitsFor, FREE_BACKGROUNDS, PREMIUM_BACKGROUNDS } = require('../services/subscription');

function isHttpsUrl(value) {
    if (typeof value !== 'string' || value.length > 1000) return false;
    try { const u = new URL(value); return u.protocol === 'https:' && !/["'()\\\s]/.test(value); } catch { return false; }
}
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');
const { uploadToCloudinary, deleteFromCloudinary } = require('../config/cloudinary');

// Get user profile
exports.getProfile = async (req, res, next) => {
    try {
        if (!require('mongoose').isValidObjectId(req.params.id)) return res.status(404).json({ message: 'User not found' });
        // Your own profile: everything. Someone else's: public fields only (no email, phone, settings...)
        const own = String(req.params.id) === String(req.user._id);
        const query = User.findById(req.params.id);
        if (own) query.select('-sessions -blockedUsers');
        else query.select('username avatar banner accentColor bio customStatus status lastSeen role createdAt subscription.tier friends');
        const user = await query.populate('friends', 'username avatar status lastSeen');

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({ user });
    } catch (error) {
        next(error);
    }
};

// Custom emoji from every server you are in (Pro: usable everywhere). Free users get an empty list.
exports.getMyEmojis = async (req, res, next) => {
    try {
        if (!hasPro(req.user)) return res.json({ pro: false, emojis: [] });
        const Server = require('../models/Server');
        const servers = await Server.find({ 'members.user': req.user._id, 'emojis.0': { $exists: true } }, 'name emojis').lean();
        const seen = new Set();
        const emojis = [];
        for (const sv of servers) {
            for (const e of sv.emojis || []) {
                if (seen.has(e.name)) continue;
                seen.add(e.name);
                emojis.push({ name: e.name, url: e.url, serverId: sv._id, serverName: sv.name });
            }
        }
        res.json({ pro: true, emojis: emojis.slice(0, 300) });
    } catch (error) {
        next(error);
    }
};

// Update profile
exports.updateProfile = async (req, res, next) => {
    try {
        const { username, bio, customStatus, preferences, prebuiltAvatar, banner, accentColor } = req.body;
        const updates = {};

        if (username) {
            // Check uniqueness if username is being changed
            if (username !== req.user.username) {
                const existing = await User.findOne({ username, _id: { $ne: req.user._id } });
                if (existing) {
                    return res.status(400).json({ message: 'Username already taken' });
                }
            }
            updates.username = username;
        }
        // Plan limits are enforced here, not only in the browser
        const pro = hasPro(req.user);
        const proOnly = (what) => res.status(403).json({ code: 'PRO_REQUIRED', message: `${what} requires ServerChat Pro` });
        const current = req.user;

        if (bio !== undefined) {
            if (typeof bio !== 'string') return res.status(400).json({ message: 'Bio must be text' });
            const max = limitsFor(req.user).bioChars;
            if (bio.length > max) {
                return res.status(400).json({ message: `Bio is too long (max ${max} characters)${pro ? '' : '. ServerChat Pro allows 500'}` });
            }
            updates.bio = bio;
        }
        if (customStatus !== undefined) updates.customStatus = customStatus;

        // Banner: Pro only, an https image URL (or '' to remove it, which anyone may do)
        if (banner !== undefined && banner !== (current.banner || '')) {
            if (banner === '' || banner === null) updates.banner = '';
            else {
                if (!pro) return proOnly('A profile banner');
                if (!isHttpsUrl(banner)) return res.status(400).json({ message: 'Banner must be an https:// image URL' });
                updates.banner = banner;
            }
        }
        // Accent colour: Pro only, #rrggbb
        if (accentColor !== undefined && accentColor !== (current.accentColor || '#6366f1')) {
            if (!pro) return proOnly('A custom accent colour');
            if (!/^#[0-9a-f]{6}$/i.test(String(accentColor))) return res.status(400).json({ message: 'Accent colour must look like #6366f1' });
            updates.accentColor = accentColor;
        }
        if (preferences !== undefined) {
            if (typeof preferences !== 'object' || preferences === null) return res.status(400).json({ message: 'Invalid preferences' });
            const next = { ...(current.preferences?.toObject?.() || current.preferences || {}), ...preferences };
            if (preferences.background !== undefined && preferences.background !== (current.preferences?.background || '')) {
                const bg = String(preferences.background || '').trim();
                if (bg && !FREE_BACKGROUNDS.includes(bg)) {
                    if (PREMIUM_BACKGROUNDS.includes(bg)) { if (!pro) return proOnly('This background'); }
                    else if (isHttpsUrl(bg)) { if (!pro) return proOnly('A custom background image'); }
                    else return res.status(400).json({ message: 'Choose a preset or paste an https:// image URL' });
                }
                next.background = bg;
            }
            if (next.theme !== undefined && !['dark', 'light'].includes(next.theme)) next.theme = 'dark';
            updates.preferences = next;
        }
        if (req.body.status) {
            updates.status = req.body.status;
            updates.preferredStatus = req.body.status;
        }
        // Support pre-built avatar gallery selection
        if (prebuiltAvatar) {
            updates.avatar = { prebuilt: prebuiltAvatar };
        }

        // +password +faceImageUrl only so toJSON reports hasPassword / hasFaceId correctly (both are removed from the reply)
        const user = await User.findByIdAndUpdate(req.user._id, updates, { new: true, runValidators: true }).select('+password +faceImageUrl');

        await ActivityLog.create({
            user: req.user._id,
            action: 'profile_updated',
            details: { fields: Object.keys(updates) },
            ipAddress: req.ip,
        });

        res.json({ user });
    } catch (error) {
        next(error);
    }
};

// Upload avatar
exports.uploadAvatar = async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'No file uploaded' });
        }

        // Feature Gate: Animated Avatars (GIFs) are Pro only
        if (req.file.mimetype === 'image/gif' && !hasPro(req.user)) {
            const fs = require('fs');
            fs.unlink(req.file.path, () => {});
            return res.status(403).json({ message: 'Animated avatars require ServerChat Pro!' });
        }

        // Delete old avatar
        if (req.user.avatar?.publicId) {
            await deleteFromCloudinary(req.user.avatar.publicId);
        }

        const result = await uploadToCloudinary(req.file.path, 'serverchat/avatars');

        // Remove local temp file after upload
        const fs = require('fs');
        fs.unlink(req.file.path, (err) => {
            if (err) console.error('Error deleting temp avatar file:', err);
        });

        const user = await User.findByIdAndUpdate(
            req.user._id,
            { avatar: result },
            { new: true }
        ).select('+password +faceImageUrl');

        res.json({ user });
    } catch (error) {
        // Clean up temp file on error
        if (req.file) {
            const fs = require('fs');
            fs.unlink(req.file.path, () => {});
        }
        next(error);
    }
};

// Search users
exports.searchUsers = async (req, res, next) => {
    try {
        const { q, page = 1, limit = 20 } = req.query;

        const query = q ? {
            $or: [
                { username: { $regex: q, $options: 'i' } },
                { email: { $regex: q, $options: 'i' } },
            ],
            _id: { $ne: req.user._id },
        } : { _id: { $ne: req.user._id } };

        const users = await User.find(query)
            .select('username avatar status lastSeen bio')
            .limit(limit)
            .skip((page - 1) * limit)
            .sort({ username: 1 });

        const total = await User.countDocuments(query);

        res.json({ users, total, page: Number(page), pages: Math.ceil(total / limit) });
    } catch (error) {
        next(error);
    }
};

// Block user
exports.blockUser = async (req, res, next) => {
    try {
        const { userId } = req.params;

        await User.findByIdAndUpdate(req.user._id, {
            $addToSet: { blockedUsers: userId },
            $pull: { friends: userId },
        });

        // Remove from other user's friends too
        await User.findByIdAndUpdate(userId, {
            $pull: { friends: req.user._id },
        });

        res.json({ message: 'User blocked' });
    } catch (error) {
        next(error);
    }
};

// Unblock user
exports.unblockUser = async (req, res, next) => {
    try {
        const { userId } = req.params;
        await User.findByIdAndUpdate(req.user._id, {
            $pull: { blockedUsers: userId },
        });
        res.json({ message: 'User unblocked' });
    } catch (error) {
        next(error);
    }
};

// Get blocked users list
exports.getBlockedUsers = async (req, res, next) => {
    try {
        const user = await User.findById(req.user._id)
            .populate('blockedUsers', 'username avatar status');
        res.json({ blockedUsers: user.blockedUsers || [] });
    } catch (error) {
        next(error);
    }
};

// Get online users
exports.getOnlineUsers = async (req, res, next) => {
    try {
        const users = await User.find({ status: 'online' })
            .select('username avatar status');
        res.json({ users });
    } catch (error) {
        next(error);
    }
};

// Get activity history
exports.getActivityHistory = async (req, res, next) => {
    try {
        const { page = 1, limit = 50 } = req.query;
        const activities = await ActivityLog.find({ user: req.user._id })
            .sort({ createdAt: -1 })
            .limit(limit)
            .skip((page - 1) * limit);

        res.json({ activities });
    } catch (error) {
        next(error);
    }
};

// Check username availability
exports.checkUsername = async (req, res, next) => {
    try {
        const { username } = req.query;
        if (!username || username.length < 3) {
            return res.json({ available: false, message: 'Username must be at least 3 characters' });
        }
        if (username.length > 30) {
            return res.json({ available: false, message: 'Username must be 30 characters or less' });
        }
        // Check if it's the current user's own username
        if (req.user.username === username) {
            return res.json({ available: true, message: 'This is your current username' });
        }
        const existing = await User.findOne({ username });
        if (existing) {
            return res.json({ available: false, message: 'Username already taken' });
        }
        res.json({ available: true, message: 'Username is available' });
    } catch (error) {
        next(error);
    }
};
