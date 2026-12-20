// Validates security-critical environment variables at startup (zod, #14).
// In production a weak or missing JWT secret is a hard failure; locally it only warns.
const { z } = require('zod');

const isProduction = process.env.NODE_ENV === 'production';
const MIN_SECRET_LENGTH = 32;

const envSchema = z.object({
    JWT_SECRET: z
        .string()
        .optional()
        .superRefine((secret, ctx) => {
            if (!secret) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'JWT_SECRET is not set' });
            } else if (secret.length < MIN_SECRET_LENGTH) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters (currently ${secret.length})`,
                });
            }
        }),
    MONGO_URI: z
        .string()
        .optional()
        .refine((uri) => !!uri, 'MONGO_URI is not set'),
});

// The list of problems (empty when the environment is fine).
const envProblems = (env = process.env) => {
    const result = envSchema.safeParse(env);
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

const checkEnv = (env = process.env, production = isProduction) => {
    const problems = envProblems(env);
    if (problems.length === 0) return;

    const message = `Environment configuration problem:\n - ${problems.join('\n - ')}`;
    if (production) {
        throw new Error(message);
    }
    console.warn(`[env] WARNING (ignored outside production): ${message}`);
};

module.exports = { checkEnv, envProblems, isProduction };
