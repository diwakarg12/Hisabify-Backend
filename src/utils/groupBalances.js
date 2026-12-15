const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const { resolvePayer, partyKey } = require('./expenseParties');

// All-time net balance per party in a group (member "u:<id>" or guest "d:<id>").
// Positive = the group owes them; negative = they owe the group.
// Settlements are stored as a one-person split, so the same formula
// (paid − share) covers expenses and settlements alike.
const computeGroupNet = async (group) => {
    const expenses = await Expense.find({ groupId: group._id, isPersonal: false, isDeleted: false })
        .select('amount paidBy createdBy createdFor type description')
        .lean();
    const splits = await SplitExpense.find({ expenseId: { $in: expenses.map((e) => e._id) }, isDeleted: false })
        .select('expenseId splits')
        .lean();
    const splitByExpense = new Map(splits.map((s) => [String(s.expenseId), s]));

    const net = new Map();
    const add = (key, amount) => {
        if (!key) return;
        net.set(key, (net.get(key) || 0) + amount);
    };

    for (const exp of expenses) {
        const split = splitByExpense.get(String(exp._id));
        // Rows without a split are skipped (same rule as the client), rather
        // than crediting the payer with no matching debts.
        if (!split?.splits?.length) continue;
        add(partyKey(resolvePayer(exp, group)), Number(exp.amount) || 0);
        for (const s of split.splits) {
            add(partyKey({ user: s.user, dummyId: s.dummyId }), -(Number(s.splittedAmount) || 0));
        }
    }
    return net;
};

const roundRupees = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

const netFor = async (group, key) => roundRupees((await computeGroupNet(group)).get(key) || 0);

module.exports = { computeGroupNet, netFor, roundRupees };
