// Expense lists by month (#9) and the cheap "has anything changed?" stamp.
//
// The month a row belongs to follows the client's rule exactly
// (client/src/helpers/formatters.js toDateInput), so loading one month from
// the server shows the same rows the client used to pick out of the full list:
// - a string starting with "YYYY-MM-DD" → its first 10 characters;
// - a BSON Date reaches the client as an ISO string, so → its UTC day;
// - any other value → that moment's day in IST, and a missing or invalid
//   date → today in IST.
// Real data (read-only count, 2026-12-17) has only "YYYY-MM-DD" strings; the
// other cases are kept for safety.
const { todayIST } = require('./dates');

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const YMD_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

// "YYYY-MM" → { key, from, to } with `to` the next month ("2026-12" → "2027-01"),
// or null for anything else.
const parseMonth = (value) => {
    const m = typeof value === 'string' && MONTH_RE.exec(value);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
    return { key: value, from: value, to: next };
};

// "YYYY-MM-DD" of a stored date, as the client reads it.
const clientDayOf = (value, now = new Date()) => {
    if (!value) return todayIST(now);
    if (typeof value === 'string' && YMD_PREFIX_RE.test(value)) return value.slice(0, 10);
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? todayIST(now) : todayIST(d);
};

const clientMonthOf = (value, now = new Date()) => clientDayOf(value, now).slice(0, 7);

// Mongo condition on `date` for one month: "YYYY-MM-DD…" strings by range,
// plus every row whose date isn't such a string (checked afterwards with
// clientMonthOf). Both branches can use the list indexes.
const monthDateQuery = (month) => ({
    $or: [
        { date: { $gte: month.from, $lt: month.to } },
        { date: { $not: YMD_PREFIX_RE } },
    ],
});

const inMonth = (row, month, now = new Date()) => clientMonthOf(row.date, now) === month.key;

// "<rows>:<latest updatedAt>" over all of a list's rows, deleted ones included.
const formatStamp = (agg) => {
    if (!agg) return '0:';
    const latest = agg.latest instanceof Date && !Number.isNaN(agg.latest.getTime()) ? agg.latest.toISOString() : '';
    return `${agg.n || 0}:${latest}`;
};

module.exports = { parseMonth, clientDayOf, clientMonthOf, monthDateQuery, inMonth, formatStamp };
