const Log = require('../models/log.model');
const { logValidation } = require('./apiValidation');

// Audit logging is best-effort: a failure here must never turn a successful
// request (e.g. a signup whose account was already created) into an error.
const logEvent = async (data) => {
    try {
        logValidation(data);
        const { action, description, meta, performedBy, targetUser = null, group = null, expense = null } = data;
        await Log.create({
            action,
            description,
            meta,
            performedBy,
            targetUser,
            group,
            expense,
        });
    } catch (error) {
        console.error('Log Event Failed:', error.message);
    }
};

module.exports = logEvent;
