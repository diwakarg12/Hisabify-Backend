// Money helpers. New records store whole paise (Expense.amountPaise,
// SplitExpense.splits[].paise) next to the rupee fields; old records only have
// rupee floats, which balance code converts to paise before comparing.
// client/src/helpers/money.js mirrors parseRupeesToPaise and splitEqually.

const MAX_AMOUNT_RUPEES = 10000000; // ₹1,00,00,000
const MAX_AMOUNT_PAISE = MAX_AMOUNT_RUPEES * 100;

// Rounds half away from zero, so -0.005 becomes -1 paisa, like +0.005 becomes +1.
const toPaise = (rupees) => {
    const n = Number(rupees);
    if (!Number.isFinite(n) || n === 0) return 0;
    // toFixed(6) strips float noise such as 0.285 * 100 = 28.499999999999996.
    return Math.sign(n) * Math.round(Number((Math.abs(n) * 100).toFixed(6)));
};

const fromPaise = (paise) => (paise === 0 ? 0 : paise / 100);

class MoneyError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
    }
}

const AMOUNT_MESSAGE = `Amount must be more than 0 and at most ${MAX_AMOUNT_RUPEES}, with up to 2 decimals`;

// A positive rupee amount with at most 2 decimals, as whole paise.
// The text form is parsed, so float noise can't change the value.
const parseRupeesToPaise = (value) => {
    let text;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new MoneyError(AMOUNT_MESSAGE);
        text = String(value);
    } else if (typeof value === 'string') {
        text = value.trim();
    } else {
        throw new MoneyError(AMOUNT_MESSAGE);
    }
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
    if (!m) throw new MoneyError(AMOUNT_MESSAGE);
    const paise = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
    if (!Number.isSafeInteger(paise) || paise <= 0 || paise > MAX_AMOUNT_PAISE) {
        throw new MoneyError(AMOUNT_MESSAGE);
    }
    return paise;
};

// Largest-remainder rounding: splits totalPaise by the (positive integer)
// weights so the parts always add up to the total. Leftover paise go to the
// largest remainders; ties go in list order.
const allocate = (totalPaise, weights) => {
    if (!Number.isSafeInteger(totalPaise) || totalPaise < 0) throw new Error('allocate: bad total');
    if (!weights.length || weights.some((w) => !Number.isSafeInteger(w) || w <= 0)) {
        throw new Error('allocate: bad weights');
    }
    const W = weights.reduce((a, b) => a + b, 0);
    const parts = weights.map((w) => Math.floor((totalPaise * w) / W));
    let left = totalPaise - parts.reduce((a, b) => a + b, 0);
    const order = weights
        .map((w, i) => ({ i, rem: (totalPaise * w) % W }))
        .sort((a, b) => b.rem - a.rem || a.i - b.i);
    for (let k = 0; left > 0; k += 1, left -= 1) parts[order[k].i] += 1;
    return parts;
};

// Equal split: everyone gets floor(total / n); the leftover paise go one each
// to the first entries (the payer is put first by the caller).
const splitEqually = (totalPaise, n) => allocate(totalPaise, new Array(n).fill(1));

module.exports = {
    MAX_AMOUNT_RUPEES,
    MAX_AMOUNT_PAISE,
    MoneyError,
    toPaise,
    fromPaise,
    parseRupeesToPaise,
    allocate,
    splitEqually,
};
