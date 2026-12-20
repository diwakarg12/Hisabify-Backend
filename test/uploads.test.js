const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { signUpload, isOwnUpload, prefixFor, UploadError } = require('../src/utils/uploads');

const ENV = {
    NODE_ENV: 'production',
    CLOUDINARY_CLOUD_NAME: 'mycloud',
    CLOUDINARY_API_KEY: '123456',
    CLOUDINARY_SECRET_KEY: 'shh-secret',
};
const USER = '64b7f0c2a1b2c3d4e5f60718';

// Cloudinary's documented algorithm: sort the parameters, join as
// key=value with &, append the API secret, SHA-1 hex.
const expectedSignature = (params, secret) => {
    const str = Object.keys(params)
        .sort()
        .map((k) => `${k}=${params[k]}`)
        .join('&');
    return crypto
        .createHash('sha1')
        .update(str + secret)
        .digest('hex');
};

test('signature matches Cloudinary algorithm', () => {
    const s = signUpload('receipt', USER, { now: 1_700_000_000_000, env: ENV });
    assert.equal(s.signature, expectedSignature(s.params, ENV.CLOUDINARY_SECRET_KEY));
    assert.equal(s.apiKey, '123456');
    assert.equal(s.uploadUrl, 'https://api.cloudinary.com/v1_1/mycloud/image/upload');
    assert.equal(s.params.timestamp, '1700000000');
    assert.equal(s.params.overwrite, 'false');
    assert.match(s.params.public_id, new RegExp(`^hisabify/receipts/${USER}/[0-9a-f]{16}$`));
    assert.ok(!JSON.stringify(s).includes('shh-secret'));
});

test('each signature names a different file; avatar prefix and size', () => {
    const a = signUpload('avatar', USER, { env: ENV });
    const b = signUpload('avatar', USER, { env: ENV });
    assert.notEqual(a.params.public_id, b.params.public_id);
    assert.ok(a.params.public_id.startsWith(`hisabify/avatars/${USER}/`));
    assert.equal(a.params.transformation, 'c_limit,w_512,h_512');
});

test('bad kind and missing config', () => {
    assert.throws(
        () => signUpload('pdf', USER, { env: ENV }),
        (e) => e instanceof UploadError && e.status === 400,
    );
    assert.throws(
        () => signUpload('__proto__', USER, { env: ENV }),
        (e) => e.status === 400,
    );
    assert.throws(
        () => signUpload('receipt', USER, { env: { ...ENV, CLOUDINARY_SECRET_KEY: '' } }),
        (e) => e.status === 503,
    );
});

test('upload URL override only outside production', () => {
    const stub = 'http://localhost:3100/stub-upload';
    assert.equal(
        signUpload('receipt', USER, { env: { ...ENV, CLOUDINARY_UPLOAD_URL: stub } }).uploadUrl,
        'https://api.cloudinary.com/v1_1/mycloud/image/upload',
    );
    assert.equal(
        signUpload('receipt', USER, { env: { ...ENV, NODE_ENV: 'test', CLOUDINARY_UPLOAD_URL: stub } }).uploadUrl,
        stub,
    );
});

test('test runs use a separate folder', () => {
    assert.equal(prefixFor('receipt', { NODE_ENV: 'test' }), 'hisabify-test/receipts');
    assert.equal(prefixFor('receipt', { NODE_ENV: 'production' }), 'hisabify/receipts');
});

test('isOwnUpload', () => {
    const ok = `https://res.cloudinary.com/mycloud/image/upload/v1700000000/hisabify/receipts/${USER}/0123456789abcdef.jpg`;
    assert.equal(isOwnUpload(ok, 'receipt', USER, ENV), true);
    assert.equal(isOwnUpload(ok.replace('/v1700000000', ''), 'receipt', USER, ENV), true);
    assert.equal(isOwnUpload(ok.replace('.jpg', '.heic'), 'receipt', USER, ENV), true);
    const no = [
        ok.replace('mycloud', 'othercloud'),
        ok.replace(USER, '64b7f0c2a1b2c3d4e5f60719'),
        ok.replace('/receipts/', '/avatars/'),
        ok.replace('/image/upload/', '/raw/upload/'),
        ok.replace('.jpg', '.pdf'),
        ok.replace('.jpg', '.svg'),
        ok + '?x=1',
        ok.replace('https:', 'http:'),
        ok.replace('0123456789abcdef', '../../x'),
        ok.replace('/image/upload/', '/image/upload/w_100/'),
        'data:image/png;base64,AAAA',
        '',
        null,
    ];
    for (const url of no) assert.equal(isOwnUpload(url, 'receipt', USER, ENV), false, String(url));
    assert.equal(isOwnUpload(ok, 'avatar', USER, ENV), false);
    assert.equal(isOwnUpload(ok, 'receipt', '', ENV), false);
    assert.equal(isOwnUpload(ok, 'receipt', USER, { ...ENV, NODE_ENV: 'test' }), false);
});
