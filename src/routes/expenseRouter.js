const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/expense');
const userAuth = require('../middlewares/userAuth.middleware');
const Expense = require('../models/expense.model');
const SplitExpense = require('../models/splitExpense.model');
const { isAllowedImageDataUri } = require('../utils/apiValidation');
const { assertGroupMember, isGroupMember, isValidId } = require('../utils/groupAccess');
const { isOwnUpload, uploadLegacyDataUri } = require('../utils/uploads');
const logEvent = require('../utils/logger');
const { notifyGroupMembers, notifyPersonal, fullName } = require('../utils/notificationHelper');
const User = require('../models/user.model');
const {
    PartyError,
    partyFromInput,
    sameParty,
    resolvePayer,
    resolveType,
    resolveSettlementTo,
    enrichGroupExpenses,
    canModifyExpense,
    idStr,
} = require('../utils/expenseParties');
const { MoneyError, parseRupeesToPaise, splitEqually, toPaise, fromPaise } = require('../utils/money');
const { todayIST, checkExpenseDate } = require('../utils/dates');
const { parseMonth, monthDateQuery, inMonth, formatStamp } = require('../utils/expenseMonth');
const { withTransaction } = require('../utils/db');
const mongoose = require('mongoose');
const LendBorrow = require('../models/lendBorrow.model');
const { LendBorrowError, settlementSides, settlementNote } = require('../utils/lendBorrow');

const expenseRouter = express.Router();

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// ─── Helper: build splitUsers array from request body or group members ──────────
// Each item in the returned array is { userId?, dummyId?, name? }.
// Every real user must be a current group member and every dummy must belong to
// the group; duplicates are removed.
const buildSplitUsers = (splitwith, group) => {
    if (!Array.isArray(splitwith) || splitwith.length === 0) {
        // Default: split across all real + dummy members of the group
        const realUsers = group.members.map((id) => ({ userId: id }));
        const dummyUsers = (group.dummyMembers || []).map((d) => ({
            dummyId: d._id,
            name: d.name,
        }));
        return [...realUsers, ...dummyUsers];
    }

    const seen = new Set();
    const result = [];
    for (const u of splitwith) {
        if (u && u.userId) {
            if (!isValidId(String(u.userId))) {
                throw new HttpError(400, 'Invalid user in split');
            }
            if (!isGroupMember(group, u.userId)) {
                throw new HttpError(400, 'Expenses can only be split with members of this group');
            }
            const key = `u:${u.userId}`;
            if (!seen.has(key)) {
                seen.add(key);
                result.push({ userId: String(u.userId) });
            }
        } else if (u && u.dummyId) {
            const dummy = (group.dummyMembers || []).find((d) => String(d._id) === String(u.dummyId));
            if (!dummy) {
                throw new HttpError(400, 'Invalid guest member in split');
            }
            const key = `d:${dummy._id}`;
            if (!seen.has(key)) {
                seen.add(key);
                result.push({ dummyId: dummy._id, name: dummy.name });
            }
        } else {
            throw new HttpError(400, 'Each split entry needs a userId or dummyId');
        }
    }
    return result;
};

// A new receipt is either the editor's own signed upload (#7) or, from old
// installed apps until #14, a raster image data URI uploaded here.
const resolveReceiptImage = async (receiptImage, userId) => {
    if (receiptImage === undefined || receiptImage === null || receiptImage === '') return '';
    if (typeof receiptImage !== 'string') {
        throw new HttpError(400, 'Invalid receipt image');
    }
    if (isAllowedImageDataUri(receiptImage)) {
        return uploadLegacyDataUri(receiptImage, 'receipt', userId);
    }
    if (isOwnUpload(receiptImage, 'receipt', userId)) {
        return receiptImage;
    }
    throw new HttpError(400, 'Receipt must be an image uploaded from the app');
};

const sendError = (res, error) => {
    if (
        error instanceof HttpError ||
        error instanceof PartyError ||
        error instanceof MoneyError ||
        error instanceof LendBorrowError
    ) {
        return res.status(error.status).json({ message: error.message });
    }
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
        return res.status(400).json({ message: error.message });
    }
    console.error('Expense route error:', error?.message);
    return res.status(500).json({ message: 'Something went wrong, please try again' });
};

// ─── Helper: build SplitExpense data from splitUsers and amount ──────────────────
// Equal split in whole paise that always adds up to the amount. The leftover
// paise (fewer than the number of people) go to the payer first, then to the
// others in list order. Entries keep the order of splitUsers.
const buildSplitData = (expenseId, splitUsers, amountPaise, payer) => {
    const isPayer = (u) =>
        payer &&
        ((u.userId && payer.user && String(u.userId) === String(payer.user)) ||
            (u.dummyId && payer.dummyId && String(u.dummyId) === String(payer.dummyId)));
    const payerIndex = splitUsers.findIndex(isPayer);
    const order = splitUsers.map((_, i) => i);
    if (payerIndex > 0) {
        order.splice(payerIndex, 1);
        order.unshift(payerIndex);
    }
    const parts = splitEqually(amountPaise, splitUsers.length);
    const paiseByIndex = new Array(splitUsers.length);
    order.forEach((idx, k) => {
        paiseByIndex[idx] = parts[k];
    });

    return {
        expenseId,
        splitBetween: splitUsers.map((u) => ({
            user: u.userId || null,
            dummyId: u.dummyId || null,
        })),
        splits: splitUsers.map((u, i) => ({
            user: u.userId || null,
            dummyId: u.dummyId || null,
            name: u.name || null,
            splittedAmount: fromPaise(paiseByIndex[i]),
            paise: paiseByIndex[i],
        })),
    };
};

// The date of an expense: today in IST when none is sent; otherwise a real
// date from the 1st of last month up to 90 days ahead.
const resolveExpenseDate = (date) => {
    if (date === undefined || date === null || date === '') return todayIST();
    const problem = checkExpenseDate(date);
    if (problem) throw new HttpError(400, problem);
    return date;
};

// ─── Helpers for responses and notifications ────────────────────────────────────

// Loads one group expense in exactly the shape GET /getAllExpense returns,
// so the client can insert it without refetching.
const loadEnrichedGroupExpense = async (expenseId, group) => {
    const rawRow = await Expense.findById(expenseId).lean();
    if (!rawRow) return null;
    rawRow.__rawRefs = { createdBy: rawRow.createdBy, createdFor: rawRow.createdFor };
    const row = await Expense.populate(rawRow, [
        { path: 'createdFor', select: 'firstName lastName email' },
        { path: 'createdBy', select: 'firstName lastName email' },
    ]);
    const split = await SplitExpense.findOne({ expenseId, isDeleted: false })
        .lean()
        .populate('splits.user', 'firstName lastName email')
        .populate('splitBetween.user', 'firstName lastName email');
    const [enriched] = await enrichGroupExpenses([{ ...row, splitInfo: split || null }], group);
    return enriched;
};

// Display name of a stored/resolved party (member or guest).
const partyName = async (party, group) => {
    if (!party) return 'Someone';
    if (party.dummyId) {
        const guest = (group.dummyMembers || []).find((d) => String(d._id) === String(party.dummyId));
        return guest?.name || party.name || 'A guest';
    }
    const user = party.user ? await User.findById(party.user).select('firstName lastName').lean() : null;
    return user ? fullName(user) : 'A former member';
};

// When the recorder and the payer are different people and one of them edits
// or deletes the record, the other one gets a personal notification.
const counterpartNotice = async ({ expense, group, actor, verb, payer, isSettlement }) => {
    const recorderId = idStr(expense.createdBy);
    const payerUserId = idStr(payer.user);
    const actorId = String(actor._id);
    const actorName = fullName(actor);
    const what = isSettlement ? 'settlement' : `expense "${expense.description}"`;
    const amount = `₹${expense.amount}`;

    // Recorder acted on someone else's expense → tell the payer.
    if (actorId === recorderId && payerUserId && payerUserId !== actorId) {
        const payerName = await partyName(payer, group);
        return {
            userId: payerUserId,
            title: `Your ${isSettlement ? 'settlement' : 'expense'} was ${verb} in ${group.groupName}`,
            message: `${payerName}'s ${what} (${amount}) was ${verb} by ${actorName}`,
        };
    }
    // Payer acted on a record someone else added → tell the recorder.
    if (actorId === payerUserId && recorderId && recorderId !== actorId) {
        return {
            userId: recorderId,
            title: `A ${isSettlement ? 'settlement' : 'expense'} you added was ${verb} in ${group.groupName}`,
            message: `${actorName} ${verb} their ${what} (${amount}) that you added`,
        };
    }
    return null;
};

const settlementNames = async (fromParty, toParty, group, moved = false) => ({
    fromName: await partyName(fromParty, group),
    toName: await partyName(toParty, group),
    moved,
});

// "Move to Lend & Borrow" (#5): the two sides of the record that a settlement
// "payer pays receiver" becomes (receiver lent to payer), with current names.
const settlementRecordSides = async (payer, receiver, group) => {
    const ids = [payer?.user, receiver?.user].filter(Boolean).map(String);
    const users = ids.length
        ? await User.find({ _id: { $in: ids } })
              .select('firstName lastName')
              .lean()
        : [];
    const names = new Map(users.map((u) => [String(u._id), fullName(u)]));
    return settlementSides(payer, receiver, group, names);
};

// ─── ADD EXPENSE / SETTLEMENT ────────────────────────────────────────────────────
// Body: amount, description, category, date, receiptImage,
//   paidBy: { userId } | { dummyId }   (older clients send createdBy = payer id)
//   splitwith: [{ userId } | { dummyId }]        (expenses)
//   type: 'settlement', settlementTo: { userId } | { dummyId }   (settlements)
const addExpenseHandler = async (req, res) => {
    try {
        const loggedInUser = req.user;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please Login' });
        }

        const {
            amount,
            description,
            category,
            createdBy,
            date,
            receiptImage,
            splitwith = [],
            paidBy,
            settlementTo,
        } = req.body || {};
        const type = req.body?.type === 'settlement' ? 'settlement' : 'expense';
        const moveToLendBorrow = type === 'settlement' && req.body?.moveToLendBorrow === true;
        const { groupId } = req.params;

        const amountPaise = parseRupeesToPaise(amount);
        const numericAmount = fromPaise(amountPaise);
        const expenseDate = resolveExpenseDate(date);

        const note = typeof description === 'string' ? description.trim() : '';
        if (type === 'expense' && !note) {
            return res.status(400).json({ message: 'Description is Required' });
        }

        let group = null;
        if (groupId) {
            const access = await assertGroupMember(groupId, loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            group = access.group;
        }

        if (type === 'settlement' && !group) {
            return res.status(400).json({ message: 'A settlement must belong to a group' });
        }

        // Who paid. Personal expenses: always the caller. Group: a current
        // member or guest; older clients send the payer's user id as createdBy.
        let payer = { user: loggedInUser._id, dummyId: null, name: null };
        if (group) {
            const payerInput = paidBy || (createdBy ? { userId: createdBy } : { userId: String(loggedInUser._id) });
            payer = partyFromInput(group, payerInput, type === 'settlement' ? 'Payer' : 'Paid by');
        }

        let receiver = null;
        let splitUsers = null;
        if (type === 'settlement') {
            receiver = partyFromInput(group, settlementTo, 'Receiver');
            if (sameParty(payer, receiver)) {
                return res.status(400).json({ message: 'Payer and receiver must be different people' });
            }
            splitUsers = [
                receiver.user ? { userId: String(receiver.user) } : { dummyId: receiver.dummyId, name: receiver.name },
            ];
        } else if (group) {
            splitUsers = buildSplitUsers(splitwith, group);
            if (splitUsers.length === 0) {
                return res.status(400).json({ message: 'Expense must be split with at least one member' });
            }
        }

        const expenseData = {
            amount: numericAmount,
            amountPaise,
            description: note || 'Settlement',
            category:
                type === 'settlement'
                    ? 'settlement'
                    : typeof category === 'string' && category.trim()
                      ? category.trim()
                      : 'other',
            createdBy: loggedInUser._id,
            createdFor: payer.user || null,
            date: expenseDate,
            groupId: group ? group._id : null,
            isPersonal: !group,
            receiptImage: type === 'settlement' ? '' : await resolveReceiptImage(receiptImage, loggedInUser._id),
        };
        if (group) {
            expenseData.type = type;
            expenseData.paidBy = payer;
            if (receiver) expenseData.settlementTo = receiver;
        }

        // Settlement moved to Lend & Borrow: the record is built (and checked)
        // before anything is written.
        let lendBorrowData = null;
        if (moveToLendBorrow) {
            const sides = await settlementRecordSides(payer, receiver, group);
            expenseData.lendBorrowId = new mongoose.Types.ObjectId();
            lendBorrowData = {
                _id: expenseData.lendBorrowId,
                ...sides,
                amountPaise,
                amount: numericAmount,
                date: expenseDate,
                note: settlementNote(group.groupName, note),
                createdBy: loggedInUser._id,
            };
        }

        // The expense, its split and a moved settlement's Lend & Borrow
        // record are saved together or not at all.
        const newExpense = await withTransaction(async (session) => {
            const [created] = await Expense.create([expenseData], { session });
            if (group) {
                await SplitExpense.create([buildSplitData(created._id, splitUsers, amountPaise, payer)], { session });
            }
            if (lendBorrowData) {
                await LendBorrow.create(
                    [
                        {
                            ...lendBorrowData,
                            source: { kind: 'settlement', groupId: group._id, expenseId: created._id },
                        },
                    ],
                    { session },
                );
            }
            return created;
        });

        await logEvent({
            action: !group
                ? 'PERSONAL_EXPENSE_ADDED'
                : type === 'settlement'
                  ? 'GROUP_SETTLEMENT_ADDED'
                  : 'GROUP_EXPENSE_ADDED',
            description: !group ? 'Personal expense added successfully' : `Group ${type} added successfully`,
            performedBy: loggedInUser._id,
            targetUser: payer.user || null,
            group: group ? group._id : null,
            expense: newExpense._id,
            meta: {
                amount: numericAmount,
                category: expenseData.category,
                type,
                paidBy: payer,
                settlementTo: receiver,
                splitsBetween: splitUsers || [],
                lendBorrowId: expenseData.lendBorrowId || null,
            },
        });

        if (!group) {
            return res.status(200).json({ message: 'Expense Added successfully', expense: newExpense });
        }

        const payerIsSender = payer.user && String(payer.user) === String(loggedInUser._id);
        await notifyGroupMembers({
            groupId: group._id,
            senderId: loggedInUser._id,
            action: 'ADDED',
            expense: newExpense,
            payerName: payerIsSender ? null : await partyName(payer, group),
            settlement: type === 'settlement' ? await settlementNames(payer, receiver, group, moveToLendBorrow) : null,
        });

        const enriched = await loadEnrichedGroupExpense(newExpense._id, group);
        res.status(200).json({
            message: type === 'settlement' ? 'Settlement recorded successfully' : 'Expense Added successfully',
            expense: enriched,
        });
    } catch (error) {
        return sendError(res, error);
    }
};

// ─── GET ALL EXPENSES ─────────────────────────────────────────────────────────────
const getAllExpenseHandler = async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { groupId } = req.params;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please Login' });
        }

        // ?month=YYYY-MM (#9): only that month's rows, plus totalCount (all
        // live rows of the list). Without it: the whole list, as old apps expect.
        let month = null;
        if (req.query.month !== undefined) {
            month = parseMonth(req.query.month);
            if (!month) {
                return res.status(400).json({ message: 'Month must be YYYY-MM' });
            }
        }

        let expenses;
        let group = null;
        let baseQuery;
        let stampMatch;
        if (groupId) {
            const access = await assertGroupMember(groupId, loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            group = access.group;
            baseQuery = { groupId: group._id, isPersonal: false, isDeleted: false };
            stampMatch = { groupId: group._id };
        } else {
            // Personal expenses belong to their creator only (createdFor was
            // client-controlled in the past, so it is not trusted here).
            baseQuery = { createdBy: loggedInUser._id, isPersonal: true, isDeleted: false };
            stampMatch = { createdBy: loggedInUser._id, isPersonal: true };
        }

        // The stamp is read before the rows: a change made in between shows up
        // as a new stamp at the client's next check, never as a missed one.
        const stamp = month ? await listStamp(stampMatch) : null;

        const listQuery = month ? { ...baseQuery, ...monthDateQuery(month) } : baseQuery;
        const [rawRows, totalCount] = await Promise.all([
            Expense.find(listQuery).sort({ createdAt: -1 }).lean(),
            month ? Expense.countDocuments(baseQuery) : null,
        ]);
        const raw = month ? rawRows.filter((e) => inMonth(e, month)) : rawRows;
        const monthFields = month ? { month: month.key, totalCount, stamp } : {};

        if (group) {
            raw.forEach((e) => {
                e.__rawRefs = { createdBy: e.createdBy, createdFor: e.createdFor };
            });
        }
        expenses = await Expense.populate(raw, [
            { path: 'createdFor', select: 'firstName lastName email' },
            { path: 'createdBy', select: 'firstName lastName email' },
        ]);

        if (!expenses || expenses.length === 0) {
            return res.status(200).json({ message: 'No expenses found', expense: [], ...monthFields });
        }

        const expenseIds = expenses.map((e) => e._id);

        const splitExpenses = await SplitExpense.find({
            expenseId: { $in: expenseIds },
            isDeleted: false,
        })
            .lean()
            .populate('splits.user', 'firstName lastName email')
            .populate('splitBetween.user', 'firstName lastName email');

        const splitMap = {};
        splitExpenses.forEach((se) => {
            if (se && se.expenseId) {
                splitMap[se.expenseId.toString()] = se;
            }
        });

        let enrichedExpenses = expenses.map((exp) => ({
            ...exp,
            splitInfo: exp._id ? splitMap[exp._id.toString()] || null : null,
        }));

        // Group rows also carry paidBy / type / settlementTo / addedBy,
        // resolved for legacy documents that predate these fields.
        if (group) {
            enrichedExpenses = await enrichGroupExpenses(enrichedExpenses, group);
        }

        res.status(200).json({ message: 'Success!', expense: enrichedExpenses, ...monthFields });
    } catch (error) {
        return sendError(res, error);
    }
};

// Loads an expense the caller may modify (edit/delete). Returns
// { expense, group } or sends the error response and returns null.
const loadModifiableExpense = async (req, res, verb) => {
    const { expenseId } = req.params;
    if (!isValidId(expenseId)) {
        res.status(400).json({ message: 'Invalid expense ID' });
        return null;
    }

    const expense = await Expense.findOne({ _id: expenseId, isDeleted: false });
    if (!expense) {
        res.status(404).json({ message: verb === 'delete' ? 'No expense found to delete' : 'No expense found' });
        return null;
    }

    const me = req.user._id;

    // Personal expenses: only their owner.
    if (!expense.groupId) {
        if (String(expense.createdBy) !== String(me)) {
            res.status(403).json({ message: `You are not allowed to ${verb} this expense` });
            return null;
        }
        return { expense, group: null };
    }

    // Group expenses: caller must be a member of a live group, and be the
    // recorder or the payer (owner only when neither is still in the group).
    const access = await assertGroupMember(String(expense.groupId), me);
    if (!access.group) {
        res.status(access.status).json({ message: access.message });
        return null;
    }
    const permission = canModifyExpense(expense, access.group, me);
    if (!permission.allowed) {
        res.status(403).json({ message: `Only the person who added or paid this can ${verb} it` });
        return null;
    }
    return { expense, group: access.group };
};

// ─── EDIT EXPENSE / SETTLEMENT ────────────────────────────────────────────────────
expenseRouter.patch(
    '/edit/:expenseId',
    userAuth,
    validate({ params: schema.expenseParams, body: schema.editBody }),
    async (req, res) => {
        try {
            const loggedInUser = req.user;
            if (!loggedInUser || !loggedInUser._id) {
                return res.status(401).json({ message: 'You are not Authorized, Please login again' });
            }

            const loaded = await loadModifiableExpense(req, res, 'edit');
            if (!loaded) return;
            const { expense, group } = loaded;
            const { expenseId } = req.params;
            const { description, category, date, receiptImage, splitwith, paidBy, settlementTo, moveToLendBorrow } =
                req.body || {};

            // Resolve the current state (legacy docs have no paidBy/type stored).
            const currentSplit = group ? await SplitExpense.findOne({ expenseId, isDeleted: false }).lean() : null;
            const type = group ? resolveType(expense, currentSplit) : 'expense';
            const previousPayer = group ? resolvePayer(expense, group) : null;

            // Validate everything before writing.
            let newPayer = previousPayer;
            if (group && paidBy) {
                newPayer = partyFromInput(group, paidBy, type === 'settlement' ? 'Payer' : 'Paid by');
            }

            let newReceiver = null;
            let splitUsers = null;
            if (type === 'settlement') {
                newReceiver = settlementTo
                    ? partyFromInput(group, settlementTo, 'Receiver')
                    : resolveSettlementTo(expense, currentSplit);
                if (!newReceiver || sameParty(newPayer, newReceiver)) {
                    return res.status(400).json({ message: 'Payer and receiver must be different people' });
                }
                if (settlementTo) {
                    splitUsers = [
                        newReceiver.user
                            ? { userId: String(newReceiver.user) }
                            : { dummyId: newReceiver.dummyId, name: newReceiver.name },
                    ];
                }
            } else if (group && Array.isArray(splitwith) && splitwith.length > 0) {
                // The split is rebuilt only when the client sends one, so existing
                // custom splits are not wiped.
                splitUsers = buildSplitUsers(splitwith, group);
            }

            if (description !== undefined) {
                const text = typeof description === 'string' ? description.trim() : '';
                if (!text && type === 'expense') {
                    return res.status(400).json({ message: 'Description is Required' });
                }
                expense.description = text || 'Settlement';
            }
            if (type === 'expense' && category !== undefined && typeof category === 'string' && category.trim()) {
                expense.category = category.trim();
            }
            // The date is checked only when it changes, so an older expense can
            // still be edited without touching its date.
            // (Some older records store a full timestamp, so only the day is compared.)
            if (
                date !== undefined &&
                date !== null &&
                date !== '' &&
                date !== String(expense.date || '').slice(0, 10)
            ) {
                expense.date = resolveExpenseDate(date);
            }

            if (type === 'expense' && receiptImage !== undefined && receiptImage !== expense.receiptImage) {
                expense.receiptImage = await resolveReceiptImage(receiptImage, req.user._id);
            }

            // "Move to Lend & Borrow" (#5): keep the linked record in step with the
            // settlement, or create/remove it when the box is turned on/off.
            let linkedRecord = null;
            let wantLinked = false;
            let linkedSides = null;
            if (type === 'settlement') {
                linkedRecord = expense.lendBorrowId
                    ? await LendBorrow.findOne({ _id: expense.lendBorrowId, isDeleted: false })
                    : null;
                wantLinked = typeof moveToLendBorrow === 'boolean' ? moveToLendBorrow : !!linkedRecord;
                if (wantLinked) linkedSides = await settlementRecordSides(newPayer, newReceiver, group);
            }

            // Store the explicit fields from now on (also upgrades legacy docs).
            if (group) {
                expense.type = type;
                expense.paidBy = newPayer;
                expense.createdFor = newPayer.user || null;
                if (type === 'settlement') {
                    expense.settlementTo = newReceiver;
                    expense.category = 'settlement';
                }
            }

            // PRICE LOCK: Amount cannot be changed after creation!
            // The expense and its split are saved together or not at all. A
            // rebuilt split uses the stored paise (older records: their rupee
            // amount in paise); if the split doc is missing, one is created.
            let newLinked = null;
            if (wantLinked && !linkedRecord) {
                const totalPaise = Number.isSafeInteger(expense.amountPaise)
                    ? expense.amountPaise
                    : toPaise(expense.amount);
                expense.lendBorrowId = new mongoose.Types.ObjectId();
                newLinked = {
                    _id: expense.lendBorrowId,
                    ...linkedSides,
                    amountPaise: totalPaise,
                    amount: fromPaise(totalPaise),
                    date: String(expense.date || '').slice(0, 10) || todayIST(),
                    note: settlementNote(group.groupName, expense.description),
                    createdBy: loggedInUser._id,
                    source: { kind: 'settlement', groupId: group._id, expenseId: expense._id },
                };
            } else if (wantLinked && linkedRecord) {
                linkedRecord.from = linkedSides.from;
                linkedRecord.to = linkedSides.to;
                linkedRecord.date = String(expense.date || '').slice(0, 10) || linkedRecord.date;
                linkedRecord.note = settlementNote(group.groupName, expense.description);
                linkedRecord.updatedBy = loggedInUser._id;
            } else if (!wantLinked && linkedRecord) {
                linkedRecord.isDeleted = true;
                linkedRecord.updatedBy = loggedInUser._id;
                expense.lendBorrowId = undefined;
            }

            await withTransaction(async (session) => {
                await expense.save({ session });
                if (newLinked) await LendBorrow.create([newLinked], { session });
                if (linkedRecord) await linkedRecord.save({ session });
                if (splitUsers) {
                    const totalPaise = Number.isSafeInteger(expense.amountPaise)
                        ? expense.amountPaise
                        : toPaise(expense.amount);
                    const data = buildSplitData(expense._id, splitUsers, totalPaise, newPayer);
                    const updated = await SplitExpense.findOneAndUpdate({ expenseId, isDeleted: false }, data, {
                        new: true,
                        session,
                    });
                    if (!updated) await SplitExpense.create([data], { session });
                }
            });

            await logEvent({
                action: type === 'settlement' ? 'SETTLEMENT_UPDATED' : 'EXPENSE_UPDATED',
                description: type === 'settlement' ? 'Settlement updated successfully' : 'Expense updated successfully',
                performedBy: loggedInUser._id,
                group: group ? group._id : null,
                expense: expense._id,
                meta: { amount: expense.amount, category: expense.category, paidBy: newPayer, previousPayer },
            });

            if (!group) {
                return res.status(200).json({ message: 'Expense edited successfully', updatedExpense: expense });
            }

            const isSettlement = type === 'settlement';
            const payerIsSender = newPayer.user && String(newPayer.user) === String(loggedInUser._id);
            await notifyGroupMembers({
                groupId: group._id,
                senderId: loggedInUser._id,
                action: 'UPDATED',
                expense,
                payerName: isSettlement || payerIsSender ? null : await partyName(newPayer, group),
                settlement: isSettlement ? await settlementNames(newPayer, newReceiver, group, wantLinked) : null,
                counterpart: await counterpartNotice({
                    expense,
                    group,
                    actor: loggedInUser,
                    verb: 'edited',
                    payer: newPayer,
                    isSettlement,
                }),
            });

            // If the payer was changed, the previous payer (a real member other
            // than the editor and other than the new payer) is told as well.
            const prevPayerId = idStr(previousPayer?.user);
            if (
                prevPayerId &&
                prevPayerId !== String(loggedInUser._id) &&
                prevPayerId !== idStr(newPayer.user) &&
                isGroupMember(group, prevPayerId)
            ) {
                const newPayerName = await partyName(newPayer, group);
                await notifyPersonal({
                    recipient: prevPayerId,
                    sender: loggedInUser._id,
                    groupId: group._id,
                    expenseId: expense._id,
                    action: 'UPDATED',
                    title: `Payer changed in ${group.groupName}`,
                    message: `${fullName(loggedInUser)} changed who paid for "${expense.description}" (₹${expense.amount}) from you to ${newPayerName}`,
                    amount: expense.amount,
                });
            }

            const enriched = await loadEnrichedGroupExpense(expense._id, group);
            res.status(200).json({
                message: isSettlement ? 'Settlement updated successfully' : 'Expense edited successfully',
                updatedExpense: enriched,
            });
        } catch (error) {
            return sendError(res, error);
        }
    },
);

// ─── DELETE EXPENSE / SETTLEMENT ──────────────────────────────────────────────────
expenseRouter.delete('/delete/:expenseId', userAuth, validate({ params: schema.expenseParams }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please login again' });
        }

        const loaded = await loadModifiableExpense(req, res, 'delete');
        if (!loaded) return;
        const { expense, group } = loaded;
        const { expenseId } = req.params;

        const currentSplit = group ? await SplitExpense.findOne({ expenseId, isDeleted: false }).lean() : null;
        const type = group ? resolveType(expense, currentSplit) : 'expense';
        const payer = group ? resolvePayer(expense, group) : null;
        const receiver = type === 'settlement' ? resolveSettlementTo(expense, currentSplit) : null;

        // The expense and its split are deleted together or not at all.
        expense.isDeleted = true;
        let splitExpense = null;
        await withTransaction(async (session) => {
            await expense.save({ session });
            if (expense.lendBorrowId) {
                await LendBorrow.updateOne(
                    { _id: expense.lendBorrowId, isDeleted: false },
                    { isDeleted: true, updatedBy: loggedInUser._id },
                    { session },
                );
            }
            if (!expense.isPersonal) {
                splitExpense = await SplitExpense.findOneAndUpdate(
                    { expenseId, isDeleted: false },
                    { isDeleted: true },
                    { new: true, session },
                )
                    .populate({ path: 'splitBetween.user', select: 'firstName lastName email', options: { session } })
                    .lean();
            }
        });

        await logEvent({
            action: type === 'settlement' ? 'SETTLEMENT_DELETED' : 'EXPENSE_DELETED',
            description: type === 'settlement' ? 'Settlement deleted successfully' : 'Expense deleted successfully',
            performedBy: loggedInUser._id,
            targetUser: payer?.user || null,
            expense: expenseId,
            meta: {
                isPersonal: expense.isPersonal,
                splitsBetween: splitExpense
                    ? splitExpense.splitBetween.map((s) => (s.user ? s.user.email : `dummy:${s.dummyId}`))
                    : [],
            },
        });

        if (group) {
            const isSettlement = type === 'settlement';
            const payerIsSender = payer.user && String(payer.user) === String(loggedInUser._id);
            await notifyGroupMembers({
                groupId: group._id,
                senderId: loggedInUser._id,
                action: 'DELETED',
                expense,
                payerName: isSettlement || payerIsSender ? null : await partyName(payer, group),
                settlement: isSettlement && receiver ? await settlementNames(payer, receiver, group) : null,
                counterpart: await counterpartNotice({
                    expense,
                    group,
                    actor: loggedInUser,
                    verb: 'deleted',
                    payer,
                    isSettlement,
                }),
            });
        }

        res.status(200).json({ message: 'Expense deleted successfully', expenseId });
    } catch (error) {
        return sendError(res, error);
    }
});

expenseRouter.post('/add', userAuth, validate({ body: schema.addBody }), addExpenseHandler);
expenseRouter.post(
    '/add/:groupId',
    userAuth,
    validate({ body: schema.addBody, params: schema.optionalGroupParams }),
    addExpenseHandler,
);
expenseRouter.get('/getAllExpense', userAuth, validate({ query: schema.listQuery }), getAllExpenseHandler);
expenseRouter.get(
    '/getAllExpense/:groupId',
    userAuth,
    validate({ query: schema.listQuery, params: schema.optionalGroupParams }),
    getAllExpenseHandler,
);

// ─── CHANGE STAMP (#9) ───────────────────────────────────────────────────────────
// "<rows>:<latest updatedAt>" over all rows of the list, deleted ones included:
// any add, edit or (soft) delete changes it. The client polls this instead of
// the whole list and reloads only when it changed.
const listStamp = async (match) => {
    const [agg] = await Expense.aggregate([
        { $match: match },
        { $group: { _id: null, n: { $sum: 1 }, latest: { $max: '$updatedAt' } } },
    ]);
    return formatStamp(agg);
};

const stampHandler = async (req, res) => {
    try {
        const { groupId } = req.params;
        let match;
        if (groupId) {
            const access = await assertGroupMember(groupId, req.user._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            match = { groupId: access.group._id };
        } else {
            match = { createdBy: req.user._id, isPersonal: true };
        }
        res.status(200).json({ stamp: await listStamp(match) });
    } catch (error) {
        return sendError(res, error);
    }
};
expenseRouter.get('/stamp', userAuth, stampHandler);
expenseRouter.get('/stamp/:groupId', userAuth, validate({ params: schema.optionalGroupParams }), stampHandler);

module.exports = expenseRouter;
