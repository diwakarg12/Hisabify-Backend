const path = require('path');
require('dns').setDefaultResultOrder('ipv4first');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

const { checkEnv, isProduction } = require('./config/env');
checkEnv();

const express = require('express');
const securityHeaders = require('./middlewares/securityHeaders.middleware');
const { envelope, blockCrossSite } = require('./middlewares/envelope.middleware');
const { clientIp } = require('./middlewares/rateLimit.middleware');
const connectDB = require('./config/db');
const cookieParser = require('cookie-parser');
const cors = require('cors');

const authRouter = require('./routes/authRouter');
const profileRouter = require('./routes/profileRouter');
const groupRouter = require('./routes/groupRouter');
const inviteRouter = require('./routes/inviteRouter');
const expenseRouter = require('./routes/expenseRouter');
const messageRouter = require('./routes/messageRouter');
const notificationRouter = require('./routes/notificationRouter');
const lendBorrowRouter = require('./routes/lendBorrowRouter');
const uploadRouter = require('./routes/uploadRouter');
const exportRouter = require('./routes/exportRouter');
const realtimeRouter = require('./routes/realtimeRouter');

const app = express();

// Vercel sits in front of the app: trust its proxy so req.ip is the real client
// IP (needed for rate limiting) rather than the load balancer's address.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders);

// New clients call the API as /api/... on their own domain (#6). Installed
// before anything else that can answer, so every /api response (including
// body-parse errors, 404s and DB failures) gets the standard shape.
app.use('/api', envelope, blockCrossSite);

// For checking, on a preview deployment, which IP the rate limiter sees
// through the client's /api rewrite. Off unless DEBUG_CLIENT_IP=1.
if (process.env.DEBUG_CLIENT_IP === '1') {
    app.use((req, res, next) => {
        res.setHeader('X-Debug-Client-Ip', clientIp(req));
        res.setHeader('X-Debug-Req-Ip', String(req.ip || ''));
        next();
    });
}

const allowedOrigins = process.env.CLIENT_URL
    ? process.env.CLIENT_URL.split(',')
          .map((url) => url.trim())
          .filter(Boolean)
    : [];

const productionOrigins = ['https://hisabify-app.vercel.app', 'https://hisabify.vercel.app'];

// Optional pattern for this project's own Vercel preview deployments, e.g.
// ^https://hisabify-[a-z0-9-]+-myteam\.vercel\.app$
let previewOriginRegex = null;
if (process.env.CORS_PREVIEW_REGEX) {
    try {
        previewOriginRegex = new RegExp(process.env.CORS_PREVIEW_REGEX);
    } catch (error) {
        console.error('CORS_PREVIEW_REGEX is not a valid regular expression; preview origins are disabled.');
    }
}

const localOriginRegex =
    /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;

const isAllowedOrigin = (origin) => {
    if (allowedOrigins.includes(origin) || productionOrigins.includes(origin)) return true;
    if (previewOriginRegex && previewOriginRegex.test(origin)) return true;
    // Local development (localhost and LAN devices) only outside production.
    if (!isProduction && localOriginRegex.test(origin)) return true;
    return false;
};

const corsOptions = {
    origin: (origin, callback) => {
        // Requests without an Origin header (curl, Postman, server-to-server) are
        // not subject to CORS. Browsers always send Origin on cross-site requests,
        // so this does not let another website call the API with a user's cookie.
        if (!origin) return callback(null, true);
        return callback(null, isAllowedOrigin(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-background-sync', 'X-Background-Sync'],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Body parsing after CORS, so parse errors (400/413) are still readable by the browser.
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

let isConnected = false;

if (process.env.NODE_ENV === 'production') {
    app.use(async (req, res, next) => {
        try {
            if (!isConnected) {
                await connectDB(); // cached connection
                isConnected = true;
                console.log('DB Connected (once)');
            }
            next();
        } catch (error) {
            console.error('DB connection failed', error);
            return res.status(500).json({ message: 'Database Connection Failed' });
        }
    });
}

const apiRouter = express.Router();
apiRouter.use('/auth', authRouter);
apiRouter.use('/profile', profileRouter);
apiRouter.use('/group', groupRouter);
apiRouter.use('/invite', inviteRouter);
apiRouter.use('/expense', expenseRouter);
apiRouter.use('/message', messageRouter);
apiRouter.use('/notification', notificationRouter);
apiRouter.use('/lend-borrow', lendBorrowRouter);
apiRouter.use('/uploads', uploadRouter);
apiRouter.use('/export', exportRouter);
apiRouter.use('/realtime', realtimeRouter);

// /api/... for new clients (standard response shape); the old paths stay for
// installed PWAs that still run the previous client, with their exact shape.
app.use('/api', apiRouter);
app.use('/', apiRouter);

app.get('/', (req, res) => {
    res.status(200).json({ message: 'API running 🚀' });
});

// Unknown routes: JSON 404 instead of Express's HTML page.
app.use((req, res) => {
    res.status(404).json({ message: 'Route not found' });
});

// Last-resort error handler: malformed JSON → 400, anything else → 500 without internals.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ message: 'Malformed JSON in request body' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ message: 'Request body is too large' });
    }
    console.error('Unhandled error:', err?.message);
    return res.status(500).json({ message: 'Something went wrong, please try again' });
});

if (process.env.NODE_ENV !== 'production') {
    const PORT = process.env.PORT || 3000;

    connectDB()
        .then(() => {
            console.log('Database connected successfully');

            app.listen(PORT, () => {
                console.log(`Server running on PORT: ${PORT}`);
            });
        })
        .catch((err) => {
            console.error(`DB Error: ${err}`);
        });
}

module.exports = app;
