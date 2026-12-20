const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const userAuth = require('../middlewares/userAuth.middleware');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const { pusherConfig, channelAuth, userChannel } = require('../utils/realtime');

// Live updates (#13): what the browser needs to open its Pusher connection.
const realtimeRouter = express.Router();

const authLimiter = rateLimit({
    name: 'realtime-auth',
    windowMs: 10 * 60 * 1000,
    max: 60,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many connection attempts. Please wait a few minutes.',
});

// { enabled, key, cluster, wsUrl }. The key is public by design; the secret never leaves the server.
realtimeRouter.get('/config', userAuth, (req, res) => {
    const cfg = pusherConfig();
    if (!cfg) return res.status(200).json({ enabled: false });
    res.status(200).json({ enabled: true, key: cfg.key, cluster: cfg.cluster, wsUrl: cfg.wsUrl });
});

// Pusher's private-channel auth. Only the user's own channel is signed.
realtimeRouter.post('/auth', userAuth, authLimiter, validate({ body: schema.realtimeAuthBody }), (req, res) => {
    const cfg = pusherConfig();
    if (!cfg) return res.status(404).json({ message: 'Live updates are not set up' });
    const socketId = String(req.body?.socket_id || '');
    const channel = String(req.body?.channel_name || '');
    if (!/^\d+\.\d+$/.test(socketId)) {
        return res.status(400).json({ message: 'Invalid socket id' });
    }
    if (channel !== userChannel(req.user._id)) {
        return res.status(403).json({ message: 'Not your channel' });
    }
    res.status(200).json({ auth: channelAuth(cfg, socketId, channel) });
});

module.exports = realtimeRouter;
