const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const { resolvePayer, resolveType, partyKey } = require('./expenseParties');
const { toPaise } = require('./money');

// Loads every live group expense and its split for the given groups with
// exactly two queries, however many groups there are.
// groups: lean or hydrated groups with _id, members, dummyMembers, createdBy.
// Returns Map<groupId, { group, rows: [{ exp, split }] }>; split may be null.
const loadGroupLedgers = async (groups) => {
    const ledgers = new Map();
    for (const g of groups) ledgers.set(String(g._id), { group: g, rows: [] });
    if (ledgers.size === 0) return ledgers;

    const expenses = await Expense.find({
        groupId: { $in: groups.map((g) => g._id) },
        isPersonal: false,
        isDeleted: false,
    })
        .select('groupId amount amountPaise paidBy createdBy createdFor type description date createdAt')
        .lean();
    const splits = expenses.length
        ? await SplitExpense.find({ expenseId: { $in: expenses.map((e) => e._id) }, isDeleted: false })
              .select('expenseId splits.user splits.dummyId splits.name splits.splittedAmount splits.paise')
              .lean()
        : [];
    // If an expense has more than one live split doc, the last one wins
    // (same rule the balance code has always used).
    const splitByExpense = new Map(splits.map((s) => [String(s.expenseId), s]));

    for (const exp of expenses) {
        const ledger = ledgers.get(String(exp.groupId));
        if (ledger) ledger.rows.push({ exp, split: splitByExpense.get(String(exp._id)) || null });
    }
    return ledgers;
};

// A row saved since #4 carries whole paise on the expense and on every split
// entry; such a row is summed exactly. Older rows are summed as rupee floats,
// exactly as before #4, so their balances do not change.
const isExactRow = (exp, split) =>
    Number.isSafeInteger(exp.amountPaise) && split.splits.every((s) => Number.isSafeInteger(s.paise));

// Per-party sums kept in two parts: exact paise (new rows) and rupee floats
// (old rows). rupees() = old float sum + exact paise / 100 (the pre-#4 number
// for old rows); paise() = toPaise(old float sum) + exact paise.
const makeTally = () => {
    const exact = new Map();
    const legacy = new Map();
    return {
        add(key, { paise = 0, rupees = 0 }) {
            if (paise) exact.set(key, (exact.get(key) || 0) + paise);
            if (rupees) legacy.set(key, (legacy.get(key) || 0) + rupees);
            if (!exact.has(key) && !legacy.has(key)) legacy.set(key, 0);
        },
        keys: () => new Set([...exact.keys(), ...legacy.keys()]),
        rupeesMap() {
            const out = new Map();
            for (const k of this.keys()) out.set(k, (legacy.get(k) || 0) + (exact.get(k) || 0) / 100);
            return out;
        },
        paiseMap() {
            const out = new Map();
            for (const k of this.keys()) out.set(k, toPaise(legacy.get(k) || 0) + (exact.get(k) || 0));
            return out;
        },
    };
};

// All-time net balance per party ("u:<id>" member, "d:<id>" guest).
// net: rupees (same numbers as before #4 for old rows); netPaise: whole paise.
// Positive = the group owes them; negative = they owe the group.
// Settlements are stored as a one-person split, so the same formula
// (paid − share) covers expenses and settlements alike.
// droppedRupees: money on rows whose payer or split had no usable id.
const computeNetsFromLedger = (ledger) => {
    const tally = makeTally();
    let droppedRupees = 0;
    const add = (key, part) => {
        if (!key) {
            droppedRupees += part.rupees || (part.paise || 0) / 100;
            return;
        }
        tally.add(key, part);
    };

    for (const { exp, split } of ledger?.rows || []) {
        // Rows without a split are skipped rather than crediting the payer
        // with no matching debts.
        if (!split?.splits?.length) continue;
        const exact = isExactRow(exp, split);
        const payerKey = partyKey(resolvePayer(exp, ledger.group));
        add(payerKey, exact ? { paise: exp.amountPaise } : { rupees: Number(exp.amount) || 0 });
        for (const s of split.splits) {
            const key = partyKey({ user: s.user, dummyId: s.dummyId });
            add(key, exact ? { paise: -s.paise } : { rupees: -(Number(s.splittedAmount) || 0) });
        }
    }
    return { net: tally.rupeesMap(), netPaise: tally.paiseMap(), droppedRupees };
};

// Month a row belongs to, as "YYYY-MM". The stored date is a "YYYY-MM-DD"
// string, so a prefix compare needs no timezone. Rows with no date use the
// month they were created in.
const monthOf = (exp) => {
    if (typeof exp.date === 'string' && /^\d{4}-\d{2}/.test(exp.date)) return exp.date.slice(0, 7);
    if (exp.date instanceof Date && !Number.isNaN(exp.date.getTime())) return exp.date.toISOString().slice(0, 7);
    if (exp.createdAt) return new Date(exp.createdAt).toISOString().slice(0, 7);
    return null;
};

// Spending in one month, or in all months when monthKey is null
// (settlements excluded, rows without splits skipped).
// Returns rupees: totalSpend, and per party what they paid and their share.
// New rows are added in whole paise, old rows as before.
const computeMonthStats = (ledger, monthKey) => {
    const paid = makeTally();
    const share = makeTally();
    let totalFloat = 0;
    let totalPaise = 0;

    for (const { exp, split } of ledger?.rows || []) {
        if (!split?.splits?.length) continue;
        if (monthKey && monthOf(exp) !== monthKey) continue;
        if (resolveType(exp, split) === 'settlement') continue;
        const exact = isExactRow(exp, split);
        if (exact) totalPaise += exp.amountPaise;
        else totalFloat += Number(exp.amount) || 0;
        const payerKey = partyKey(resolvePayer(exp, ledger.group));
        if (payerKey) paid.add(payerKey, exact ? { paise: exp.amountPaise } : { rupees: Number(exp.amount) || 0 });
        for (const s of split.splits) {
            const key = partyKey({ user: s.user, dummyId: s.dummyId });
            if (key) share.add(key, exact ? { paise: s.paise } : { rupees: Number(s.splittedAmount) || 0 });
        }
    }
    return { totalSpend: totalFloat + totalPaise / 100, paid: paid.rupeesMap(), share: share.rupeesMap() };
};

// Name hints for parties that are no longer in the group (removed guests):
// the name stored on split entries or on paidBy.
const nameHintsFromLedger = (ledger) => {
    const hints = new Map();
    for (const { exp, split } of ledger?.rows || []) {
        const p = exp.paidBy;
        if (p?.dummyId && p.name) hints.set(`d:${p.dummyId}`, p.name);
        for (const s of split?.splits || []) {
            if (s.dummyId && s.name) hints.set(`d:${s.dummyId}`, s.name);
        }
    }
    return hints;
};

const computeGroupNet = async (group) =>
    computeNetsFromLedger((await loadGroupLedgers([group])).get(String(group._id))).net;

const roundRupees = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

const netFor = async (group, key) => roundRupees((await computeGroupNet(group)).get(key) || 0);

module.exports = {
    loadGroupLedgers,
    computeNetsFromLedger,
    computeMonthStats,
    nameHintsFromLedger,
    monthOf,
    computeGroupNet,
    netFor,
    roundRupees,
};
