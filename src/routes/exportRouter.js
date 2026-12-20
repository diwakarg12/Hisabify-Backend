const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const userAuth = require('../middlewares/userAuth.middleware');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const LendBorrow = require('../models/lendBorrow.model');
const Group = require('../models/group.model');
const { assertGroupMember } = require('../utils/groupAccess');
const { parseMonth, clientDayOf } = require('../utils/expenseMonth');
const { toPaise } = require('../utils/money');
const { resolvePayer, resolveType, resolveSettlementTo, presentParty, loadUsers } = require('../utils/expenseParties');
const { isLegacyLendBorrow, parseLegacy, viewFor } = require('../utils/lendBorrow');

// Export (#12): read-only rows for a period, turned into CSV or a printable
// page by the client. Old rows are read as they are, the same as the lists.

const MAX_MONTHS = 24;
const MAX_ROWS = 5000;

const exportLimiter = rateLimit({
    name: 'export',
    windowMs: 10 * 60 * 1000,
    max: 10,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many exports. Please wait a few minutes and try again.',
});

class ExportError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const idStr = (v) => (v ? String(v._id || v) : null);
const paiseOf = (doc) => (Number.isSafeInteger(doc.amountPaise) ? doc.amountPaise : toPaise(Number(doc.amount) || 0));
const monthsBetween = (a, b) =>
    (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7)) + 1;

// { from, to } (inclusive "YYYY-MM"), or ExportError.
const readRange = (query) => {
    const from = parseMonth(query.from);
    const to = parseMonth(query.to);
    if (!from || !to) throw new ExportError(400, 'from and to must look like YYYY-MM');
    if (from.key > to.key) throw new ExportError(400, '"From" must not be after "To"');
    if (monthsBetween(from.key, to.key) > MAX_MONTHS) {
        throw new ExportError(400, `Choose at most ${MAX_MONTHS} months`);
    }
    return { from: from.key, toNext: to.to };
};

// Rows whose date string is in range, plus rows with an unusual date (checked
// afterwards with the same rule the lists use).
const dateQuery = (range) => ({
    $or: [{ date: { $gte: range.from, $lt: range.toNext } }, { date: { $not: /^\d{4}-\d{2}-\d{2}/ } }],
});
const inRange = (date, range) => {
    const day = clientDayOf(date);
    return day >= range.from && day < range.toNext;
};

const blank = {
    date: '',
    kind: '',
    group: '',
    description: '',
    category: '',
    amountPaise: 0,
    paidBy: '',
    paidTo: '',
    direction: '',
    counterparty: '',
    yourSharePaise: null,
    note: '',
};

const personalRows = async (me, range) => {
    const rows = await Expense.find({ createdBy: me, isPersonal: true, isDeleted: false, ...dateQuery(range) }).lean();
    return rows
        .filter((e) => inRange(e.date, range))
        .map((e) => {
            const date = clientDayOf(e.date);
            if (isLegacyLendBorrow(e)) {
                const { direction, name, note } = parseLegacy(e);
                return {
                    ...blank,
                    date,
                    kind: 'lendBorrow',
                    description: e.description || '',
                    amountPaise: paiseOf(e),
                    direction,
                    counterparty: name || '',
                    note: note || '',
                    createdAt: e.createdAt,
                };
            }
            const amountPaise = paiseOf(e);
            return {
                ...blank,
                date,
                kind: 'expense',
                description: e.description || '',
                category: e.category || '',
                amountPaise,
                paidBy: 'You',
                yourSharePaise: amountPaise,
                createdAt: e.createdAt,
            };
        });
};

const lendBorrowRows = async (me, range) => {
    // Both conditions have an $or, so they are combined with $and.
    const records = await LendBorrow.find({
        isDeleted: false,
        $and: [{ $or: [{ 'from.user': me }, { 'to.user': me }] }, dateQuery(range)],
    }).lean();
    const kept = records.filter((r) => inRange(r.date, range));
    const userIds = new Set();
    const groupIds = new Set();
    for (const r of kept) {
        for (const id of [r.from?.user, r.to?.user, r.createdBy]) if (id) userIds.add(idStr(id));
        if (r.source?.groupId) groupIds.add(idStr(r.source.groupId));
    }
    const [users, groups] = await Promise.all([
        loadUsers([...userIds]),
        groupIds.size
            ? Group.find({ _id: { $in: [...groupIds] } })
                  .select('groupName')
                  .lean()
            : [],
    ]);
    const groupNames = new Map(groups.map((g) => [String(g._id), g.groupName]));
    return kept
        .map((r) => ({ r, v: viewFor(r, me, users, groupNames) }))
        .filter(({ v }) => v)
        .map(({ r, v }) => {
            return {
                ...blank,
                date: clientDayOf(r.date),
                kind: 'lendBorrow',
                group: v.linked?.groupName || '',
                description:
                    v.direction === 'lent' ? `Lent to ${v.counterparty.name}` : `Borrowed from ${v.counterparty.name}`,
                amountPaise: v.amountPaise,
                direction: v.direction,
                counterparty: v.counterparty.name,
                note: v.note || '',
                createdAt: r.createdAt,
            };
        });
};

const groupRows = async (me, groups, range) => {
    if (!groups.length) return [];
    const byId = new Map(groups.map((g) => [String(g._id), g]));
    const expenses = (
        await Expense.find({
            groupId: { $in: groups.map((g) => g._id) },
            isPersonal: false,
            isDeleted: false,
            ...dateQuery(range),
        }).lean()
    ).filter((e) => inRange(e.date, range));
    const splits = expenses.length
        ? await SplitExpense.find({ expenseId: { $in: expenses.map((e) => e._id) }, isDeleted: false }).lean()
        : [];
    const splitByExpense = new Map(splits.map((s) => [String(s.expenseId), s]));

    const resolved = expenses.map((e) => {
        const group = byId.get(String(e.groupId));
        const split = splitByExpense.get(String(e._id)) || null;
        const type = resolveType(e, split);
        return {
            e,
            group,
            split,
            type,
            payer: resolvePayer(e, group),
            to: type === 'settlement' ? resolveSettlementTo(e, split) : null,
        };
    });
    const ids = [];
    resolved.forEach(({ payer, to }) => {
        if (payer?.user) ids.push(idStr(payer.user));
        if (to?.user) ids.push(idStr(to.user));
    });
    const users = await loadUsers(ids);
    const nameOf = (party, group) => {
        if (!party) return '';
        if (party.user && idStr(party.user) === String(me)) return 'You';
        return presentParty(party, group, users)?.name || '';
    };

    return resolved.map(({ e, group, split, type, payer, to }) => {
        const mine = (split?.splits || []).find((s) => idStr(s.user) === String(me));
        const share = mine
            ? Number.isSafeInteger(mine.paise)
                ? mine.paise
                : toPaise(Number(mine.splittedAmount) || 0)
            : 0;
        return {
            ...blank,
            date: clientDayOf(e.date),
            kind: type,
            group: group?.groupName || '',
            description: e.description || '',
            category: type === 'settlement' ? 'settlement' : e.category || '',
            amountPaise: paiseOf(e),
            paidBy: nameOf(payer, group),
            paidTo: type === 'settlement' ? nameOf(to, group) : '',
            yourSharePaise: type === 'settlement' ? null : share,
            createdAt: e.createdAt,
        };
    });
};

const exportRouter = express.Router();

exportRouter.get('/', userAuth, exportLimiter, validate({ query: schema.exportQuery }), async (req, res) => {
    try {
        const me = req.user._id;
        const range = readRange(req.query);
        const scope = String(req.query.scope || '');

        let rows = [];
        let title;
        if (scope === 'personal') {
            title = 'Personal';
            rows = [...(await personalRows(me, range)), ...(await lendBorrowRows(me, range))];
        } else if (scope === 'all') {
            title = 'Everything';
            const groups = await Group.find({ members: me, isDeleted: false }).lean();
            rows = [
                ...(await personalRows(me, range)),
                ...(await lendBorrowRows(me, range)),
                ...(await groupRows(me, groups, range)),
            ];
        } else if (scope.startsWith('group:')) {
            const access = await assertGroupMember(scope.slice(6), me);
            if (!access.group) return res.status(access.status).json({ message: access.message });
            title = access.group.groupName;
            rows = await groupRows(me, [access.group.toObject()], range);
        } else {
            throw new ExportError(400, 'scope must be personal, all or group:<id>');
        }

        if (rows.length > MAX_ROWS) {
            return res.status(413).json({ message: `Too many rows (${rows.length}). Please choose a shorter period.` });
        }
        rows.sort((a, b) => a.date.localeCompare(b.date) || new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

        res.status(200).json({
            message: 'Success!',
            title,
            scope,
            from: req.query.from,
            to: req.query.to,
            generatedFor: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim(),
            rows: rows.map(({ createdAt, ...r }) => r),
        });
    } catch (error) {
        if (error instanceof ExportError) return res.status(error.status).json({ message: error.message });
        console.error('Export failed:', error.message);
        res.status(500).json({ message: 'Export failed. Please try again.' });
    }
});

module.exports = exportRouter;
