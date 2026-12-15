// Validates security-critical environment variables at startup.
// In production a weak or missing JWT secret is a hard failure; locally it only warns.

const isProduction = process.env.NODE_ENV === 'production';
const MIN_SECRET_LENGTH = 32;

const checkEnv = () => {
    const problems = [];

    const secret = process.env.JWT_SECRET;
    if (!secret) {
        problems.push('JWT_SECRET is not set');
    } else if (secret.length < MIN_SECRET_LENGTH) {
        problems.push(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters (currently ${secret.length})`);
    }

    if (!process.env.MONGO_URI) {
        problems.push('MONGO_URI is not set');
    }

    if (problems.length === 0) return;

    const message = `Environment configuration problem:\n - ${problems.join('\n - ')}`;
    if (isProduction) {
        throw new Error(message);
    }
    console.warn(`[env] WARNING (ignored outside production): ${message}`);
};

module.exports = { checkEnv, isProduction };
