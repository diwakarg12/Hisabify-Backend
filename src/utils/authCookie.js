const jwt = require('jsonwebtoken');
const { isProduction } = require('../config/env');

// The login cookie (#6). The client reaches the API on its own domain through
// /api (a Vercel rewrite), so the cookie is first-party and can be SameSite=Lax.
// Secure only in production, so LAN testing over plain http still works
// (browsers treat http://localhost as secure anyway).
const COOKIE_NAME = 'token';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const baseOptions = (production = isProduction) => ({
    httpOnly: true,
    sameSite: 'lax',
    secure: production,
    path: '/',
});

const cookieOptions = (production = isProduction) => ({ ...baseOptions(production), maxAge: MAX_AGE_MS });

// Tokens carry the user's tokenVersion so a password reset can revoke them all.
const signToken = (user) => jwt.sign(
    { _id: user._id, v: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
);

const setAuthCookie = (res, token) => res.cookie(COOKIE_NAME, token, cookieOptions());

const clearAuthCookie = (res) => res.clearCookie(COOKIE_NAME, baseOptions());

module.exports = { COOKIE_NAME, cookieOptions, signToken, setAuthCookie, clearAuthCookie };
