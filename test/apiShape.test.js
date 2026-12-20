const test = require('node:test');
const assert = require('node:assert/strict');
const { wrap, codeFor, envelope, blockCrossSite } = require('../src/middlewares/envelope.middleware');
const { cookieOptions } = require('../src/utils/authCookie');
const { clientIp } = require('../src/middlewares/rateLimit.middleware');

test('wrap: success keeps the body as data', () => {
    assert.deepEqual(wrap(200, { message: 'ok', groups: [1] }), { data: { message: 'ok', groups: [1] }, error: null });
    assert.deepEqual(wrap(201, [1, 2]), { data: [1, 2], error: null });
    assert.deepEqual(wrap(200, undefined), { data: null, error: null });
});

test('wrap: errors get a code and a message', () => {
    assert.deepEqual(wrap(404, { message: 'Route not found' }), {
        data: null,
        error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
    assert.deepEqual(wrap(401, { message: 'x' }).error.code, 'UNAUTHENTICATED');
    assert.deepEqual(wrap(429, { message: 'slow', retryAfter: 9 }).error, {
        code: 'RATE_LIMITED',
        message: 'slow',
        details: { retryAfter: 9 },
    });
    assert.deepEqual(wrap(409, { message: 'c', code: 'HAS_BALANCE' }).error, { code: 'HAS_BALANCE', message: 'c' });
    assert.deepEqual(wrap(500, null).error, { code: 'SERVER_ERROR', message: 'Something went wrong' });
    assert.deepEqual(wrap(400, 'bad').error, { code: 'BAD_REQUEST', message: 'bad' });
});

test('codeFor', () => {
    assert.equal(codeFor(403), 'FORBIDDEN');
    assert.equal(codeFor(413), 'TOO_LARGE');
    assert.equal(codeFor(503), 'SERVER_ERROR');
    assert.equal(codeFor(418), 'ERROR');
});

const fakeRes = () => {
    const res = { statusCode: 200, sent: [] };
    res.json = (b) => {
        res.sent.push(b);
        return res;
    };
    res.status = (c) => {
        res.statusCode = c;
        return res;
    };
    return res;
};

test('envelope wraps res.json once', () => {
    const res = fakeRes();
    envelope({}, res, () => {});
    res.status(409).json({ message: 'no' });
    assert.deepEqual(res.sent[0], { data: null, error: { code: 'CONFLICT', message: 'no' } });
});

test('blockCrossSite blocks cross-site writes only', () => {
    const run = (method, site) => {
        const res = fakeRes();
        let passed = false;
        blockCrossSite({ method, get: (h) => (h === 'sec-fetch-site' ? site : undefined) }, res, () => {
            passed = true;
        });
        return passed ? 'next' : res.statusCode;
    };
    assert.equal(run('POST', 'cross-site'), 403);
    assert.equal(run('DELETE', 'cross-site'), 403);
    assert.equal(run('GET', 'cross-site'), 'next');
    assert.equal(run('POST', 'same-origin'), 'next');
    assert.equal(run('PATCH', undefined), 'next');
});

test('cookie: Lax, httpOnly, Secure only in production', () => {
    const prod = cookieOptions(true);
    assert.equal(prod.sameSite, 'lax');
    assert.equal(prod.httpOnly, true);
    assert.equal(prod.secure, true);
    assert.equal(prod.path, '/');
    assert.equal(prod.maxAge, 7 * 24 * 60 * 60 * 1000);
    assert.equal(cookieOptions(false).secure, false);
});

test('clientIp trusts Vercel headers only on Vercel', () => {
    const req = (headers, ip = '10.0.0.1') => ({ ip, get: (h) => headers[h] });
    const vercel = { VERCEL: '1' };
    assert.equal(clientIp(req({ 'x-vercel-forwarded-for': '1.2.3.4, 5.6.7.8' }), vercel), '1.2.3.4');
    assert.equal(clientIp(req({ 'x-real-ip': '9.9.9.9' }), vercel), '9.9.9.9');
    assert.equal(clientIp(req({}), vercel), '10.0.0.1');
    assert.equal(clientIp(req({ 'x-vercel-forwarded-for': '1.2.3.4' }), {}), '10.0.0.1');
});
