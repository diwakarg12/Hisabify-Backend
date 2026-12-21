const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const validator = require('validator');
const userAuth = require('../middlewares/userAuth.middleware');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const LendBorrow = require('../models/lendBorrow.model');
const Expense = require('../models/expense.model');
const Group = require('../models/group.model');
const User = require('../models/user.model');
const { isValidId } = require('../utils/groupAccess');
const { MoneyError, parseRupeesToPaise, fromPaise, toPaise } = require('../utils/money');
const { todayIST, checkExpenseDate } = require('../utils/dates');
const { withTransaction } = require('../utils/db');
const logEvent = require('../utils/logger');
const { notifyLendBorrow, fullName } = require('../utils/notificationHelper');
const {
    LendBorrowError,
    LEGACY_CATEGORIES,
    LEGACY_PREFIX,
    isLegacyLendBorrow,
    parseLegacy,
    normalizePhone,
    phoneCandidates,
    cleanNote,
    cleanName,
    viewFor,
    legacyView,
    idStr,
} = require('../utils/lendBorrow');

// Lend & Borrow (#5). A record is shared by the two users on it (`from` gave
// money to `to`); a person without an account makes it private. Old records
// (personal Expenses) are listed as they are and converted when edited.
const lendBorrowRouter = express.Router();

const findPersonLimiter = rateLimit({
    name: 'lend-borrow-find-person',
    windowMs: 60 * 1000,
    max: 20,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many lookups. Please wait a minute.',
});

const sendError = (res, error) => {
    if (error instanceof LendBorrowError || error instanceof MoneyError) {
        return res.status(error.status).json({ message: error.message });
    }
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
        return res.status(400).json({ message: error.message });
    }
    console.error('Lend/borrow route error:', error?.message);
    return res.status(500).json({ message: 'Something went wrong, please try again' });
};

const fail = (status, message) => {
    throw new LendBorrowError(status, message);
};

const resolveDate = (date) => {
    if (date === undefined || date === null || date === '') return todayIST();
    const problem = checkExpenseDate(date);
    if (problem) fail(400, problem);
    return date;
};

const isParty = (rec, meId) => idStr(rec.from?.user) === String(meId) || idStr(rec.to?.user) === String(meId);

const otherSide = (rec, meId) => (idStr(rec.from?.user) === String(meId) ? 'to' : 'from');

// Current names of the users and groups the records mention.
const loadNames = async (records) => {
    const userIds = new Set();
    const groupIds = new Set();
    for (const r of records) {
        for (const id of [r.from?.user, r.to?.user, r.createdBy]) if (id) userIds.add(idStr(id));
        if (r.source?.groupId) groupIds.add(idStr(r.source.groupId));
    }
    const [users, groups] = await Promise.all([
        userIds.size
            ? User.find({ _id: { $in: [...userIds] } })
                  .select('firstName lastName profile')
                  .lean()
            : [],
        groupIds.size
            ? Group.find({ _id: { $in: [...groupIds] } })
                  .select('groupName')
                  .lean()
            : [],
    ]);
    return {
        users: new Map(users.map((u) => [String(u._id), u])),
        groups: new Map(groups.map((g) => [String(g._id), g.groupName])),
    };
};

const viewOne = async (rec, meId) => {
    const { users, groups } = await loadNames([rec]);
    return viewFor(rec, meId, users, groups);
};

// A counterparty from the request: { userId } (any account) or
// { name, phone? } (a person without an account). `phone` may also come with
// a userId: the number the caller typed to find that account.
const counterpartyFromInput = async (input, me) => {
    if (!input || typeof input !== 'object') fail(400, 'Choose who the money is with');
    const phone = normalizePhone(input.phone);
    if (input.userId) {
        if (!isValidId(String(input.userId))) fail(400, 'Invalid person');
        if (String(input.userId) === String(me._id)) fail(400, "You can't add a record with yourself");
        const user = await User.findById(input.userId).select('firstName lastName').lean();
        if (!user) fail(400, 'That account no longer exists');
        return { user: user._id, name: fullName(user), phone };
    }
    return { user: null, name: cleanName(input.name), phone };
};

const meParty = (me) => ({ user: me._id, name: fullName(me), phone: null });

// ─── LIST ────────────────────────────────────────────────────────────────────
lendBorrowRouter.get('/', userAuth, async (req, res) => {
    try {
        const me = req.user._id;
        const [records, legacyRows] = await Promise.all([
            LendBorrow.find({ isDeleted: false, $or: [{ 'from.user': me }, { 'to.user': me }] }).lean(),
            Expense.find({
                createdBy: me,
                isPersonal: true,
                isDeleted: false,
                $or: [{ category: { $in: LEGACY_CATEGORIES } }, { description: LEGACY_PREFIX }],
            }).lean(),
        ]);
        const { users, groups } = await loadNames(records);
        const views = [
            ...records.map((r) => viewFor(r, me, users, groups)).filter(Boolean),
            ...legacyRows.filter(isLegacyLendBorrow).map(legacyView),
        ].sort(
            (a, b) =>
                (b.date || '').localeCompare(a.date || '') || new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
        );
        res.status(200).json({ message: 'Success!', records: views });
    } catch (error) {
        return sendError(res, error);
    }
});

// ─── FIND AN ACCOUNT (exact phone or email) ──────────────────────────────────
// Only the name and id come back, never the account's email or phone.
lendBorrowRouter.get(
    '/find-person',
    userAuth,
    findPersonLimiter,
    validate({ query: schema.findPersonQuery }),
    async (req, res) => {
        try {
            const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
            const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
            let filter;
            if (email) {
                if (!validator.isEmail(email)) return res.status(200).json({ found: false });
                filter = { email };
            } else if (phone) {
                let candidates;
                try {
                    candidates = phoneCandidates(phone);
                } catch {
                    return res.status(200).json({ found: false });
                }
                if (!candidates.length) return res.status(200).json({ found: false });
                filter = { phone: { $in: candidates } };
            } else {
                return res.status(400).json({ message: 'Give a phone number or an email' });
            }
            const user = await User.findOne(filter).select('firstName lastName').lean();
            if (!user) return res.status(200).json({ found: false });
            if (String(user._id) === String(req.user._id)) return res.status(200).json({ found: false, self: true });
            res.status(200).json({ found: true, userId: String(user._id), name: fullName(user) });
        } catch (error) {
            return sendError(res, error);
        }
    },
);

// ─── ADD ─────────────────────────────────────────────────────────────────────
// Body: direction 'lent' | 'borrowed', counterparty { userId } | { name, phone? },
//   amount, date?, note?
lendBorrowRouter.post('/', userAuth, validate({ body: schema.lendBorrowAddBody }), async (req, res) => {
    try {
        const me = req.user;
        const { direction, counterparty, amount, date, note } = req.body || {};
        if (direction !== 'lent' && direction !== 'borrowed') fail(400, 'Choose whether you lent or borrowed');
        const amountPaise = parseRupeesToPaise(amount);
        const other = await counterpartyFromInput(counterparty, me);
        const mine = meParty(me);
        const rec = await LendBorrow.create({
            from: direction === 'lent' ? mine : other,
            to: direction === 'lent' ? other : mine,
            amountPaise,
            amount: fromPaise(amountPaise),
            date: resolveDate(date),
            note: cleanNote(note),
            createdBy: me._id,
        });

        await logEvent({
            action: 'LEND_BORROW_ADDED',
            description: 'Lend/borrow record added',
            performedBy: me._id,
            targetUser: other.user || null,
            meta: { lendBorrowId: rec._id, amount: rec.amount, direction, shared: !!other.user },
        });
        if (other.user) {
            await notifyLendBorrow({ record: rec, actor: me, recipientId: other.user, action: 'ADDED' });
        }
        res.status(200).json({ message: 'Record saved', record: await viewOne(rec.toObject(), me._id) });
    } catch (error) {
        return sendError(res, error);
    }
});

// Applies an edit body to a (new or loaded) LendBorrow doc, from `me`'s side.
// Returns what changed, for the notification.
const applyEdit = async (doc, body, me, { wasPrivate }) => {
    const { direction, date, note, counterparty } = body || {};
    const meId = String(me._id);
    const myDirection = idStr(doc.from?.user) === meId ? 'lent' : 'borrowed';
    const changes = { previousDirectionOfOther: null, linkedTo: null };

    if (counterparty !== undefined && counterparty !== null) {
        if (!wasPrivate) fail(400, "The person on a shared record can't be changed");
        const side = otherSide(doc, meId);
        const next = await counterpartyFromInput(counterparty, me);
        doc[side] = next;
        if (next.user) changes.linkedTo = next.user;
    }

    if (direction !== undefined && direction !== myDirection) {
        if (direction !== 'lent' && direction !== 'borrowed') fail(400, 'Choose whether you lent or borrowed');
        const { from, to } = doc.toObject ? doc.toObject() : doc;
        doc.from = to;
        doc.to = from;
        changes.previousDirectionOfOther = myDirection === 'lent' ? 'borrowed' : 'lent';
    }

    // The date is checked only when it changes (older records may be outside the range).
    if (date !== undefined && date !== null && date !== '' && date !== String(doc.date || '').slice(0, 10)) {
        doc.date = resolveDate(date);
    }
    if (note !== undefined) doc.note = cleanNote(note);
    doc.updatedBy = me._id;
    return changes;
};

// Loads what :id points to for `me`: { record } or { legacy } (an old Expense
// row of mine). Anything else is 404, so ids of other people's records don't
// reveal that they exist.
const loadTarget = async (id, me) => {
    if (!isValidId(id)) fail(400, 'Invalid record');
    const record = await LendBorrow.findOne({ _id: id, isDeleted: false });
    if (record && isParty(record, me._id)) return { record };
    if (!record) {
        const exp = await Expense.findOne({ _id: id, createdBy: me._id, isPersonal: true, isDeleted: false });
        if (exp && isLegacyLendBorrow(exp)) return { legacy: exp };
    }
    fail(404, 'Record not found');
};

const linkedMessage = async (record) => {
    const g = await Group.findById(record.source.groupId).select('groupName').lean();
    return `This came from a settlement in ${g?.groupName || 'a group'}. Edit or delete the settlement there.`;
};

// ─── EDIT (and convert an old record) ────────────────────────────────────────
// Amount is locked. Shared: direction, date, note. Private: also the person
// (name/phone, or link to an account, which shares the record).
lendBorrowRouter.patch(
    '/:id',
    userAuth,
    validate({ params: schema.lendBorrowParams, body: schema.lendBorrowEditBody }),
    async (req, res) => {
        try {
            const me = req.user;
            const { record, legacy } = await loadTarget(req.params.id, me);

            if (legacy) {
                const parsed = parseLegacy(legacy);
                const other = { user: null, name: parsed.name, phone: null };
                const mine = meParty(me);
                const amountPaise = Number.isSafeInteger(legacy.amountPaise)
                    ? legacy.amountPaise
                    : toPaise(legacy.amount);
                const doc = new LendBorrow({
                    from: parsed.direction === 'lent' ? mine : other,
                    to: parsed.direction === 'lent' ? other : mine,
                    amountPaise,
                    amount: fromPaise(amountPaise),
                    date: String(legacy.date || todayIST()).slice(0, 10),
                    note: parsed.note.slice(0, 200),
                    createdBy: me._id,
                    legacyExpenseId: legacy._id,
                    createdAt: legacy.createdAt,
                });
                const changes = await applyEdit(doc, req.body, me, { wasPrivate: true });
                legacy.isDeleted = true;
                await withTransaction(async (session) => {
                    await doc.save({ session });
                    await legacy.save({ session });
                });
                await logEvent({
                    action: 'LEND_BORROW_CONVERTED',
                    description: 'Old lend/borrow record converted on edit',
                    performedBy: me._id,
                    expense: legacy._id,
                    meta: { lendBorrowId: doc._id, amount: doc.amount },
                });
                if (changes.linkedTo) {
                    await notifyLendBorrow({
                        record: doc,
                        actor: me,
                        recipientId: changes.linkedTo,
                        action: 'ADDED',
                        shared: true,
                    });
                }
                return res.status(200).json({
                    message: 'Record updated',
                    record: await viewOne(doc.toObject(), me._id),
                    replacedId: String(legacy._id),
                });
            }

            if (record.source) return res.status(409).json({ message: await linkedMessage(record) });

            const side = otherSide(record, me._id);
            const wasPrivate = !record[side]?.user;
            const changes = await applyEdit(record, req.body, me, { wasPrivate });
            await record.save();

            await logEvent({
                action: 'LEND_BORROW_UPDATED',
                description: 'Lend/borrow record updated',
                performedBy: me._id,
                meta: { lendBorrowId: record._id, amount: record.amount },
            });
            const otherId = record[otherSide(record, me._id)]?.user;
            if (otherId) {
                await notifyLendBorrow(
                    wasPrivate
                        ? { record, actor: me, recipientId: otherId, action: 'ADDED', shared: true }
                        : {
                              record,
                              actor: me,
                              recipientId: otherId,
                              action: 'UPDATED',
                              previousDirection: changes.previousDirectionOfOther,
                          },
                );
            }
            res.status(200).json({ message: 'Record updated', record: await viewOne(record.toObject(), me._id) });
        } catch (error) {
            return sendError(res, error);
        }
    },
);

// ─── DELETE ──────────────────────────────────────────────────────────────────
lendBorrowRouter.delete('/:id', userAuth, validate({ params: schema.lendBorrowParams }), async (req, res) => {
    try {
        const me = req.user;
        const { record, legacy } = await loadTarget(req.params.id, me);
        if (legacy) {
            legacy.isDeleted = true;
            await legacy.save();
            await logEvent({
                action: 'LEND_BORROW_DELETED',
                description: 'Old lend/borrow record deleted',
                performedBy: me._id,
                expense: legacy._id,
                meta: { amount: legacy.amount, legacy: true },
            });
            return res.status(200).json({ message: 'Record deleted', id: String(legacy._id) });
        }
        if (record.source) return res.status(409).json({ message: await linkedMessage(record) });

        record.isDeleted = true;
        record.updatedBy = me._id;
        await record.save();
        await logEvent({
            action: 'LEND_BORROW_DELETED',
            description: 'Lend/borrow record deleted',
            performedBy: me._id,
            meta: { lendBorrowId: record._id, amount: record.amount },
        });
        const otherId = record[otherSide(record, me._id)]?.user;
        if (otherId) await notifyLendBorrow({ record, actor: me, recipientId: otherId, action: 'DELETED' });
        res.status(200).json({ message: 'Record deleted', id: String(record._id) });
    } catch (error) {
        return sendError(res, error);
    }
});

module.exports = lendBorrowRouter;
