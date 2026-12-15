const express = require('express');
const User = require('../models/user.model');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const validator = require('validator');
const sendResetOtp = require('../utils/sendResetOtp');
const { signupValidation, loginValidation, STRONG_PASSWORD_MESSAGE } = require('../utils/apiValidation');
const logEvent = require('../utils/logger');
const { rateLimit, clientIp, normalise } = require('../middlewares/rateLimit.middleware');
const userAuth = require('../middlewares/userAuth.middleware');
const authRouter = express.Router();

const COOKIE_OPTIONS = {
    httpOnly: true,
    sameSite: "none",
    secure: true,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
};

const CLEAR_COOKIE_OPTIONS = {
    httpOnly: true,
    sameSite: "none",
    secure: true,
    path: '/',
};

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const GENERIC_OTP_MESSAGE = "If an account exists for this email, an OTP has been sent to it";

const MINUTE = 60 * 1000;

// Login: three independent limits so neither password spraying (one IP, many
// accounts) nor distributed guessing (many IPs, one account) gets through.
const loginPairLimiter = rateLimit({
    name: 'login',
    windowMs: 15 * MINUTE,
    max: 10,
    keyFn: (req) => `${clientIp(req)}:${normalise(req.body?.email)}`,
    message: "Too many login attempts. Please wait a few minutes and try again.",
});

const loginIpLimiter = rateLimit({
    name: 'login-ip',
    windowMs: 15 * MINUTE,
    max: 50,
    keyFn: clientIp,
    message: "Too many login attempts from your network. Please try again later.",
});

const loginAccountLimiter = rateLimit({
    name: 'login-account',
    windowMs: 60 * MINUTE,
    max: 30,
    keyFn: (req) => normalise(req.body?.email) || null,
    message: "Too many login attempts for this account. Please try again later or reset your password.",
});

// Signup is limited only after validation passes (see the route), so typos
// and validation errors don't lock honest users out.
const signupLimiter = rateLimit({
    name: 'signup',
    windowMs: 60 * MINUTE,
    max: 10,
    keyFn: clientIp,
    message: "Too many signup attempts. Please try again later.",
});

const sendOtpEmailLimiter = rateLimit({
    name: 'send-otp-email',
    windowMs: MINUTE,
    max: 1,
    keyFn: (req) => normalise(req.body?.email) || null,
    message: "Please wait a minute before requesting another OTP.",
});

const sendOtpIpLimiter = rateLimit({
    name: 'send-otp-ip',
    windowMs: 60 * MINUTE,
    max: 20,
    keyFn: clientIp,
    message: "Too many OTP requests. Please try again later.",
});

// The per-OTP attempt cap (atomic, below) is the real brute-force defence;
// this IP limit only slows bulk abuse, so it is generous for shared networks.
const verifyOtpLimiter = rateLimit({
    name: 'verify-otp',
    windowMs: 15 * MINUTE,
    max: 30,
    keyFn: clientIp,
    message: "Too many attempts. Please wait a few minutes and try again.",
});

// Validation runs before limiters keyed on body input, so oversized or junk
// values are rejected without ever being written to the rate-limit collection.
const validateWith = (validate) => (req, res, next) => {
    try {
        validate(req.body || {});
        return next();
    } catch (error) {
        return res.status(400).json({ message: error.message });
    }
};

const requireValidEmail = validateWith((body) => {
    const email = String(body.email || '').trim();
    if (!email || email.length > 254 || !validator.isEmail(email)) {
        throw new Error("Please enter a valid email address");
    }
});

// Compared against when the account doesn't exist, so the response time of
// login doesn't reveal which emails/phones are registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('not-a-real-password', 10);

// Tokens carry the user's tokenVersion so a password reset can revoke them all.
const signToken = (user) => jwt.sign(
    { _id: user._id, v: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
);

// OTPs are stored as an HMAC keyed by the server secret and the user id, so a
// leaked database row cannot be brute-forced offline across 900k candidates.
const hashOtp = (otp, userId) => crypto
    .createHmac('sha256', `${process.env.JWT_SECRET}:${userId}`)
    .update(String(otp).trim())
    .digest('hex');

const safeEqualHex = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

authRouter.post('/signup', validateWith(signupValidation), signupLimiter, async (req, res) => {
    try {
        const { firstName, lastName, gender, dob, phone, email, password } = req.body;
        const parsedDate = new Date(dob);
        const normalizedEmail = String(email).toLowerCase().trim();
        const phoneStr = String(phone).trim();

        const existingUser = await User.findOne({
            $or: [
                { email: normalizedEmail },
                { phone: phoneStr }
            ]
        });
        if (existingUser) {
            return res.status(400).json({ message: "An account with this Email or Phone number already exists" });
        }

        const passwordHash = await bcrypt.hash(String(password), 10);

        const user = await User.create({
            firstName: String(firstName).trim(),
            lastName: String(lastName).trim(),
            dob: parsedDate,
            gender: String(gender).toLowerCase(),
            phone: phoneStr,
            email: normalizedEmail,
            password: passwordHash
        });

        const token = signToken(user);
        res.cookie('token', token, COOKIE_OPTIONS);

        await logEvent({
            action: 'USER_SIGNUP',
            description: "User signed up successfully",
            performedBy: user._id,
            meta: {
                Name: user.firstName + " " + user.lastName,
                email: user.email
            },
        });

        res.status(200).json({ message: "User Created successfully", user: user, token: token });
    } catch (error) {
        console.error("Signup failed:", error.message);
        res.status(500).json({ message: "Signup failed. Please try again." });
    }
});

authRouter.post('/login', validateWith(loginValidation), loginIpLimiter, loginAccountLimiter, loginPairLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;
        const rawInput = String(email).trim();
        const normalizedInput = rawInput.toLowerCase();
        const user = await User.findOne({
            $or: [
                { email: normalizedInput },
                { phone: rawInput }
            ]
        }).select('+password');

        const invalid = () => res.status(400).json({ message: "Invalid credentials. Please check your email/phone and password." });
        const pass = await bcrypt.compare(String(password), user?.password || DUMMY_PASSWORD_HASH);
        if (!user || !user.password || !pass) {
            return invalid();
        }

        const token = signToken(user);
        res.cookie('token', token, COOKIE_OPTIONS);

        await logEvent({
            action: 'USER_LOGIN',
            description: "User Logged in successfully",
            performedBy: user._id,
            meta: {
                Name: user.firstName + " " + user.lastName,
                email: user.email
            },
        });

        res.status(200).json({ message: "Login Successful", user: user, token: token });
    } catch (error) {
        console.error("Login failed:", error.message);
        res.status(500).json({ message: "Login failed. Please try again." });
    }
});

authRouter.post('/send-reset-otp', requireValidEmail, sendOtpIpLimiter, sendOtpEmailLimiter, async (req, res) => {
    try {
        const normalizedEmail = String(req.body?.email || '').toLowerCase().trim();

        if (!normalizedEmail || !validator.isEmail(normalizedEmail)) {
            return res.status(400).json({ message: "Please enter a valid email address" });
        }

        const user = await User.findOne({ email: normalizedEmail });

        // Same response whether or not the account exists, so this endpoint
        // cannot be used to discover which emails are registered.
        if (!user) {
            return res.status(200).json({ message: GENERIC_OTP_MESSAGE });
        }

        const otp = crypto.randomInt(100000, 1000000).toString();

        user.resetOtp = hashOtp(otp, user._id);
        user.resetOtpExpiry = new Date(Date.now() + OTP_TTL_MS);
        user.resetOtpAttempts = 0;
        await user.save();

        await sendResetOtp(user.email, otp);

        res.status(200).json({ message: GENERIC_OTP_MESSAGE });

    } catch (error) {
        console.error("Send reset OTP failed:", error.message);
        res.status(500).json({ message: "Failed to send reset OTP. Please try again later." });
    }
});

authRouter.post('/verify-reset-otp', verifyOtpLimiter, async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body || {};

        if (!email || !otp || !newPassword) {
            return res.status(400).json({ message: "All fields are required" });
        }

        if (!validator.isStrongPassword(String(newPassword))) {
            return res.status(400).json({ message: STRONG_PASSWORD_MESSAGE });
        }

        const normalizedEmail = String(email).toLowerCase().trim();
        const invalidOtp = () => res.status(400).json({ message: "Invalid or expired OTP" });

        // Atomically count this attempt *before* comparing. Concurrent guesses
        // each consume one of the MAX_OTP_ATTEMPTS slots, so parallel requests
        // cannot get around the cap.
        const user = await User.findOneAndUpdate(
            {
                email: normalizedEmail,
                resetOtp: { $ne: null },
                resetOtpExpiry: { $gt: new Date() },
                resetOtpAttempts: { $lt: MAX_OTP_ATTEMPTS }
            },
            { $inc: { resetOtpAttempts: 1 } },
            { new: true }
        ).select('+resetOtp +resetOtpExpiry +resetOtpAttempts');

        if (!user) {
            return invalidOtp();
        }

        const storedHash = user.resetOtp;
        if (!safeEqualHex(storedHash, hashOtp(otp, user._id))) {
            if (user.resetOtpAttempts >= MAX_OTP_ATTEMPTS) {
                // Last allowed attempt failed: burn this OTP.
                await User.updateOne(
                    { _id: user._id, resetOtp: storedHash },
                    { $set: { resetOtp: null, resetOtpExpiry: null, resetOtpAttempts: 0 } }
                );
                return res.status(400).json({ message: "Too many incorrect attempts. Please request a new OTP." });
            }
            return invalidOtp();
        }

        // Single use: only succeeds if the OTP is still the one we just verified.
        const passwordHash = await bcrypt.hash(String(newPassword), 10);
        const result = await User.updateOne(
            { _id: user._id, resetOtp: storedHash },
            {
                $set: { password: passwordHash, resetOtp: null, resetOtpExpiry: null, resetOtpAttempts: 0 },
                // Log out every existing session for this account.
                $inc: { tokenVersion: 1 }
            }
        );
        if (result.modifiedCount !== 1) {
            return invalidOtp();
        }

        await logEvent({
            action: 'PASSWORD_RESET',
            description: "Password reset using OTP",
            performedBy: user._id,
            meta: { email: user.email },
        });

        res.status(200).json({ message: "Password reset successful" });

    } catch (error) {
        console.error("Verify reset OTP failed:", error.message);
        res.status(500).json({ message: "Failed to reset password. Please try again." });
    }
});

// Logout must work even with an expired or invalid token, otherwise users get
// stuck. It only clears the cookie; it identifies the user (if possible) just for the audit log.
authRouter.post('/logout', async (req, res) => {
    res.clearCookie('token', CLEAR_COOKIE_OPTIONS);

    try {
        const authHeader = req.headers.authorization || '';
        const token = req.cookies?.token || (authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null);
        if (token) {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            if (decoded?._id) {
                await logEvent({
                    action: 'USER_LOGGED_OUT',
                    description: "User Logged Out successfully",
                    performedBy: decoded._id,
                    meta: {},
                });
            }
        }
    } catch {
        // Expired/invalid token: nothing to log, logout still succeeds.
    }

    res.status(200).json({ message: "User Logged Out Successfully", user: null });
});

authRouter.get('/check', userAuth, (req, res) => {
    res.status(200).json({ authenticated: true, user: req.user });
});


module.exports = authRouter;
