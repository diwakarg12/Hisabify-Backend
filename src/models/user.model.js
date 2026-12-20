const mongoose = require('mongoose');
const { settingsFor } = require('../utils/userSettings');

// Settings (#12). Stored only once the user changes one; a missing value is
// read as its default by utils/userSettings.settingsFor (nothing migrated).
const settingsSchema = new mongoose.Schema(
    {
        defaultCategory: { type: String, default: undefined },
        notifications: {
            type: new mongoose.Schema(
                {
                    groupExpenses: { type: Boolean, default: undefined },
                    settlements: { type: Boolean, default: undefined },
                    lendBorrow: { type: Boolean, default: undefined },
                    groupMembers: { type: Boolean, default: undefined },
                },
                { _id: false },
            ),
            default: undefined,
        },
    },
    { _id: false },
);

const userSchema = new mongoose.Schema(
    {
        firstName: {
            // Enforced by signup/profile validation rather than the schema, so
            // saving older accounts that lack it (e.g. during password reset) never fails.
            type: String,
        },
        lastName: {
            type: String,
        },
        email: {
            type: String,
            required: [true, 'Email is Required'],
            unique: true,
            lowercase: true,
            trim: true,
        },
        phone: {
            type: String,
            require: [true, 'Phone is Required'],
            unique: true,
        },
        gender: {
            type: String,
            enum: {
                values: ['male', 'female', 'other', 'Other', 'Others'],
                message: '{VALUE} is Required',
            },
        },
        dob: {
            type: Date,
            require: [true, 'Age is required'],
        },
        profile: {
            type: String,
            default: 'https://cdn.vectorstock.com/i/2000v/51/87/student-avatar-user-profile-icon-vector-47025187.avif',
        },
        password: {
            type: String,
            required: [true, 'Password is Required'],
            select: false,
        },
        resetOtp: {
            type: String,
            default: null,
            select: false,
        },
        resetOtpExpiry: {
            type: Date,
            default: null,
            select: false,
        },
        resetOtpAttempts: {
            type: Number,
            default: 0,
            select: false,
        },
        // Bumped to invalidate every JWT issued before (e.g. after a password reset).
        tokenVersion: {
            type: Number,
            default: 0,
        },
        settings: {
            type: settingsSchema,
            default: undefined,
        },
        // Email change (#12): the new address waits here until the code sent to it is entered.
        pendingEmail: {
            type: String,
            default: null,
            select: false,
        },
        emailOtp: {
            type: String,
            default: null,
            select: false,
        },
        emailOtpExpiry: {
            type: Date,
            default: null,
            select: false,
        },
        emailOtpAttempts: {
            type: Number,
            default: 0,
            select: false,
        },
        income: {
            type: Number,
            default: 0,
            min: 0,
        },
        occupation: {
            type: String,
            default: 'Not Assigned',
        },
    },
    { timestamps: true },
);

// Never serialise secrets, even if a query explicitly selected them.
const SENSITIVE_FIELDS = [
    'password',
    'resetOtp',
    'resetOtpExpiry',
    'resetOtpAttempts',
    'tokenVersion',
    '__v',
    'pendingEmail',
    'emailOtp',
    'emailOtpExpiry',
    'emailOtpAttempts',
];
const stripSensitive = (doc, ret) => {
    SENSITIVE_FIELDS.forEach((field) => delete ret[field]);
    // Clients always get every setting, with defaults filled in.
    ret.settings = settingsFor(ret);
    return ret;
};
userSchema.set('toJSON', { transform: stripSensitive });
userSchema.set('toObject', { transform: stripSensitive });

userSchema.index({ firstName: 1 });
userSchema.index({ lastName: 1 });

const User = new mongoose.model('User', userSchema);

module.exports = User;
