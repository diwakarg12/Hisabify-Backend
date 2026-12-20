const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema(
    {
        recipient: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        sender: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        // Group notifications only; null for Lend & Borrow notifications (#5).
        groupId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Group',
            default: null,
        },
        lendBorrowId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'LendBorrow',
            default: null,
        },
        expenseId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Expense',
            default: null,
        },
        // Invitation events (#13).
        invitationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Invitation',
            default: null,
        },
        action: {
            type: String,
            // LEFT / OWNER_CHANGED: a member left a group (#12).
            // INVITED ... GROUP_DELETED: invitations and membership (#13).
            enum: [
                'ADDED',
                'UPDATED',
                'DELETED',
                'SETTLED',
                'LEFT',
                'OWNER_CHANGED',
                'INVITED',
                'INVITE_ACCEPTED',
                'INVITE_DECLINED',
                'JOINED',
                'REMOVED',
                'GROUP_DELETED',
            ],
            required: true,
        },
        title: {
            type: String,
            required: true,
        },
        message: {
            type: String,
            required: true,
        },
        amount: {
            type: Number,
            default: 0,
        },
        isRead: {
            type: Boolean,
            default: false,
        },
    },
    { timestamps: true },
);

notificationSchema.index({ recipient: 1, isRead: 1 });
notificationSchema.index({ groupId: 1 });
// #9: the list is sorted newest first.
notificationSchema.index({ recipient: 1, createdAt: -1 });

const Notification = mongoose.model('Notification', notificationSchema);

module.exports = Notification;
