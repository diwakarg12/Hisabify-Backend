// Standard response shape for /api (#6). Route handlers are unchanged: this
// wraps res.json, so whatever a route sends becomes
//   success (status < 400): { data: <body>, error: null }
//   error   (status >= 400): { data: null, error: { code, message, details? } }
// The old paths (no /api prefix) don't use this and keep their exact shape.

const CODES = {
    400: 'BAD_REQUEST',
    401: 'UNAUTHENTICATED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    409: 'CONFLICT',
    413: 'TOO_LARGE',
    429: 'RATE_LIMITED',
};

const codeFor = (status) => CODES[status] || (status >= 500 ? 'SERVER_ERROR' : 'ERROR');

const wrap = (status, body) => {
    if (status < 400) return { data: body === undefined ? null : body, error: null };

    const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
    const { message, code, ...details } = isObject ? body : {};
    const error = {
        code: typeof code === 'string' && code ? code : codeFor(status),
        message:
            typeof message === 'string' && message
                ? message
                : typeof body === 'string' && body
                  ? body
                  : 'Something went wrong',
    };
    // Extra fields of an error body (e.g. retryAfter on 429) are kept.
    if (Object.keys(details).length) error.details = details;
    return { data: null, error };
};

const envelope = (req, res, next) => {
    const json = res.json.bind(res);
    let wrapped = false;
    res.json = (body) => {
        if (wrapped) return json(body);
        wrapped = true;
        return json(wrap(res.statusCode, body));
    };
    next();
};

// CSRF guard for /api: the client is same-origin, so a state-changing request
// that the browser marks as cross-site never comes from Hisabify itself.
// Requests without Sec-Fetch-Site (old browsers, curl) are let through; the
// SameSite=Lax cookie already keeps cross-site writes unauthenticated.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const blockCrossSite = (req, res, next) => {
    if (!SAFE_METHODS.has(req.method) && req.get('sec-fetch-site') === 'cross-site') {
        return res.status(403).json({ message: 'Cross-site request blocked' });
    }
    return next();
};

module.exports = { envelope, wrap, codeFor, blockCrossSite };
