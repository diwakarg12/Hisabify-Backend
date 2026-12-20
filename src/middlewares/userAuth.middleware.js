const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/user.model');

const unauthorized = (res, message) => res.status(401).json({ message });

const userAuth = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization || req.headers.Authorization;
        const cookieToken = req.cookies?.token || null;
        const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
        const token = cookieToken || bearerToken;

        if (!token) {
            return unauthorized(res, 'No token found, Please Login Again');
        }

        let decodedData;
        try {
            decodedData = jwt.verify(token, process.env.JWT_SECRET);
        } catch (error) {
            const message =
                error.name === 'TokenExpiredError'
                    ? 'Your session has expired, Please Login Again'
                    : 'Invalid session, Please Login Again';
            return unauthorized(res, message);
        }

        const _id = decodedData?._id;
        if (!_id || !mongoose.Types.ObjectId.isValid(_id)) {
            return unauthorized(res, 'Invalid session, Please Login Again');
        }

        // Password and OTP fields are select:false on the model, so they never reach req.user.
        const user = await User.findById(_id);
        if (!user) {
            return unauthorized(res, 'No user Found');
        }

        // Tokens issued before the last password reset are no longer valid.
        // Tokens created before tokenVersion existed carry no "v" and count as 0.
        if ((decodedData.v || 0) !== (user.tokenVersion || 0)) {
            return unauthorized(res, 'Your session has expired, Please Login Again');
        }

        req.user = user;
        // Lets /auth/check move a Bearer-only session to the cookie (#6).
        req.authSource = cookieToken ? 'cookie' : 'bearer';
        next();
    } catch (error) {
        console.error('Auth middleware error:', error.message);
        res.status(500).json({ message: 'Authentication failed, please try again' });
    }
};

module.exports = userAuth;
