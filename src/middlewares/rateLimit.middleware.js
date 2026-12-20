const crypto = require('crypto');
const RateLimit = require('../models/rateLimit.model');

// MongoDB-backed fixed-window rate limiter. An in-memory limiter would be
// useless on Vercel, where every request may hit a different serverless instance.
//
// options:
//   name      unique limiter name (namespaces the keys)
//   windowMs  window length in milliseconds
//   max       requests allowed per window
//   keyFn     (req) => string | null  — what to count by; null skips limiting
//   message   response text when limited
const rateLimit = ({ name, windowMs, max, keyFn, message }) => {
    return async (req, res, next) => {
        let identity;
        try {
            identity = keyFn(req);
        } catch {
            identity = null;
        }
        if (!identity) return next();

        const now = Date.now();
        const windowStart = Math.floor(now / windowMs) * windowMs;
        // Hash the identity so keys have a fixed size whatever the client sends.
        const hashedIdentity = crypto.createHash('sha256').update(String(identity)).digest('hex');
        const key = `${name}:${hashedIdentity}:${windowStart}`;
        const expiresAt = new Date(windowStart + windowMs);

        try {
            const record = await RateLimit.findOneAndUpdate(
                { key },
                { $inc: { count: 1 }, $setOnInsert: { expiresAt } },
                { upsert: true, new: true, setDefaultsOnInsert: true },
            ).lean();

            if (record.count > max) {
                const retryAfterSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - now) / 1000));
                res.set('Retry-After', String(retryAfterSeconds));
                return res.status(429).json({
                    message: message || 'Too many requests. Please try again later.',
                    retryAfter: retryAfterSeconds,
                });
            }
        } catch (error) {
            // Fail open: a limiter outage must not take the API down with it.
            console.error(`Rate limiter "${name}" failed:`, error.message);
        }

        return next();
    };
};

// On Vercel, requests from the client's /api rewrite reach the API through
// Vercel's proxy, so req.ip may be the proxy's address. Vercel's own headers
// carry the browser's IP; they are only trusted when running on Vercel
// (process.env.VERCEL), where Vercel sets them, never elsewhere (spoofable).
const firstIp = (value) =>
    String(value || '')
        .split(',')[0]
        .trim();

const clientIp = (req, env = process.env) => {
    if (env.VERCEL) {
        const fromVercel = firstIp(req.get?.('x-vercel-forwarded-for')) || firstIp(req.get?.('x-real-ip'));
        if (fromVercel) return fromVercel;
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
};

const normalise = (value) =>
    String(value || '')
        .toLowerCase()
        .trim();

module.exports = { rateLimit, clientIp, normalise };
