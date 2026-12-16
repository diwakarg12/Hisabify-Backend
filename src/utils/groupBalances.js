const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const { resolvePayer, resolveType, partyKey } = require('./expenseParties');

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
        .select('groupId amount paidBy createdBy createdFor type description date createdAt')
        .lean();
    const splits = expenses.length
        ? await SplitExpense.find({ expenseId: { $in: expenses.map((e) => e._id) }, isDeleted: false })
            .select('expenseId splits.user splits.dummyId splits.name splits.splittedAmount')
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

// All-time net balance per party ("u:<id>" member, "d:<id>" guest), in rupees.
// Positive = the group owes them; negative = they owe the group.
// Settlements are stored as a one-person split, so the same formula
// (paid − share) covers expenses and settlements alike.
// droppedRupees: money on rows whose payer or split had no usable id.
const computeNetsFromLedger = (ledger) => {
    const net = new Map();
    let droppedRupees = 0;
    const add = (key, amount) => {
        if (!key) {
            droppedRupees += amount;
            return;
        }
        net.set(key, (net.get(key) || 0) + amount);
    };

    for (const { exp, split } of ledger?.rows || []) {
        // Rows without a split are skipped rather than crediting the payer
        // with no matching debts.
        if (!split?.splits?.length) continue;
        add(partyKey(resolvePayer(exp, ledger.group)), Number(exp.amount) || 0);
        for (const s of split.splits) {
            add(partyKey({ user: s.user, dummyId: s.dummyId }), -(Number(s.splittedAmount) || 0));
        }
    }
    return { net, droppedRupees };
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

// Spending in one month (settlements excluded, rows without splits skipped).
// Returns rupee floats: totalSpend, and per party what they paid and their share.
const computeMonthStats = (ledger, monthKey) => {
    const paid = new Map();
    const share = new Map();
    let totalSpend = 0;
    const add = (map, key, amount) => key && map.set(key, (map.get(key) || 0) + amount);

    for (const { exp, split } of ledger?.rows || []) {
        if (!split?.splits?.length) continue;
        if (monthOf(exp) !== monthKey) continue;
        if (resolveType(exp, split) === 'settlement') continue;
        const amount = Number(exp.amount) || 0;
        totalSpend += amount;
        add(paid, partyKey(resolvePayer(exp, ledger.group)), amount);
        for (const s of split.splits) {
            add(share, partyKey({ user: s.user, dummyId: s.dummyId }), Number(s.splittedAmount) || 0);
        }
    }
    return { totalSpend, paid, share };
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
