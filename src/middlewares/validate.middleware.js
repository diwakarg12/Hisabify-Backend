// Request validation with zod (#14).
//
//   router.post('/x/:id', userAuth, validate({ params, body }), handler)
//
// The parts are checked in the order given. On success the parsed value
// replaces req.params / req.query / req.body (unknown fields dropped). On
// failure the reply is 400:
//   { message: <first problem>, code: 'VALIDATION_FAILED', fields: [{ in, path, message }] }
// On /api the envelope turns that into
//   { data: null, error: { code: 'VALIDATION_FAILED', message, details: { fields } } }.
require('../schemas/common'); // installs the plain-English error messages

const PARTS = new Set(['params', 'query', 'body']);
const MAX_FIELDS = 20;

const problems = (part, error) =>
    error.issues.slice(0, MAX_FIELDS).map((issue) => ({
        in: part,
        path: issue.path.join('.'),
        message: issue.message,
    }));

const validationReply = (fields) => ({
    message: fields[0]?.message || 'Invalid request',
    code: 'VALIDATION_FAILED',
    fields,
});

const validate = (schemas) => {
    for (const part of Object.keys(schemas)) {
        if (!PARTS.has(part)) throw new Error(`validate: unknown part "${part}"`);
    }
    return (req, res, next) => {
        for (const [part, schema] of Object.entries(schemas)) {
            const input = req[part] === undefined || req[part] === null ? {} : req[part];
            const result = schema.safeParse(input);
            if (!result.success) {
                return res.status(400).json(validationReply(problems(part, result.error)));
            }
            req[part] = result.data;
        }
        return next();
    };
};

// For checks a handler runs itself, after another step (e.g. the profile
// rules after the avatar check). Returns null, or the first problem's message.
const firstProblem = (schema, value) => {
    const result = schema.safeParse(value);
    return result.success ? null : result.error.issues[0]?.message || 'Invalid request';
};

module.exports = { validate, firstProblem, validationReply };
