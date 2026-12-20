// Shared zod pieces for request validation (#14).
//
// Rule for every route schema: the schema checks the *shape* of the request
// (types, lengths, formats) that the handler would otherwise check before any
// database or password step. Rules that need the database (membership, owner,
// balances, "amount is locked") and checks that today run after a password or
// DB step stay in the handlers, so replies keep their status codes and order.
// Unknown fields are dropped (z.object strips them), so a handler never sees a
// field it doesn't expect.
const { z } = require('zod');

const TYPE_WORDS = {
    string: 'text',
    number: 'a number',
    boolean: 'true or false',
    object: 'an object',
    array: 'a list',
    date: 'a date',
};

const label = (path) => (path.length ? path.join('.') : 'Request');

// Plain-English messages for issues that have no message of their own.
z.setErrorMap((issue, ctx) => {
    const name = label(issue.path);
    switch (issue.code) {
        case z.ZodIssueCode.invalid_type:
            if (issue.received === 'undefined') return { message: `${name} is required` };
            return { message: `${name} must be ${TYPE_WORDS[issue.expected] || issue.expected}` };
        case z.ZodIssueCode.invalid_union:
        case z.ZodIssueCode.invalid_union_discriminator:
            return { message: `${name} has the wrong type` };
        case z.ZodIssueCode.too_big:
            if (issue.type === 'string') return { message: `${name} can be at most ${issue.maximum} characters` };
            if (issue.type === 'array') return { message: `${name} can have at most ${issue.maximum} items` };
            return { message: `${name} is too big` };
        case z.ZodIssueCode.unrecognized_keys:
            return { message: `Unknown field: ${issue.keys.join(', ')}` };
        default:
            return { message: ctx.defaultError };
    }
});

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// A Mongo id in a URL or body. The message is the one the route used before.
const objectId = (message) =>
    z.string({ invalid_type_error: message, required_error: message }).regex(OBJECT_ID_RE, message);

// Optional text, also accepting null (old clients send null for "none").
const optText = (max) => z.string().max(max).nullable().optional();

// Text or a number (amounts, phone numbers and codes typed into number
// inputs by old clients). The value is passed on as it was sent.
const textOrNumber = (max) => z.union([z.string().max(max), z.number().finite()]);

// A person in a group: { userId } (member) or { dummyId } (guest). `user` is
// accepted as another name for userId (old clients). The handler checks that
// the person is in the group and gives its own message.
const ID_TEXT = z.string().max(64).nullable().optional();
const party = z.object({ userId: ID_TEXT, user: ID_TEXT, dummyId: ID_TEXT });

// ?month=YYYY-MM, optional; '' means none.
const optMonth = (message) =>
    z
        .string({ invalid_type_error: message })
        .refine((v) => v === '' || MONTH_RE.test(v), message)
        .optional();

// A field checked by one test with one message, whatever was sent (also
// missing or of the wrong type). Used where a route's old messages must stay.
const rule = (message, test) =>
    z.any().superRefine((value, ctx) => {
        if (!test(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    });

// An empty object: for routes that take no input in that part.
const none = z.object({});

module.exports = { z, rule, objectId, optText, textOrNumber, party, optMonth, none, OBJECT_ID_RE, MONTH_RE };
