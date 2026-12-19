const crypto = require('crypto');

// One-time codes (password reset, email change). A code is stored as an HMAC
// keyed by the server secret and the user id, so a leaked database row cannot
// be brute-forced offline across the 900k candidates.

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

const newOtp = () => crypto.randomInt(100000, 1000000).toString();

const hashOtp = (otp, userId) => crypto
    .createHmac('sha256', `${process.env.JWT_SECRET}:${userId}`)
    .update(String(otp).trim())
    .digest('hex');

const safeEqualHex = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

module.exports = { OTP_TTL_MS, MAX_OTP_ATTEMPTS, newOtp, hashOtp, safeEqualHex };
