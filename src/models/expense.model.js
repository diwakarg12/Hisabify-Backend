const mongoose = require('mongoose');
const { todayIST } = require('../utils/dates');

const PartySchema = new mongoose.Schema(
    {
        user: { type: mongoose.Schema.ObjectId, ref: 'User', default: null },
        dummyId: { type: mongoose.Schema.ObjectId, default: null },
        name: { type: String, default: null },
    },
    { _id: false },
);

const expenseSchema = new mongoose.Schema(
    {
        amount: {
            type: Number,
            required: [true, 'Amount is Required'],
        },
        // Whole paise; set on records saved since #4 (amount = amountPaise / 100).
        // Missing on older records, whose amount is a rupee float.
        amountPaise: {
            type: Number,
            default: undefined,
        },
        description: {
            type: String,
            required: [true, 'Description is Required'],
        },
        date: {
            type: String,
            default: () => todayIST(),
        },
        category: {
            type: String,
            default: 'other',
        },
        categoryId: {
            type: mongoose.Schema.ObjectId,
            ref: 'CustomCategory',
            required: false,
            default: null,
        },
        // The person who recorded the expense (always the logged-in user for new records).
        createdBy: {
            type: mongoose.Schema.ObjectId,
            required: [true, 'expense creator is Required'],
            ref: 'User',
        },
        // 'settlement' records a repayment between two people: it moves balances
        // but is never counted as spending. Missing on legacy docs (= 'expense').
        type: {
            type: String,
            enum: ['expense', 'settlement'],
            default: undefined,
        },
        // Who paid: a member (user) or a guest (dummyId + name). For a settlement,
        // the person paying. Missing on legacy docs; see utils/expenseParties.resolvePayer.
        paidBy: {
            type: PartySchema,
            default: undefined,
        },
        // Settlement only: the person receiving the money.
        settlementTo: {
            type: PartySchema,
            default: undefined,
        },
        // Settlement only: the Lend & Borrow record created by "Move to Lend &
        // Borrow" (#5). Kept in step with the settlement on edit and delete.
        lendBorrowId: {
            type: mongoose.Schema.ObjectId,
            ref: 'LendBorrow',
            default: undefined,
        },
        createdFor: {
            type: mongoose.Schema.ObjectId,
            ref: 'User',
            default: null,
        },
        isPersonal: {
            type: Boolean,
            default: true,
        },
        groupId: {
            type: mongoose.Schema.ObjectId,
            ref: 'Group',
            default: null,
        },
        receiptImage: {
            type: String,
            default: '',
        },
        isDeleted: {
            type: Boolean,
            default: false,
        },
    },
    { timestamps: true },
);

expenseSchema.pre('save', function (next) {
    if (!this.isPersonal && !this.groupId) {
        return next(new Error('Group Id is Required for Group Expense'));
    }
    if (this.type === 'settlement' && (this.isPersonal || !this.settlementTo || !this.paidBy)) {
        return next(new Error('A settlement needs a group, a payer and a receiver'));
    }
    next();
});

expenseSchema.index({ createdBy: 1 });
expenseSchema.index({ createdFor: 1 });
expenseSchema.index({ groupId: 1 });
expenseSchema.index({ date: 1 });
expenseSchema.index({ isPersonal: 1 });
expenseSchema.index({ categoryId: 1 });
expenseSchema.index({ 'paidBy.user': 1 });
// #9: lists by month and the change stamp.
expenseSchema.index({ groupId: 1, isDeleted: 1, date: -1 });
expenseSchema.index({ createdBy: 1, isPersonal: 1, isDeleted: 1, date: -1 });
expenseSchema.index({ groupId: 1, updatedAt: -1 });
expenseSchema.index({ createdBy: 1, isPersonal: 1, updatedAt: -1 });

const Expense = new mongoose.model('Expense', expenseSchema);
module.exports = Expense;
