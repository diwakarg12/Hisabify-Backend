const nodemailer = require('nodemailer');

// The one place that sends email (Gmail, settings from EMAIL_USER / EMAIL_PASS).
// Templates below call module.exports.sendMail, so a test can replace sendMail
// alone and catch every email.

const sendMail = async ({ to, subject, html }) => {
    const emailUser = process.env.EMAIL_USER?.trim();
    // Google App Passwords are shown with spaces; strip them if they were pasted that way.
    const emailPass = process.env.EMAIL_PASS ? process.env.EMAIL_PASS.replace(/\s+/g, '') : '';

    if (!emailUser || !emailPass) {
        throw new Error(
            'Email configuration error: EMAIL_USER or EMAIL_PASS is missing in server environment variables.',
        );
    }

    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: emailUser, pass: emailPass },
    });

    // Shown as "Hisabify" in the inbox; the address is still the Gmail account.
    await transporter.sendMail({ from: `Hisabify <${emailUser}>`, to, subject, html });
};

const escapeHtml = (s) =>
    String(s).replace(
        /[&<>"']/g,
        (c) =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            })[c],
    );

// "nikhil@example.com" → "n***@example.com"
const maskEmail = (email) => {
    const [local, domain] = String(email || '').split('@');
    if (!local || !domain) return '***';
    return `${local[0]}***@${domain}`;
};

const sendEmailChangeCode = (to, code) =>
    module.exports.sendMail({
        to,
        subject: 'Confirm your new Hisabify email',
        html: `
        <h2>Confirm your new email</h2>
        <p>Enter this code in Hisabify to use this address for your account:</p>
        <h1>${escapeHtml(code)}</h1>
        <p>The code expires in 15 minutes. If you didn't ask for this, you can ignore this email.</p>
    `,
    });

const sendEmailChangedNotice = (to, newEmail) =>
    module.exports.sendMail({
        to,
        subject: 'Your Hisabify email was changed',
        html: `
        <h2>Your email was changed</h2>
        <p>The email for your Hisabify account was changed to <b>${escapeHtml(maskEmail(newEmail))}</b>.</p>
        <p>If this wasn't you, reset your password from the new address or contact us.</p>
    `,
    });

module.exports = { sendMail, maskEmail, sendEmailChangeCode, sendEmailChangedNotice };
