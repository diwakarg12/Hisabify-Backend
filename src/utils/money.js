// Money helpers for balance maths. Amounts are stored in rupees (floats) today;
// balance code converts to whole paise first so sums and comparisons are exact.

// Rounds half away from zero, so -0.005 becomes -1 paisa, like +0.005 becomes +1.
const toPaise = (rupees) => {
    const n = Number(rupees);
    if (!Number.isFinite(n) || n === 0) return 0;
    // toFixed(6) strips float noise such as 0.285 * 100 = 28.499999999999996.
    return Math.sign(n) * Math.round(Number((Math.abs(n) * 100).toFixed(6)));
};

const fromPaise = (paise) => (paise === 0 ? 0 : paise / 100);

module.exports = { toPaise, fromPaise };
