// Password-reset code email. Kept as its own module (tests replace it), but the
// sending itself is done by utils/mailer.js.
const sendResetOtp = async (email, otp) => {
    await require('./mailer').sendMail({
        to: email,
        subject: 'Hisabify Password Reset OTP',
        html: `
            <h2>Password Reset OTP</h2>
            <p>Your OTP is:</p>
            <h1>${String(otp).replace(/\D/g, '')}</h1>
            <p>This OTP will expire in 15 minutes.</p>
        `,
    });
    console.log('OTP Email Sent');
};

module.exports = sendResetOtp;
