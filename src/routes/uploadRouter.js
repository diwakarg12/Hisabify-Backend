const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const userAuth = require('../middlewares/userAuth.middleware');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const { signUpload, UploadError } = require('../utils/uploads');

// Signed direct uploads to Cloudinary (#7). Writes nothing to the database.
const uploadRouter = express.Router();

const signLimiter = rateLimit({
    name: 'upload-sign',
    windowMs: 10 * 60 * 1000,
    max: 30,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many uploads. Please wait a few minutes.',
});

// Body: { kind: 'receipt' | 'avatar' }
uploadRouter.post('/sign', userAuth, signLimiter, validate({ body: schema.uploadSignBody }), (req, res) => {
    try {
        const signed = signUpload(req.body?.kind, req.user._id);
        res.status(200).json({ message: 'Upload signed', ...signed });
    } catch (error) {
        if (error instanceof UploadError) {
            return res.status(error.status).json({ message: error.message });
        }
        console.error('Upload sign failed:', error.message);
        res.status(500).json({ message: 'Could not prepare the upload. Please try again.' });
    }
});

module.exports = uploadRouter;
