const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { needsReconcile, reconcile } = require('../services/subscription');

const auth = async (req, res, next) => {
    try {
        const token = req.header('Authorization')?.replace('Bearer ', '');

        if (!token) {
            return res.status(401).json({ message: 'No token, authorization denied' });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findById(decoded.id).select('-password');

        if (!user) {
            return res.status(401).json({ message: 'Token is not valid' });
        }

        if (user.isBanned) {
            return res.status(403).json({ message: 'Account has been suspended' });
        }

        // Admins always have Pro; expired paid plans fall back to Free
        if (needsReconcile(user)) await reconcile(user);

        req.user = user;
        next();
    } catch (error) {
        res.status(401).json({ message: 'Token is not valid' });
    }
};

const adminAuth = async (req, res, next) => {
    try {
        await auth(req, res, () => {
            if (req.user.role !== 'admin') {
                return res.status(403).json({ message: 'Access denied. Admin only.' });
            }
            next();
        });
    } catch (error) {
        res.status(403).json({ message: 'Access denied' });
    }
};

module.exports = { auth, adminAuth };
