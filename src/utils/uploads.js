const crypto = require('crypto');
const cloudinary = require('../config/cloudinary');

// Direct signed Cloudinary uploads (#7). The browser compresses the image and
// uploads it straight to Cloudinary with a signature from POST /uploads/sign,
// then sends only the resulting URL to the API. The API secret never leaves
// the server.
//
// Each signature names one new file: public_id = <prefix>/<userId>/<random>.
// Signing a fixed public_id (rather than a folder) puts the userId in the URL
// path whatever folder mode the Cloudinary account uses, and overwrite=false
// (also signed) stops anyone replacing an existing image. Cloudinary refuses
// a signature older than one hour.

const FORMATS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'avif', 'gif'];

const KINDS = {
    receipt: { dir: 'receipts', transformation: 'c_limit,w_2000,h_2000' },
    avatar: { dir: 'avatars', transformation: 'c_limit,w_512,h_512' },
};

class UploadError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const isKind = (kind) => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);

// Test runs keep their files apart from real ones.
const rootDir = (env = process.env) => (env.NODE_ENV === 'test' ? 'hisabify-test' : 'hisabify');

const prefixFor = (kind, env = process.env) => `${rootDir(env)}/${KINDS[kind].dir}`;

const cloudName = (env = process.env) => env.CLOUDINARY_CLOUD_NAME || '';

// A local stub may stand in for Cloudinary in tests; never in production.
const uploadUrl = (env = process.env) => {
    if (env.NODE_ENV !== 'production' && env.CLOUDINARY_UPLOAD_URL) return env.CLOUDINARY_UPLOAD_URL;
    return `https://api.cloudinary.com/v1_1/${cloudName(env)}/image/upload`;
};

const newPublicId = (kind, userId, env = process.env) =>
    `${prefixFor(kind, env)}/${String(userId)}/${crypto.randomBytes(8).toString('hex')}`;

// The parameters Cloudinary checks against the signature (everything sent
// except file, api_key, cloud_name and resource_type).
const paramsToSign = (kind, userId, now = Date.now(), env = process.env) => ({
    allowed_formats: FORMATS.join(','),
    overwrite: 'false',
    public_id: newPublicId(kind, userId, env),
    timestamp: String(Math.floor(now / 1000)),
    transformation: KINDS[kind].transformation,
});

const signUpload = (kind, userId, { now = Date.now(), env = process.env } = {}) => {
    if (!isKind(kind)) throw new UploadError(400, 'Unknown upload kind');
    if (!cloudName(env) || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_SECRET_KEY) {
        throw new UploadError(503, 'Image uploads are not available right now');
    }
    const params = paramsToSign(kind, userId, now, env);
    const signature = cloudinary.utils.api_sign_request(params, env.CLOUDINARY_SECRET_KEY);
    return {
        uploadUrl: uploadUrl(env),
        apiKey: env.CLOUDINARY_API_KEY,
        signature,
        params,
    };
};

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// True only for an image this user uploaded with a signature for this kind.
const isOwnUpload = (url, kind, userId, env = process.env) => {
    if (typeof url !== 'string' || !isKind(kind) || !userId || !cloudName(env)) return false;
    const re = new RegExp(
        `^https://res\\.cloudinary\\.com/${escapeRe(cloudName(env))}/image/upload/(?:v\\d+/)?` +
            `${escapeRe(prefixFor(kind, env))}/${escapeRe(String(userId))}/[0-9a-f]{16}\\.(?:${FORMATS.join('|')})$`,
    );
    return re.test(url);
};

// Old installed apps (until #14) still send a base64 data URI; the server
// uploads it into the same place a signed upload would go.
const uploadLegacyDataUri = async (dataUri, kind, userId) => {
    const result = await cloudinary.uploader.upload(dataUri, {
        public_id: newPublicId(kind, userId),
        overwrite: false,
        transformation: KINDS[kind].transformation,
    });
    return result.secure_url;
};

// Deleting images (#12, account delete). A local stub may stand in for
// Cloudinary in tests; never in production.
const destroyUrl = (env = process.env) => {
    if (env.NODE_ENV !== 'production' && env.CLOUDINARY_DESTROY_URL) return env.CLOUDINARY_DESTROY_URL;
    return `https://api.cloudinary.com/v1_1/${cloudName(env)}/image/destroy`;
};

// public_id of one of our own images, or null.
const publicIdOf = (url) => {
    const m = /\/image\/upload\/(?:v\d+\/)?(.+)\.[a-z0-9]+$/i.exec(String(url || ''));
    return m ? m[1] : null;
};

// Deletes an image only if it is this user's own signed upload of this kind
// (never someone else's, never a group receipt passed by mistake as another kind).
// Returns true when Cloudinary confirmed it. Never throws.
const destroyOwnUpload = async (url, kind, userId, env = process.env) => {
    try {
        if (!isOwnUpload(url, kind, userId, env) || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_SECRET_KEY) return false;
        const params = { public_id: publicIdOf(url), timestamp: String(Math.floor(Date.now() / 1000)) };
        const signature = cloudinary.utils.api_sign_request(params, env.CLOUDINARY_SECRET_KEY);
        const body = new URLSearchParams({ ...params, api_key: env.CLOUDINARY_API_KEY, signature });
        const res = await fetch(destroyUrl(env), { method: 'POST', body });
        const json = await res.json().catch(() => ({}));
        return res.ok && json.result === 'ok';
    } catch (error) {
        console.error('Image delete failed:', error.message);
        return false;
    }
};

module.exports = {
    destroyOwnUpload,
    publicIdOf,
    FORMATS,
    KINDS,
    UploadError,
    isKind,
    prefixFor,
    signUpload,
    isOwnUpload,
    uploadLegacyDataUri,
};
