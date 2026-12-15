const mongoose = require('mongoose');
const express = require('express');
const userAuth = require('../middlewares/userAuth.middleware');
const Expense = require('../models/expense.model');
const Group = require('../models/group.model');
const SplitExpense = require('../models/splitExpense.model');
const { isAllowedImageDataUri } = require('../utils/apiValidation');
const { assertGroupMember, isGroupMember, isValidId } = require('../utils/groupAccess');
const cloudinary = require('../config/cloudinary');
const logEvent = require('../utils/logger');
const { notifyGroupMembers } = require('../utils/notificationHelper');

const expenseRouter = express.Router();

const MAX_AMOUNT = 10000000;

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
        const realUsers = group.members.map(id => ({ userId: id }));
        const dummyUsers = (group.dummyMembers || []).map(d => ({
            dummyId: d._id,
            name: d.name
        }));
        return [...realUsers, ...dummyUsers];
    }

    const seen = new Set();
    const result = [];
    for (const u of splitwith) {
        if (u && u.userId) {
            if (!isValidId(String(u.userId))) {
                throw new HttpError(400, "Invalid user in split");
            }
            if (!isGroupMember(group, u.userId)) {
                throw new HttpError(400, "Expenses can only be split with members of this group");
            }
            const key = `u:${u.userId}`;
            if (!seen.has(key)) {
                seen.add(key);
                result.push({ userId: String(u.userId) });
            }
        } else if (u && u.dummyId) {
            const dummy = (group.dummyMembers || []).find(d => String(d._id) === String(u.dummyId));
            if (!dummy) {
                throw new HttpError(400, "Invalid guest member in split");
            }
            const key = `d:${dummy._id}`;
            if (!seen.has(key)) {
                seen.add(key);
                result.push({ dummyId: dummy._id, name: dummy.name });
            }
        } else {
            throw new HttpError(400, "Each split entry needs a userId or dummyId");
        }
    }
    return result;
};

// Accept only a new raster image upload or an image already hosted on Cloudinary.
const resolveReceiptImage = async (receiptImage) => {
    if (receiptImage === undefined || receiptImage === null || receiptImage === "") return "";
    if (typeof receiptImage !== 'string') {
        throw new HttpError(400, "Invalid receipt image");
    }
    if (isAllowedImageDataUri(receiptImage)) {
        const uploadResponse = await cloudinary.uploader.upload(receiptImage);
        return uploadResponse.secure_url;
    }
    if (/^https:\/\/res\.cloudinary\.com\//i.test(receiptImage)) {
        return receiptImage;
    }
    throw new HttpError(400, "Receipt must be an image (PNG, JPEG, WEBP, GIF, AVIF, HEIC, BMP or TIFF)");
};

const sendError = (res, error) => {
    if (error instanceof HttpError) {
        return res.status(error.status).json({ message: error.message });
    }
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
        return res.status(400).json({ message: error.message });
    }
    console.error("Expense route error:", error?.message);
    return res.status(500).json({ message: "Something went wrong, please try again" });
};

// ─── Helper: build SplitExpense data from splitUsers and amount ──────────────────
const buildSplitData = (expenseId, splitUsers, amount) => {
    const amountPerUser = amount / splitUsers.length;
    return {
        expenseId,
        splitBetween: splitUsers.map(u => ({
            user: u.userId || null,
            dummyId: u.dummyId || null
        })),
        splits: splitUsers.map(u => ({
            user: u.userId || null,
            dummyId: u.dummyId || null,
            name: u.name || null,
            splittedAmount: amountPerUser
        }))
    };
};

// ─── ADD EXPENSE ──────────────────────────────────────────────────────────────────
const addExpenseHandler = async (req, res) => {
    try {
        const loggedInUser = req.user;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please Login" });
        }

        const { amount, description, category, createdBy, date, receiptImage, splitwith = [] } = req.body || {};
        const { groupId } = req.params;

        const numericAmount = Number(amount);
        if (amount === undefined || amount === null || amount === "" || !Number.isFinite(numericAmount) || numericAmount <= 0 || numericAmount > MAX_AMOUNT) {
            return res.status(400).json({ message: `Amount is Required and must be between 0 and ${MAX_AMOUNT}` });
        }

        if (typeof description !== 'string' || !description.trim()) {
            return res.status(400).json({ message: "Description is Required" });
        }

        let group = null;
        if (groupId) {
            const access = await assertGroupMember(groupId, loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            group = access.group;
        }

        // Who paid. Personal expenses always belong to the caller; body values are ignored.
        // For group expenses the "Paid by" choice is accepted only if it is a current member.
        let payerId = loggedInUser._id;
        if (group && createdBy && String(createdBy) !== String(loggedInUser._id)) {
            if (!isValidId(String(createdBy)) || !isGroupMember(group, createdBy)) {
                return res.status(400).json({ message: "Paid by must be a member of this group" });
            }
            payerId = createdBy;
        }

        // Validate the split before anything is written.
        const splitUsers = group ? buildSplitUsers(splitwith, group) : null;
        if (group && splitUsers.length === 0) {
            return res.status(400).json({ message: "Expense must be split with at least one member" });
        }

        const expenseData = {
            amount: numericAmount,
            description: description.trim(),
            category: typeof category === 'string' && category.trim() ? category.trim() : 'other',
            createdFor: payerId,
            createdBy: payerId,
            date: typeof date === 'string' && date ? date : new Date().toISOString().split("T")[0],
            groupId: group ? group._id : null,
            isPersonal: !group,
            receiptImage: await resolveReceiptImage(receiptImage)
        };

        const newExpense = await Expense.create(expenseData);

        if (group) {
            await SplitExpense.create(buildSplitData(newExpense._id, splitUsers, numericAmount));
        }

        await logEvent({
            action: !groupId ? 'PERSONAL_EXPENSE_ADDED' : 'GROUP_EXPENSE_ADDED',
            description: !groupId ? 'Personal expense added successfully' : 'Group expense added successfully',
            performedBy: loggedInUser._id,
            targetUser: expenseData.createdFor,
            group: group ? group._id : null,
            expense: newExpense._id,
            meta: { amount: numericAmount, category: expenseData.category, splitsBetween: splitUsers || [] },
        });

        if (group) {
            await notifyGroupMembers({
                groupId: group._id,
                senderId: loggedInUser._id,
                action: 'ADDED',
                expense: newExpense,
            });
        }

        res.status(200).json({ message: "Expense Added successfully", expense: newExpense });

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
            return res.status(401).json({ message: "You are not Authorized, Please Login" });
        }

        let expenses;
        if (groupId) {
            const access = await assertGroupMember(groupId, loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            const group = access.group;

            expenses = await Expense.find({ groupId: group._id, isPersonal: false, isDeleted: false })
                .sort({ createdAt: -1 })
                .lean()
                .populate("createdFor", "firstName lastName email")
                .populate("createdBy", "firstName lastName email");
        } else {
            // Personal expenses belong to their creator only (createdFor was
            // client-controlled in the past, so it is not trusted here).
            expenses = await Expense.find({
                createdBy: loggedInUser._id,
                isPersonal: true,
                isDeleted: false
            })
                .sort({ createdAt: -1 })
                .lean()
                .populate("createdFor", "firstName lastName email")
                .populate("createdBy", "firstName lastName email");
        }

        if (!expenses || expenses.length === 0) {
            return res.status(200).json({ message: "No expenses found", expense: [] });
        }

        const expenseIds = expenses.map(e => e._id);

        const splitExpenses = await SplitExpense.find({
            expenseId: { $in: expenseIds },
            isDeleted: false,
        })
            .lean()
            .populate("splits.user", "firstName lastName email")
            .populate("splitBetween.user", "firstName lastName email");

        const splitMap = {};
        splitExpenses.forEach(se => {
            if (se && se.expenseId) {
                splitMap[se.expenseId.toString()] = se;
            }
        });

        const enrichedExpenses = expenses.map(exp => ({
            ...exp,
            splitInfo: exp._id ? splitMap[exp._id.toString()] || null : null
        }));

        res.status(200).json({ message: "Success!", expense: enrichedExpenses });

    } catch (error) {
        return sendError(res, error);
    }
};

// ─── EDIT EXPENSE ─────────────────────────────────────────────────────────────────
expenseRouter.patch('/edit/:expenseId', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { expenseId } = req.params;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please login again" });
        }

        const { description, category, date, receiptImage, splitwith } = req.body || {};

        if (!isValidId(expenseId)) {
            return res.status(400).json({ message: "Invalid expense ID" });
        }

        const expense = await Expense.findOne({ _id: expenseId, isDeleted: false });
        if (!expense) {
            return res.status(404).json({ message: "No expense found" });
        }

        // Only the user who created the expense can edit it
        if (expense.createdBy.toString() !== loggedInUser._id.toString()) {
            return res.status(403).json({ message: "You are not authorized to edit this Expense" });
        }

        // Group expenses: the editor must still be a member of a live group.
        let group = null;
        if (expense.groupId) {
            const access = await assertGroupMember(String(expense.groupId), loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            group = access.group;
        }

        // Validate everything before writing. The split is rebuilt only when the
        // client sends one, so existing custom splits/settlements are not wiped.
        const splitUsers = group && Array.isArray(splitwith) && splitwith.length > 0
            ? buildSplitUsers(splitwith, group)
            : null;

        if (description !== undefined) {
            if (typeof description !== 'string' || !description.trim()) {
                return res.status(400).json({ message: "Description is Required" });
            }
            expense.description = description.trim();
        }
        if (category !== undefined && typeof category === 'string' && category.trim()) expense.category = category.trim();
        if (date !== undefined && typeof date === 'string' && date) expense.date = date;

        if (receiptImage !== undefined && receiptImage !== expense.receiptImage) {
            expense.receiptImage = await resolveReceiptImage(receiptImage);
        }

        // PRICE LOCK: Amount cannot be changed after creation!
        await expense.save();

        if (splitUsers) {
            await SplitExpense.findOneAndUpdate(
                { expenseId, isDeleted: false },
                buildSplitData(expenseId, splitUsers, expense.amount),
                { new: true }
            );
        }

        await logEvent({
            action: 'EXPENSE_UPDATED',
            description: 'Expense updated successfully',
            performedBy: loggedInUser._id,
            expense: expense._id,
            meta: { amount: expense.amount, category },
        });

        if (expense.groupId) {
            await notifyGroupMembers({
                groupId: expense.groupId,
                senderId: loggedInUser._id,
                action: 'UPDATED',
                expense,
            });
        }

        res.status(200).json({ message: "Expense edited successfully", updatedExpense: expense });

    } catch (error) {
        return sendError(res, error);
    }
});

// ─── DELETE EXPENSE ───────────────────────────────────────────────────────────────
expenseRouter.delete('/delete/:expenseId', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { expenseId } = req.params;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: "You are not Authorized, Please login again" });
        }

        if (!isValidId(expenseId)) {
            return res.status(400).json({ message: "Invalid expense ID" });
        }

        const expense = await Expense.findOne({ _id: expenseId, isDeleted: false });
        if (!expense) {
            return res.status(404).json({ message: "No expense found to delete" });
        }

        // Only the creator can delete
        if (expense.createdBy.toString() !== loggedInUser._id.toString()) {
            return res.status(403).json({ message: "You are not allowed to delete this expense" });
        }

        // Group expenses: the caller must still be a member of a live group.
        if (expense.groupId) {
            const access = await assertGroupMember(String(expense.groupId), loggedInUser._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
        }

        expense.isDeleted = true;
        await expense.save();

        let splitExpense = null;
        if (!expense.isPersonal) {
            // ✅ Fixed: populate splitBetween.user instead of splitBetween
            splitExpense = await SplitExpense.findOneAndUpdate(
                { expenseId, isDeleted: false },
                { isDeleted: true },
                { new: true }
            )
                .populate("splitBetween.user", "firstName lastName email")
                .lean();
        }

        await logEvent({
            action: 'EXPENSE_DELETED',
            description: 'Expense deleted successfully',
            performedBy: loggedInUser._id,
            targetUser: expense.createdFor,
            expense: expenseId,
            meta: {
                isPersonal: expense.isPersonal,
                splitsBetween: splitExpense
                    ? splitExpense.splitBetween.map(s =>
                        s.user ? s.user.email : `dummy:${s.dummyId}`
                    )
                    : [],
            }
        });

        if (expense.groupId) {
            await notifyGroupMembers({
                groupId: expense.groupId,
                senderId: loggedInUser._id,
                action: 'DELETED',
                expense,
            });
        }

        res.status(200).json({ message: "Expense deleted successfully", expenseId });

    } catch (error) {
        return sendError(res, error);
    }
});

expenseRouter.post('/add', userAuth, addExpenseHandler);
expenseRouter.post('/add/:groupId', userAuth, addExpenseHandler);
expenseRouter.get('/getAllExpense', userAuth, getAllExpenseHandler);
expenseRouter.get('/getAllExpense/:groupId', userAuth, getAllExpenseHandler);

module.exports = expenseRouter;