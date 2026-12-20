const crypto = require('crypto');

// Live updates through Pusher Channels (#13). No SDK: the REST call and the
// private-channel signature are a few lines of HMAC-SHA256.
//
// Only *signals* are sent, never data: { t: 'notif' | 'group' | 'invite' | 'lb', id? }.
// The browser fetches the real data from our API with its own cookie.
//
// Without all four PUSHER_* variables everything here does nothing and the
// app works as before (the client keeps polling).

const EVENT_NAME = 'signal';
const MAX_CHANNELS = 100; // Pusher's limit per trigger
const TIMEOUT_MS = 1500; // on Vercel, work after the reply may never run

const KEYS = ['PUSHER_APP_ID', 'PUSHER_KEY', 'PUSHER_SECRET', 'PUSHER_CLUSTER'];
let warnedPartial = false;

// { appId, key, secret, cluster, apiBase, wsUrl } or null.
// PUSHER_HOST / PUSHER_WS_URL point at a local stand-in; honoured only outside production.
const pusherConfig = (env = process.env) => {
    const present = KEYS.filter((k) => env[k]);
    if (present.length === 0) return null;
    if (present.length < KEYS.length) {
        if (!warnedPartial) {
            warnedPartial = true;
            console.warn(
                `[realtime] Live updates are off: set all of ${KEYS.join(', ')} (missing: ${KEYS.filter((k) => !env[k]).join(', ')})`,
            );
        }
        return null;
    }
    const local = env.NODE_ENV !== 'production';
    return {
        appId: env.PUSHER_APP_ID,
        key: env.PUSHER_KEY,
        secret: env.PUSHER_SECRET,
        cluster: env.PUSHER_CLUSTER,
        apiBase: (local && env.PUSHER_HOST) || `https://api-${env.PUSHER_CLUSTER}.pusher.com`,
        wsUrl: (local && env.PUSHER_WS_URL) || null,
    };
};

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

const userChannel = (userId) => `private-user-${userId}`;

// Pusher private-channel auth: "<key>:<HMAC(secret, socket_id:channel)>".
const channelAuth = ({ key, secret }, socketId, channel) => `${key}:${hmac(secret, `${socketId}:${channel}`)}`;

// Pusher REST signing: HMAC over "METHOD\npath\nsorted query".
const signedQuery = ({ key, secret }, method, path, body, timestamp = Math.floor(Date.now() / 1000)) => {
    const params = {
        auth_key: key,
        auth_timestamp: String(timestamp),
        auth_version: '1.0',
        body_md5: crypto.createHash('md5').update(body).digest('hex'),
    };
    const query = Object.keys(params)
        .sort()
        .map((k) => `${k}=${params[k]}`)
        .join('&');
    return `${query}&auth_signature=${hmac(secret, `${method}\n${path}\n${query}`)}`;
};

const chunk = (list, size) => {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
};

// Sends one signal to the given users. Never throws; failures are logged.
const signal = async (userIds, payload, { env = process.env, fetchImpl = globalThis.fetch } = {}) => {
    const cfg = pusherConfig(env);
    if (!cfg) return;
    const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
    if (ids.length === 0) return;

    const path = `/apps/${cfg.appId}/events`;
    await Promise.all(
        chunk(ids, MAX_CHANNELS).map(async (part) => {
            const body = JSON.stringify({
                name: EVENT_NAME,
                channels: part.map(userChannel),
                data: JSON.stringify(payload),
            });
            try {
                const res = await fetchImpl(`${cfg.apiBase}${path}?${signedQuery(cfg, 'POST', path, body)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
                if (!res.ok) console.error(`[realtime] Pusher answered ${res.status}`);
            } catch (error) {
                console.error('[realtime] Signal failed:', error.message);
            }
        }),
    );
};

// Several signals at once: [[userIds, payload], ...].
const signalMany = (list, opts) => Promise.all((list || []).map(([ids, payload]) => signal(ids, payload, opts)));

module.exports = { pusherConfig, signal, signalMany, channelAuth, signedQuery, userChannel, EVENT_NAME };
