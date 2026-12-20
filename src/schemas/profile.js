const validator = require('validator');
const { z, rule, optText, textOrNumber } = require('./common');
const { dobProblem } = require('./auth');
const { isAllowedImageDataUri } = require('../utils/apiValidation');
const { CATEGORY_IDS, NOTIFICATION_KEYS } = require('../utils/userSettings');

// Old installed apps still send avatars as data URIs (until the server-side
// upload is removed), so the avatar field may be as large as the body limit.
const MAX_IMAGE_FIELD = 15 * 1024 * 1024;
const GENDERS = ['male', 'female', 'other'];

// PATCH /profile/update: only these fields are read; everything else is dropped.
const profileUpdateBody = z.object({
    firstName: z.string().max(200).optional(),
    lastName: optText(200),
    dob: z
        .union([z.string().max(64), z.number().finite()])
        .nullable()
        .optional(),
    gender: optText(20),
    occupation: optText(200),
    income: textOrNumber(64).nullable().optional(),
    profile: optText(MAX_IMAGE_FIELD),
});

const IMAGE_EXT = /\.(jpg|jpeg|png|gif|webp|avif|heic|heif|bmp|tif|tiff)$/i;
const isImageUrlOrDataUri = (str) =>
    typeof str === 'string' &&
    ((validator.isURL(str, { require_protocol: true }) && IMAGE_EXT.test(str)) || isAllowedImageDataUri(str));

const present = (v) => v !== undefined && v !== null && v !== '';

// The profile rules, run by the handler after its avatar check (same messages
// and order as before #14).
const profileRules = z.object({
    firstName: rule(
        'FirstName should be between 3 to 20 characters',
        (v) => v === undefined || validator.isLength(String(v).trim(), { min: 3, max: 20 }),
    ),
    lastName: rule(
        'LastName should be between 3 to 20 characters',
        (v) => !present(v) || validator.isLength(String(v).trim(), { min: 3, max: 20 }),
    ),
    income: rule('Income is not valid', (v) => !v || validator.isNumeric(String(v))),
    occupation: rule(
        'Occupation should be at most 50 characters',
        (v) => v === undefined || v === null || String(v).length <= 50,
    ),
    gender: rule('Invalid gender', (v) => !v || GENDERS.includes(String(v).toLowerCase())),
    profile: rule('Invalid profile URL or image', (v) => !v || isImageUrlOrDataUri(v)),
    dob: z.any().superRefine((value, ctx) => {
        if (!value) return;
        const problem = dobProblem(value);
        if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
});

// PATCH /profile/settings: the same checks and messages as before (#12);
// utils/userSettings.settingsUpdate then builds the update from the body.
const settingsBody = z
    .record(z.any(), { invalid_type_error: 'Settings must be an object' })
    .superRefine((body, ctx) => {
        const add = (message) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        let changes = 0;
        for (const key of Object.keys(body)) {
            if (key === 'defaultCategory') {
                const v = body.defaultCategory;
                if (v !== null && !CATEGORY_IDS.includes(v)) return add('Unknown category');
                changes += 1;
            } else if (key === 'notifications') {
                const notes = body.notifications;
                if (!notes || typeof notes !== 'object' || Array.isArray(notes))
                    return add('notifications must be an object');
                for (const nk of Object.keys(notes)) {
                    if (!NOTIFICATION_KEYS.includes(nk)) return add(`Unknown notification setting: ${nk}`);
                    if (typeof notes[nk] !== 'boolean') return add(`${nk} must be true or false`);
                    changes += 1;
                }
            } else {
                return add(`Unknown setting: ${key}`);
            }
        }
        if (!changes) add('Nothing to update');
    });

const currentPasswordBody = z.object({ currentPassword: optText(1000) });

const emailChangeStartBody = z.object({
    newEmail: optText(1000),
    currentPassword: optText(1000),
});

const emailChangeConfirmBody = z.object({ code: textOrNumber(20).nullable().optional() });

const updatePhoneBody = z.object({
    phone: textOrNumber(40).nullable().optional(),
    currentPassword: optText(1000),
});

module.exports = {
    profileUpdateBody,
    profileRules,
    settingsBody,
    currentPasswordBody,
    emailChangeStartBody,
    emailChangeConfirmBody,
    updatePhoneBody,
};
