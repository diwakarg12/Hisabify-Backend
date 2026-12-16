const express = require('express');
const User = require('../models/user.model');
const userAuth = require('../middlewares/userAuth.middleware');
const { updateProfileValidation } = require('../utils/apiValidation');
const logEvent = require('../utils/logger');
const { clearAuthCookie } = require('../utils/authCookie');
const { isAllowedImageDataUri } = require('../utils/apiValidation');
const { isOwnUpload, uploadLegacyDataUri } = require('../utils/uploads');
const validator = require('validator');
const bcrypt = require('bcrypt');
const { rateLimit } = require('../middlewares/rateLimit.middleware');

// Limits password guessing through the current-password check.
const reauthLimiter = rateLimit({
    name: 'reauth',
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyFn: (req) => req.user ? String(req.user._id) : null,
    message: "Too many attempts. Please wait a few minutes and try again.",
});

// Only these fields may be changed through PATCH /profile/update.
// Email, phone and password have their own protected endpoints.
const UPDATABLE_FIELDS = ["firstName", "lastName", "dob", "gender", "occupation", "income", "profile"];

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
            return res.status(404).json({ message: "You are not Authorized, Please login" })
        }

        const user = await User.findById(loggedInUser._id);
        if (!user) {
            return res.status(404).json({ message: "No user found with the UserId" })
        }

        res.status(200).json({ message: `${user.firstName}, Here is your Profile `, user: user })
    } catch (error) {
        res.status(500).json({ message: "Error: ", error: error.message });
    }
});

profileRouter.patch('/update', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please login" })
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
        if (updates.profile !== undefined && updates.profile !== ""
            && !isAllowedImageDataUri(updates.profile)
            && !isOwnUpload(updates.profile, 'avatar', loggedInUser._id)) {
            return res.status(400).json({ message: "Profile photo must be an image uploaded from the app" });
        }

        try {
            updateProfileValidation(updates);
        } catch (validationError) {
            return res.status(400).json({ message: validationError.message });
        }

        if (isAllowedImageDataUri(updates.profile)) {
            try {
                updates.profile = await uploadLegacyDataUri(updates.profile, 'avatar', loggedInUser._id);
            } catch (error) {
                return res.status(400).json({ message: "Error while Uploading the file" })
            }
        }

        const logData = {
            action: 'PROFILE_UPDATE',
            description: "User Profile Updated Successfully",
            performedBy: loggedInUser._id,
            meta: {}
        };

        Object.keys(updates).forEach(key => {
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

        await logEvent(logData)

        res.status(200).json({ message: "Profile Data Updated Successfully!", user: loggedInUser })
    } catch (error) {
        console.error("Profile update failed:", error.message);
        res.status(500).json({ message: "Failed to update profile. Please try again." });
    }
});

profileRouter.delete('/delete', userAuth, async (req, res) => {
    try {

        const loggedInUser = req.user;
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please Login" });
        }

        const user = await User.findByIdAndDelete(loggedInUser._id);
        if (!user) {
            return res.status(404).json({ message: "No user Found with the Given userId" });
        }

        clearAuthCookie(res);

        //Logging
        const logData = {
            action: 'PROFILE_DELETE',
            description: "User Profile Deleted Successfully",
            performedBy: loggedInUser._id,
            meta: {
                Name: loggedInUser.firstName + " " + loggedInUser.lastName,
                email: loggedInUser.email
            },
        };
        await logEvent(logData);

        res.status(200).json({ message: "Your Account is Deleted and Data has been removed form the Database", user: null });

    } catch (error) {
        res.status(500).json({ message: "Error: ", error: error.message });
    }
});

profileRouter.patch('/update-email', userAuth, reauthLimiter, async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { email, currentPassword } = req.body || {};
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please Login" })
        }

        if (!(await verifyCurrentPassword(loggedInUser._id, currentPassword))) {
            return res.status(403).json({ message: "Current password is incorrect" });
        }

        const normalizedEmail = String(email || '').toLowerCase().trim();
        if (!validator.isEmail(normalizedEmail)) {
            return res.status(400).json({ message: "Please enter a valid email address" })
        }
        const existingUser = await User.findOne({ email: normalizedEmail });
        if (existingUser && String(existingUser._id) !== String(loggedInUser._id)) {
            return res.status(409).json({ message: "Another user account already exists with this email address" })
        }

        const user = await User.findByIdAndUpdate(
            loggedInUser._id,
            { email: normalizedEmail },
            { new: true }
        );

        res.status(200).json({ message: 'Email updated successfully!', user: user })

    } catch (error) {
        res.status(400).json({ message: error.message || "Failed to update email address" });
    }
});

profileRouter.patch('/update-phone', userAuth, reauthLimiter, async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { phone, currentPassword } = req.body || {};
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please Login" })
        }

        if (!(await verifyCurrentPassword(loggedInUser._id, currentPassword))) {
            return res.status(403).json({ message: "Current password is incorrect" });
        }

        const phoneStr = String(phone || '').trim();
        if (!phoneStr) {
            return res.status(400).json({ message: "Phone number is required" });
        }
        if (!phoneStr.startsWith('+')) {
            return res.status(400).json({ message: "Please include country code (+91) before phone number (e.g. +919876543210)" });
        }
        if (!validator.isMobilePhone(phoneStr, 'any')) {
            return res.status(400).json({ message: "Invalid phone number format (e.g. +919876543210)" });
        }

        const existingUser = await User.findOne({ phone: phoneStr });
        if (existingUser && String(existingUser._id) !== String(loggedInUser._id)) {
            return res.status(409).json({ message: "Another user account already exists with this phone number" });
        }

        const user = await User.findByIdAndUpdate(
            loggedInUser._id,
            { phone: phoneStr },
            { new: true }
        );

        res.status(200).json({ message: 'Phone number updated successfully!', user: user })

    } catch (error) {
        res.status(400).json({ message: error.message || "Failed to update phone number" });
    }
})

module.exports = profileRouter;