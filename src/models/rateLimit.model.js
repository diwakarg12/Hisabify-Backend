const mongoose = require('mongoose');

// One document per (limiter, client) window. MongoDB's TTL monitor removes
// expired windows automatically, so the collection stays small.
const rateLimitSchema = new mongoose.Schema({
    key: {
        type: String,
        required: true,
        unique: true,
    },
    count: {
        type: Number,
        default: 0,
    },
    expiresAt: {
        type: Date,
        required: true,
    },
});

rateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RateLimit = mongoose.model('RateLimit', rateLimitSchema);

module.exports = RateLimit;
