const validator = require('validator');
const { z, rule, optText, textOrNumber } = require('./common');

const STRONG_PASSWORD_MESSAGE =
    'Password must be at least 8 characters long and contain uppercase, lowercase, numbers, and special characters.';
const GENDERS = ['male', 'female', 'other'];

const isText = (v) => typeof v === 'string';
const isTextOrNumber = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const nameRule = (message) => rule(message, (v) => isText(v) && validator.isLength(v.trim(), { min: 3, max: 20 }));

// Date of birth: a real date, not in the future, age 16 to 80.
const dobProblem = (dob) => {
    const date = dob instanceof Date ? dob : new Date(dob);
    if (Number.isNaN(date.getTime())) return 'Invalid Date of Birth. Must be a valid Date object.';
    const today = new Date();
    if (date > today) return 'Date of Birth cannot be in the future.';
    const age = (today - date) / (1000 * 60 * 60 * 24 * 365.25);
    if (age < 16 || age > 80) return 'You must be between 16 and 80 years old.';
    return null;
};

const phoneSuperRefine = (value, ctx) => {
    const phone = isTextOrNumber(value) ? String(value).trim() : '';
    const add = (message) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (!phone) return add('Phone number is required');
    if (!phone.startsWith('+'))
        return add('Please include country code (+91) before phone number (e.g. +919876543210)');
    if (!validator.isMobilePhone(phone, 'any'))
        return add(
            'Invalid phone number format. Please enter a valid mobile number with country code (e.g. +919876543210)',
        );
};

// Keys are in the order the checks ran before, so the first message is the same.
const signupBody = z.object({
    firstName: nameRule('First name must be between 3 and 20 characters long'),
    lastName: nameRule('Last name must be between 3 and 20 characters long'),
    email: rule(
        'Please enter a valid email address (e.g. name@example.com)',
        (v) => isText(v) && v.trim().length <= 254 && validator.isEmail(v.trim()),
    ),
    phone: z.any().superRefine(phoneSuperRefine),
    gender: rule(
        'Invalid gender selected. Please select Male, Female, or Other',
        (v) => isText(v) && GENDERS.includes(v.toLowerCase()),
    ),
    password: rule(STRONG_PASSWORD_MESSAGE, (v) => isText(v) && v.length <= 1000 && validator.isStrongPassword(v)),
    dob: z.any().superRefine((value, ctx) => {
        if (value === undefined || value === null || value === '') return;
        if (!isTextOrNumber(value)) {
            return ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Invalid Date of Birth. Must be a valid Date object.',
            });
        }
        const problem = dobProblem(value);
        if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
});

const loginBody = z.object({
    email: z.any().superRefine((value, ctx) => {
        const input = isTextOrNumber(value) ? String(value).trim() : '';
        const add = (message) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        if (!input) return add('Email or phone number is required');
        if (input.length > 254 || (!validator.isEmail(input) && !validator.isMobilePhone(input, 'any'))) {
            return add('Please enter a valid email address or phone number with country code (e.g. +919876543210)');
        }
    }),
    password: rule(
        'Password is required',
        (v) => isTextOrNumber(v) && String(v).length > 0 && String(v).length <= 1000,
    ),
});

const validEmailBody = z.object({
    email: rule(
        'Please enter a valid email address',
        (v) => isText(v) && !!v.trim() && v.trim().length <= 254 && validator.isEmail(v.trim()),
    ),
});

// The handler gives "All fields are required" and the password message itself.
const verifyResetOtpBody = z.object({
    email: optText(254),
    otp: textOrNumber(20).nullable().optional(),
    newPassword: optText(1000),
});

module.exports = { signupBody, loginBody, validEmailBody, verifyResetOtpBody, STRONG_PASSWORD_MESSAGE, dobProblem };
