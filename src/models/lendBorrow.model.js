const mongoose = require('mongoose');
const { todayIST } = require('../utils/dates');

// One side of a lend/borrow record: a Hisabify user, or a person without an
// account (user: null, name required). `name` is a copy of the user's name
// when the record was saved, used if the account is deleted later. `phone`
// is only ever a number the other side typed (never read from an account).
const PartySchema = new mongoose.Schema(
    {
        user: { type: mongoose.Schema.ObjectId, ref: 'User', default: null },
        name: { type: String, default: null },
        phone: { type: String, default: null },
    },
    { _id: false },
);

// Set when the record was created by "Move to Lend & Borrow" on a group
// settlement. Such a record is changed only through that settlement.
const SourceSchema = new mongoose.Schema(
    {
        kind: { type: String, enum: ['settlement'], required: true },
        groupId: { type: mongoose.Schema.ObjectId, ref: 'Group', required: true },
        expenseId: { type: mongoose.Schema.ObjectId, ref: 'Expense', required: true },
    },
    { _id: false },
);

// "`from` gave `amount` to `to`". The same record is shared by both users on
// it; each sees it as "lent" or "borrowed" from their own side
// (utils/lendBorrow.viewFor).
const lendBorrowSchema = new mongoose.Schema(
    {
        from: { type: PartySchema, required: true },
        to: { type: PartySchema, required: true },
        amountPaise: {
            type: Number,
            required: true,
            validate: { validator: (v) => Number.isSafeInteger(v) && v > 0, message: 'Invalid amount' },
        },
        amount: { type: Number, required: true },
        date: { type: String, default: () => todayIST() },
        note: { type: String, default: '' },
        createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
        updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User', default: null },
        source: { type: SourceSchema, default: undefined },
        legacyExpenseId: { type: mongoose.Schema.ObjectId, ref: 'Expense', default: undefined },
        isDeleted: { type: Boolean, default: false },
    },
    { timestamps: true },
);

lendBorrowSchema.pre('validate', function (next) {
    if (!this.from?.user && !this.to?.user) {
        return next(new Error('A lend/borrow record needs at least one Hisabify user'));
    }
    for (const side of [this.from, this.to]) {
        if (side && !side.user && !(side.name && side.name.trim())) {
            return next(new Error('A person without an account needs a name'));
        }
    }
    if (this.from?.user && this.to?.user && String(this.from.user) === String(this.to.user)) {
        return next(new Error('Both sides of a record must be different people'));
    }
    next();
});

// #9: the list query is $or [from.user, to.user]; each branch has its index.
lendBorrowSchema.index({ 'from.user': 1, isDeleted: 1 });
lendBorrowSchema.index({ 'to.user': 1, isDeleted: 1 });

const LendBorrow = mongoose.model('LendBorrow', lendBorrowSchema);
module.exports = LendBorrow;
