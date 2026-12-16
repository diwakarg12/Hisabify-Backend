// Calendar dates for expenses are "YYYY-MM-DD" strings in India time (IST).
// client/src/helpers/formatters.js mirrors dateRange.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FUTURE_DAYS = 89; // up to 90 days counting today

const istFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

// Today's date in IST as "YYYY-MM-DD".
const todayIST = (now = new Date()) => istFormatter.format(now);

// True for a real calendar date such as 2024-02-29 (2024-02-30 is false).
const isValidDateString = (s) => {
    const m = typeof s === 'string' && DATE_RE.exec(s);
    if (!m) return false;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.toISOString().slice(0, 10) === s;
};

const addDays = (ymd, days) => {
    const [y, mo, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
};

// Allowed expense dates: from the 1st of last month up to today + 89 days.
const dateRangeIST = (now = new Date()) => {
    const today = todayIST(now);
    const [y, mo] = today.split('-').map(Number);
    const min = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 10);
    return { min, max: addDays(today, FUTURE_DAYS), today };
};

// null when the date is fine, else an error message.
const checkExpenseDate = (s, now = new Date()) => {
    if (!isValidDateString(s)) return 'Date must be a valid date (YYYY-MM-DD)';
    const { min, max } = dateRangeIST(now);
    if (s < min) return 'Date can be from the 1st of last month only';
    if (s > max) return 'Date can be at most 90 days ahead';
    return null;
};

module.exports = { todayIST, isValidDateString, dateRangeIST, checkExpenseDate, FUTURE_DAYS };
