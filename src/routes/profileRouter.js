const express = require('express');
const { validate, firstProblem } = require('../middlewares/validate.middleware');
const {
    profileUpdateBody,
    profileRules,
    settingsBody,
    currentPasswordBody,
    emailChangeStartBody,
    emailChangeConfirmBody,
    updatePhoneBody,
} = require('../schemas/profile');
const User = require('../models/user.model');
const userAuth = require('../middlewares/userAuth.middleware');
const logEvent = require('../utils/logger');
const { clearAuthCookie } = require('../utils/authCookie');
const { isAllowedImageDataUri } = require('../utils/apiValidation');
const { isOwnUpload, uploadLegacyDataUri } = require('../utils/uploads');
const validator = require('validator');
const bcrypt = require('bcrypt');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const Group = require('../models/group.model');
const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const LendBorrow = require('../models/lendBorrow.model');
const Notification = require('../models/notification.model');
const Invitation = require('../models/invitation.model');
const Message = require('../models/message.model');
const CustomCategory = require('../models/customCategory.model');
const { withTransaction } = require('../utils/db');
const { netFor } = require('../utils/groupBalances');
const { removeMember } = require('../utils/membership');
const { notifyMemberLeft, fullName } = require('../utils/notificationHelper');
const { settingsFor, settingsUpdate, SettingsError } = require('../utils/userSettings');
const { OTP_TTL_MS, MAX_OTP_ATTEMPTS, newOtp, hashOtp, safeEqualHex } = require('../utils/otp');
const mailer = require('../utils/mailer');

// Limits password guessing through the current-password check.
const reauthLimiter = rateLimit({
    name: 'reauth',
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many attempts. Please wait a few minutes and try again.',
});

// At most 5 email-change requests (and so codes) an hour per user.
const emailCodeLimiter = rateLimit({
    name: 'email-change-code',
    windowMs: 60 * 60 * 1000,
    max: 5,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many codes requested. Please try again in an hour.',
});

// Wrong codes are capped per code (atomic, below); this only slows bulk guessing.
const emailConfirmLimiter = rateLimit({
    name: 'email-change-confirm',
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many attempts. Please wait a few minutes and try again.',
});

// Only these fields may be changed through PATCH /profile/update.
// Email, phone and password have their own protected endpoints.
const UPDATABLE_FIELDS = ['firstName', 'lastName', 'dob', 'gender', 'occupation', 'income', 'profile'];

// Email/phone changes require the current password so that a stolen session
// alone cannot be used to take over the account.
const verifyCurrentPassword = async (userId, currentPassword) => {
    if (!currentPassword) return false;
    const withPassword = await User.findById(userId).select('+password');
    if (!withPassword || !withPassword.password) return false;
    return bcrypt.compare(String(currentPassword), withPassword.password);
};

const profileRouter = express.Router();
profileRouter.get('/view', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(404).json({ message: 'You are not Authorized, Please login' });
        }

        const user = await User.findById(loggedInUser._id);
        if (!user) {
            return res.status(404).json({ message: 'No user found with the UserId' });
        }

        res.status(200).json({ message: `${user.firstName}, Here is your Profile `, user: user });
    } catch (error) {
        res.status(500).json({ message: 'Error: ', error: error.message });
    }
});

profileRouter.patch('/update', userAuth, validate({ body: profileUpdateBody }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please login' });
        }

        // Keep only allow-listed fields; anything else in the body is ignored.
        const updates = {};
        UPDATABLE_FIELDS.forEach((key) => {
            if (req.body && req.body[key] !== undefined) updates[key] = req.body[key];
        });

        // An unchanged avatar URL is not re-validated (older uploads may use formats no longer accepted for new uploads).
        if (updates.profile !== undefined && updates.profile === loggedInUser.profile) {
            delete updates.profile;
        }

        // A new avatar is the user's own signed upload (#7), "" (no photo), or,
        // from old installed apps until #14, an image data URI uploaded here.
        if (
            updates.profile !== undefined &&
            updates.profile !== '' &&
            !isAllowedImageDataUri(updates.profile) &&
            !isOwnUpload(updates.profile, 'avatar', loggedInUser._id)
        ) {
            return res.status(400).json({ message: 'Profile photo must be an image uploaded from the app' });
        }

        const problem = firstProblem(profileRules, updates);
        if (problem) {
            return res.status(400).json({ message: problem });
        }

        if (isAllowedImageDataUri(updates.profile)) {
            try {
                updates.profile = await uploadLegacyDataUri(updates.profile, 'avatar', loggedInUser._id);
            } catch (error) {
                return res.status(400).json({ message: 'Error while Uploading the file' });
            }
        }

        const logData = {
            action: 'PROFILE_UPDATE',
            description: 'User Profile Updated Successfully',
            performedBy: loggedInUser._id,
            meta: {},
        };

        Object.keys(updates).forEach((key) => {
            if (updates[key] !== loggedInUser[key]) {
                logData.meta[key] = { old: loggedInUser[key], new: updates[key] };
                loggedInUser[key] = updates[key];
            }
        });

        try {
            await loggedInUser.save();
        } catch (saveError) {
            if (saveError.name === 'ValidationError' || saveError.name === 'CastError') {
                return res.status(400).json({ message: saveError.message });
            }
            throw saveError;
        }

        await logEvent(logData);

        res.status(200).json({ message: 'Profile Data Updated Successfully!', user: loggedInUser });
    } catch (error) {
        console.error('Profile update failed:', error.message);
        res.status(500).json({ message: 'Failed to update profile. Please try again.' });
    }
});

// ─── SETTINGS (#12) ──────────────────────────────────────────────────────────
profileRouter.patch('/settings', userAuth, validate({ body: settingsBody }), async (req, res) => {
    try {
        let update;
        try {
            update = settingsUpdate(req.body);
        } catch (error) {
            if (error instanceof SettingsError) return res.status(400).json({ message: error.message });
            throw error;
        }
        const user = await User.findByIdAndUpdate(req.user._id, update, { new: true, runValidators: true });
        if (!user) return res.status(404).json({ message: 'No user found' });
        res.status(200).json({ message: 'Settings saved', settings: settingsFor(user) });
    } catch (error) {
        console.error('Settings update failed:', error.message);
        res.status(500).json({ message: 'Failed to save settings. Please try again.' });
    }
});

// ─── ACCOUNT DELETE (#12) ────────────────────────────────────────────────────
// Asks for the password, refuses while any group balance is open, then removes
// the user's own data in one transaction. Group expenses stay (other members'
// history and balances need them) and show the user as "Former member".
const balanceText = (net) => (net > 0 ? `you are owed ₹${net}` : `you owe ₹${Math.abs(net)}`);

profileRouter.delete('/delete', userAuth, reauthLimiter, validate({ body: currentPasswordBody }), async (req, res) => {
    try {
        const me = req.user;
        const { currentPassword } = req.body || {};
        if (!currentPassword) {
            return res
                .status(400)
                .json({ message: 'Please update the app to delete your account. Enter your password to confirm.' });
        }
        if (!(await verifyCurrentPassword(me._id, currentPassword))) {
            return res.status(403).json({ message: 'Current password is incorrect' });
        }

        // Every live group the user is in or owns.
        const groups = await Group.find({ isDeleted: false, $or: [{ members: me._id }, { createdBy: me._id }] });

        // D1: nothing is written while any balance is open.
        const open = [];
        for (const group of groups) {
            const net = await netFor(group, `u:${me._id}`);
            if (Math.abs(net) >= 0.01)
                open.push({ groupId: String(group._id), groupName: group.groupName, balance: net });
        }
        if (open.length) {
            const list = open.map((g) => `${g.groupName} (${balanceText(g.balance)})`).join(', ');
            return res.status(409).json({ message: `Settle up in these groups first: ${list}`, groups: open });
        }

        const myName = fullName(me);
        const personal = await Expense.find({ createdBy: me._id, isPersonal: true }).select('_id receiptImage').lean();
        const personalIds = personal.map((e) => e._id);
        const changedGroups = [];
        const counts = {};

        await withTransaction(async (session) => {
            changedGroups.length = 0;
            for (const group of groups) {
                // Reload inside the transaction so a retry starts from fresh documents.
                const fresh = await Group.findById(group._id).session(session);
                if (!fresh || fresh.isDeleted) continue;
                const isMember = (fresh.members || []).some((m) => String(m) === String(me._id));
                if (!isMember) {
                    // Owner who is no longer a member (old data): hand over or close.
                    const first = (fresh.members || [])[0];
                    if (first) fresh.createdBy = first;
                    else fresh.isDeleted = true;
                    await fresh.save({ session });
                    changedGroups.push({
                        group: fresh,
                        newOwnerId: first ? String(first) : null,
                        deletedGroup: !first,
                    });
                    continue;
                }
                const result = await removeMember(fresh, me._id, { session, whenAlone: 'delete' });
                changedGroups.push({ group: fresh, ...result });
            }

            counts.personalExpenses = (
                await Expense.deleteMany({ _id: { $in: personalIds } }, { session })
            ).deletedCount;
            counts.personalSplits = (
                await SplitExpense.deleteMany({ expenseId: { $in: personalIds } }, { session })
            ).deletedCount;

            // Private records (no other account holder) go; shared ones are kept
            // for the other person as a record with someone without an account.
            counts.privateRecords = (
                await LendBorrow.deleteMany(
                    {
                        $or: [
                            { 'from.user': me._id, 'to.user': null },
                            { 'to.user': me._id, 'from.user': null },
                        ],
                    },
                    { session },
                )
            ).deletedCount;
            const detachFrom = await LendBorrow.updateMany(
                { 'from.user': me._id },
                { $set: { 'from.user': null, 'from.name': myName } },
                { session },
            );
            const detachTo = await LendBorrow.updateMany(
                { 'to.user': me._id },
                { $set: { 'to.user': null, 'to.name': myName } },
                { session },
            );
            counts.sharedRecordsDetached = detachFrom.modifiedCount + detachTo.modifiedCount;

            counts.notifications = (await Notification.deleteMany({ recipient: me._id }, { session })).deletedCount;
            counts.invitations = (
                await Invitation.deleteMany(
                    {
                        $or: [{ invitedTo: me._id }, { invitedBy: me._id, status: 'pending' }],
                    },
                    { session },
                )
            ).deletedCount;
            counts.messages = (await Message.deleteMany({ userId: me._id }, { session })).deletedCount;
            counts.customCategories = (await CustomCategory.deleteMany({ userId: me._id }, { session })).deletedCount;

            const deleted = await User.deleteOne({ _id: me._id }, { session });
            if (deleted.deletedCount !== 1) throw new Error('User was not deleted');
        });

        clearAuthCookie(res);

        // D3: the audit log keeps no name or email.
        await logEvent({
            action: 'PROFILE_DELETE',
            description: 'User account deleted',
            performedBy: me._id,
            meta: { groupsLeft: changedGroups.length, ...counts },
        });

        // Best effort, after the commit: never changes the reply.
        for (const { group, newOwnerId, deletedGroup } of changedGroups) {
            if (!deletedGroup) await notifyMemberLeft({ group, leaver: me, newOwnerId, reason: 'deleted' });
        }
        // D4: the avatar and personal receipts, only from the user's own folder.
        const { destroyOwnUpload } = require('../utils/uploads');
        await Promise.all([
            destroyOwnUpload(me.profile, 'avatar', me._id),
            ...personal.filter((e) => e.receiptImage).map((e) => destroyOwnUpload(e.receiptImage, 'receipt', me._id)),
        ]);

        res.status(200).json({ message: 'Your account has been deleted', deleted: true, user: null });
    } catch (error) {
        console.error('Account delete failed:', error.message);
        res.status(500).json({ message: 'Failed to delete your account. Nothing was deleted. Please try again.' });
    }
});

// ─── EMAIL CHANGE WITH A CODE (#12) ──────────────────────────────────────────
// Step 1: password + new address → a code is sent to the new address.
profileRouter.post(
    '/email-change/start',
    userAuth,
    reauthLimiter,
    emailCodeLimiter,
    validate({ body: emailChangeStartBody }),
    async (req, res) => {
        try {
            const me = req.user;
            const { newEmail, currentPassword } = req.body || {};
            if (!(await verifyCurrentPassword(me._id, currentPassword))) {
                return res.status(403).json({ message: 'Current password is incorrect' });
            }
            const email = String(newEmail || '')
                .toLowerCase()
                .trim();
            if (!email || email.length > 254 || !validator.isEmail(email)) {
                return res.status(400).json({ message: 'Please enter a valid email address' });
            }
            if (email === me.email) {
                return res.status(400).json({ message: 'This is already your email address' });
            }
            const taken = await User.findOne({ email }).select('_id').lean();
            if (taken) {
                return res.status(409).json({ message: 'Another account already uses this email address' });
            }

            const code = newOtp();
            await User.updateOne(
                { _id: me._id },
                {
                    $set: {
                        pendingEmail: email,
                        emailOtp: hashOtp(code, me._id),
                        emailOtpExpiry: new Date(Date.now() + OTP_TTL_MS),
                        emailOtpAttempts: 0,
                    },
                },
            );
            await mailer.sendEmailChangeCode(email, code);

            res.status(200).json({ message: `We sent a code to ${email}`, pendingEmail: email });
        } catch (error) {
            console.error('Email change start failed:', error.message);
            res.status(500).json({ message: "Couldn't send the code. Please try again later." });
        }
    },
);

// Step 2: the code → the email changes; the old address is told.
profileRouter.post(
    '/email-change/confirm',
    userAuth,
    emailConfirmLimiter,
    validate({ body: emailChangeConfirmBody }),
    async (req, res) => {
        try {
            const me = req.user;
            const code = String(req.body?.code || '').trim();
            const invalid = () => res.status(400).json({ message: 'Invalid or expired code' });
            if (!/^\d{6}$/.test(code)) return invalid();

            // Count this attempt before comparing, so parallel guesses share the cap.
            const user = await User.findOneAndUpdate(
                {
                    _id: me._id,
                    emailOtp: { $ne: null },
                    pendingEmail: { $ne: null },
                    emailOtpExpiry: { $gt: new Date() },
                    emailOtpAttempts: { $lt: MAX_OTP_ATTEMPTS },
                },
                { $inc: { emailOtpAttempts: 1 } },
                { new: true },
            ).select('+emailOtp +emailOtpExpiry +emailOtpAttempts +pendingEmail');
            if (!user) return invalid();

            const storedHash = user.emailOtp;
            if (!safeEqualHex(storedHash, hashOtp(code, me._id))) {
                if (user.emailOtpAttempts >= MAX_OTP_ATTEMPTS) {
                    await User.updateOne(
                        { _id: me._id, emailOtp: storedHash },
                        { $set: { emailOtp: null, emailOtpExpiry: null, emailOtpAttempts: 0, pendingEmail: null } },
                    );
                    return res.status(400).json({ message: 'Too many incorrect attempts. Please request a new code.' });
                }
                return invalid();
            }

            const oldEmail = user.email;
            const newEmail = user.pendingEmail;
            const taken = await User.findOne({ email: newEmail, _id: { $ne: me._id } })
                .select('_id')
                .lean();
            if (taken) {
                await User.updateOne(
                    { _id: me._id },
                    { $set: { emailOtp: null, emailOtpExpiry: null, emailOtpAttempts: 0, pendingEmail: null } },
                );
                return res
                    .status(409)
                    .json({ message: 'Another account started using this email address. Please choose another.' });
            }

            let result;
            try {
                // Single use: only if the code is still the one just checked.
                result = await User.updateOne(
                    { _id: me._id, emailOtp: storedHash },
                    {
                        $set: {
                            email: newEmail,
                            emailOtp: null,
                            emailOtpExpiry: null,
                            emailOtpAttempts: 0,
                            pendingEmail: null,
                        },
                    },
                );
            } catch (error) {
                if (error?.code === 11000) {
                    return res
                        .status(409)
                        .json({ message: 'Another account started using this email address. Please choose another.' });
                }
                throw error;
            }
            if (result.modifiedCount !== 1) return invalid();

            await logEvent({
                action: 'EMAIL_CHANGED',
                description: 'Email changed with an emailed code',
                performedBy: me._id,
                meta: {},
            });
            try {
                await mailer.sendEmailChangedNotice(oldEmail, newEmail);
            } catch (error) {
                console.error('Email-changed notice failed:', error.message);
            }

            const updated = await User.findById(me._id);
            res.status(200).json({ message: 'Email updated successfully!', user: updated });
        } catch (error) {
            console.error('Email change confirm failed:', error.message);
            res.status(500).json({ message: 'Failed to change your email. Please try again.' });
        }
    },
);

// The old one-step change (password only, no code) is closed (#12, D6).
profileRouter.patch('/update-email', userAuth, (req, res) => {
    res.status(410).json({ message: 'Please update the app to change your email.' });
});

profileRouter.patch('/update-phone', userAuth, reauthLimiter, validate({ body: updatePhoneBody }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { phone, currentPassword } = req.body || {};
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please Login' });
        }

        if (!(await verifyCurrentPassword(loggedInUser._id, currentPassword))) {
            return res.status(403).json({ message: 'Current password is incorrect' });
        }

        const phoneStr = String(phone || '').trim();
        if (!phoneStr) {
            return res.status(400).json({ message: 'Phone number is required' });
        }
        if (!phoneStr.startsWith('+')) {
            return res
                .status(400)
                .json({ message: 'Please include country code (+91) before phone number (e.g. +919876543210)' });
        }
        if (!validator.isMobilePhone(phoneStr, 'any')) {
            return res.status(400).json({ message: 'Invalid phone number format (e.g. +919876543210)' });
        }

        const existingUser = await User.findOne({ phone: phoneStr });
        if (existingUser && String(existingUser._id) !== String(loggedInUser._id)) {
            return res.status(409).json({ message: 'Another user account already exists with this phone number' });
        }

        const user = await User.findByIdAndUpdate(loggedInUser._id, { phone: phoneStr }, { new: true });

        res.status(200).json({ message: 'Phone number updated successfully!', user: user });
    } catch (error) {
        res.status(400).json({ message: error.message || 'Failed to update phone number' });
    }
});

module.exports = profileRouter;
