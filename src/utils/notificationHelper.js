const Group = require('../models/group.model');
const User = require('../models/user.model');
const Notification = require('../models/notification.model');
const logEvent = require('./logger');
const { wants } = require('./userSettings');
const { signal, signalMany } = require('./realtime');

// Recipients (ids) who have this kind of notification on (#12 settings).
// `always` (an id or null) is kept whatever its settings say.
const filterByPreference = async (recipientIds, key, always = null) => {
    if (recipientIds.length === 0) return [];
    const users = await User.find({ _id: { $in: recipientIds } })
        .select('settings')
        .lean();
    const on = new Set(users.filter((u) => wants(u, key)).map((u) => String(u._id)));
    return recipientIds.filter((id) => on.has(String(id)) || (always && String(id) === String(always)));
};

const fullName = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'A member' : 'A member');

/**
 * Notifies all members of a group except the sender when an expense or
 * settlement is added, updated, or deleted.
 *
 * Optional:
 *  - payerName:   shown as "(paid by X)" when someone other than the sender paid
 *  - settlement:  { fromName, toName, moved } — settlement wording instead of
 *                 expense wording; moved = "Move to Lend & Borrow" was ticked
 *  - counterpart: { userId, title, message } — this member gets a personal
 *                 message instead of the generic one (e.g. "Bob's expense
 *                 'Dinner' (₹900) was edited by Alice")
 */
const notifyGroupMembers = async ({ groupId, senderId, action, expense, payerName, settlement, counterpart }) => {
    try {
        if (!groupId) return;

        const group = await Group.findById(groupId).lean();
        if (!group) return;

        const sender = await User.findById(senderId).select('firstName lastName').lean();
        const senderName = fullName(sender);

        const counterpartId = counterpart?.userId ? String(counterpart.userId) : null;
        const allMembers = (group.members || []).map(String);

        // Members who turned this kind off get nothing, except the counterpart:
        // a change to an expense they recorded or paid is always told.
        const recipientIds = await filterByPreference(
            (group.members || []).map((id) => id.toString()).filter((id) => id !== senderId.toString()),
            settlement ? 'settlements' : 'groupExpenses',
            counterpartId,
        );

        if (recipientIds.length === 0) {
            // Nobody gets a notification, but open lists still refresh (#13).
            await signal(allMembers, { t: 'group', id: String(group._id) });
            return;
        }

        const expenseTitle = expense?.description || expense?.category || 'expense';
        const amount = expense?.amount || 0;
        const paidByText = payerName ? ` (paid by ${payerName})` : '';

        let title = '';
        let message = '';
        let storedAction = action;

        if (settlement) {
            const moved = settlement.moved ? ' · moved to Lend & Borrow' : '';
            const what = `${settlement.fromName} paid ${settlement.toName} ₹${amount}`;
            if (action === 'ADDED') {
                storedAction = 'SETTLED';
                title = `Settlement in ${group.groupName}`;
                message = `${senderName} recorded: ${what} in ${group.groupName}${moved}`;
            } else if (action === 'UPDATED') {
                title = `Settlement updated in ${group.groupName}`;
                message = `${senderName} updated the settlement: ${what} in ${group.groupName}${moved}`;
            } else if (action === 'DELETED') {
                title = `Settlement removed in ${group.groupName}`;
                message = `${senderName} deleted the settlement: ${what} from ${group.groupName}`;
            }
        } else if (action === 'ADDED') {
            title = `New expense in ${group.groupName}`;
            message = `${senderName} added "${expenseTitle}" of ₹${amount}${paidByText} in ${group.groupName}`;
        } else if (action === 'UPDATED') {
            title = `Expense updated in ${group.groupName}`;
            message = `${senderName} updated "${expenseTitle}"${paidByText} in ${group.groupName}`;
        } else if (action === 'DELETED') {
            title = `Expense removed in ${group.groupName}`;
            message = `${senderName} deleted "${expenseTitle}"${paidByText} from ${group.groupName}`;
        }

        const notificationDocs = recipientIds.map((recipientId) => {
            const personal = counterpartId && recipientId === counterpartId;
            return {
                recipient: recipientId,
                sender: senderId,
                groupId: group._id,
                expenseId: expense?._id || null,
                action: storedAction,
                title: personal ? counterpart.title : title,
                message: personal ? counterpart.message : message,
                amount,
                isRead: false,
            };
        });

        await Notification.insertMany(notificationDocs);
        // #13: every member's open lists refresh (also the actor's other devices
        // and members who turned this kind off); recipients' badges update.
        await signalMany([
            [allMembers, { t: 'group', id: String(group._id) }],
            [recipientIds, { t: 'notif' }],
        ]);

        for (const doc of notificationDocs) {
            await logEvent({
                action: `GROUP_EXPENSE_${storedAction}`,
                description: doc.message,
                performedBy: senderId,
                targetUser: doc.recipient,
                group: group._id,
                expense: expense?._id || null,
                meta: { amount, category: expense?.category, groupName: group.groupName },
            });
        }
    } catch (error) {
        console.error('Failed to send group member notifications:', error.message);
    }
};

/**
 * Tells the other user on a Lend & Borrow record what the actor did. The
 * message is written from the recipient's side ("you borrowed ₹500 from them").
 *
 *  - action:   'ADDED' | 'UPDATED' | 'DELETED'
 *  - shared:   true when a private record was just linked to the recipient
 *  - directionChanged: the recipient's previous direction, when it flipped
 */
const notifyLendBorrow = async ({ record, actor, recipientId, action, shared = false, previousDirection = null }) => {
    try {
        if (!recipientId || String(recipientId) === String(actor._id)) return;
        const [recipient] = await filterByPreference([String(recipientId)], 'lendBorrow');
        if (!recipient) {
            // No notification, but their open Lend & Borrow list refreshes (#13).
            await signal([recipientId], { t: 'lb' });
            return;
        }
        const { formatDay } = require('./lendBorrow');
        const actorName = fullName(actor);
        const recipientLent = String(record.from?.user || '') === String(recipientId);
        const phrase = recipientLent
            ? `you lent ₹${record.amount} to them`
            : `you borrowed ₹${record.amount} from them`;
        const day = formatDay(record.date);
        const note = record.note ? ` (${record.note})` : '';
        const what = `${phrase}${day ? ` on ${day}` : ''}${note}`;

        let title;
        let message;
        if (action === 'ADDED') {
            title = shared ? 'Lend & Borrow record shared with you' : 'New Lend & Borrow record';
            message = shared ? `${actorName} shared a record with you: ${what}` : `${actorName} recorded that ${what}`;
        } else if (action === 'UPDATED') {
            title = 'Lend & Borrow record edited';
            const flip = previousDirection
                ? ` (changed from "you ${previousDirection}" to "you ${recipientLent ? 'lent' : 'borrowed'}")`
                : '';
            message = `${actorName} edited a record: ${what}${flip}`;
        } else {
            title = 'Lend & Borrow record deleted';
            message = `${actorName} deleted the record: ${what}`;
        }

        await Notification.create({
            recipient: recipientId,
            sender: actor._id,
            groupId: null,
            lendBorrowId: record._id,
            action,
            title,
            message,
            amount: record.amount,
        });
        await signalMany([
            [[recipientId], { t: 'lb' }],
            [[recipientId], { t: 'notif' }],
        ]);
        await logEvent({
            action: `LEND_BORROW_NOTIFY_${action}`,
            description: message,
            performedBy: actor._id,
            targetUser: recipientId,
            meta: { amount: record.amount, lendBorrowId: record._id },
        });
    } catch (error) {
        console.error('Failed to send lend/borrow notification:', error.message);
    }
};

/**
 * A member left a group (#12). The remaining members who have "Members leaving
 * my groups" on are told; a new owner is always told, with their own message.
 *  - group:      the group after the change (members already updated)
 *  - leaver:     the user who left ({ _id, firstName, lastName })
 *  - newOwnerId: set when ownership passed to someone
 *  - reason:     'left' | 'deleted' (the account was deleted)
 */
const notifyMemberLeft = async ({ group, leaver, newOwnerId = null, reason = 'left' }) => {
    try {
        const name = fullName(leaver);
        const how = reason === 'deleted' ? 'deleted their account and left' : 'left';
        const ownerId = newOwnerId ? String(newOwnerId) : null;
        const others = (group.members || []).map(String).filter((id) => id !== String(leaver._id) && id !== ownerId);
        const recipients = await filterByPreference(others, 'groupMembers');

        const docs = recipients.map((id) => ({
            recipient: id,
            sender: leaver._id,
            groupId: group._id,
            action: 'LEFT',
            title: `${name} left ${group.groupName}`,
            message: `${name} ${how} ${group.groupName}${ownerId ? '. The group has a new owner.' : ''}`,
            amount: 0,
        }));
        if (ownerId) {
            docs.push({
                recipient: ownerId,
                sender: leaver._id,
                groupId: group._id,
                action: 'OWNER_CHANGED',
                title: `You now own ${group.groupName}`,
                message: `${name} ${how} ${group.groupName} and made you the owner.`,
                amount: 0,
            });
        }
        if (docs.length) await Notification.insertMany(docs);
        await signalMany([
            [[...(group.members || []).map(String), String(leaver._id)], { t: 'group', id: String(group._id) }],
            [docs.map((d) => d.recipient), { t: 'notif' }],
        ]);
    } catch (error) {
        console.error('Failed to send member-left notifications:', error.message);
    }
};

// ─── #13: personal notifications, invitations and membership ────────────────

const idOf = (v) => (v ? String(v._id || v) : null);

/**
 * One notification that is always sent (not subject to preferences), e.g. the
 * previous payer of an edited expense. Best effort.
 */
const notifyPersonal = async (doc) => {
    try {
        await Notification.create(doc);
        await signal([doc.recipient], { t: 'notif' });
    } catch (error) {
        console.error('Personal notification failed:', error.message);
    }
};

/** An invitation was sent: the invited person is told (always). */
const notifyInviteSent = async ({ invitation, group, inviter }) => {
    try {
        const name = fullName(inviter);
        await Notification.create({
            recipient: invitation.invitedTo,
            sender: inviter._id,
            groupId: group._id,
            invitationId: invitation._id,
            action: 'INVITED',
            title: `Invitation to ${group.groupName}`,
            message: `${name} invited you to ${group.groupName}`,
            amount: 0,
        });
        await signal([invitation.invitedTo], { t: 'invite' });
    } catch (error) {
        console.error('Invite notification failed:', error.message);
    }
};

/**
 * The invited person accepted or declined.
 *  - the inviter (and the owner, if different and still members) are always told;
 *  - on accept, the other members are told by their "members" preference;
 *  - the invited person's own INVITED notification is marked read.
 * `group` is the group after the change (members include the new member on accept).
 */
const notifyInviteAnswered = async ({ invitation, group, invitee, accepted }) => {
    try {
        const name = fullName(invitee);
        const inviteeId = idOf(invitee._id);
        const members = (group.members || []).map(idOf);
        const personal = [...new Set([idOf(invitation.invitedBy), idOf(group.createdBy)])].filter(
            (id) => id && id !== inviteeId && members.includes(id),
        );

        const docs = personal.map((id) => ({
            recipient: id,
            sender: invitee._id,
            groupId: group._id,
            invitationId: invitation._id,
            action: accepted ? 'INVITE_ACCEPTED' : 'INVITE_DECLINED',
            title: accepted ? `${name} joined ${group.groupName}` : `${name} declined your invitation`,
            message: accepted
                ? `${name} accepted the invitation and joined ${group.groupName}`
                : `${name} declined the invitation to ${group.groupName}`,
            amount: 0,
        }));

        if (accepted) {
            const others = await filterByPreference(
                members.filter((id) => id !== inviteeId && !personal.includes(id)),
                'groupMembers',
            );
            for (const id of others) {
                docs.push({
                    recipient: id,
                    sender: invitee._id,
                    groupId: group._id,
                    action: 'JOINED',
                    title: `${name} joined ${group.groupName}`,
                    message: `${name} joined ${group.groupName}`,
                    amount: 0,
                });
            }
        }

        if (docs.length) await Notification.insertMany(docs);
        await Notification.updateMany(
            { recipient: invitee._id, invitationId: invitation._id, action: 'INVITED' },
            { $set: { isRead: true } },
        );
        const signals = [
            [docs.map((d) => d.recipient), { t: 'notif' }],
            [[inviteeId], { t: 'invite' }],
        ];
        if (accepted) signals.push([members, { t: 'group', id: String(group._id) }]);
        await signalMany(signals);
    } catch (error) {
        console.error('Invite answer notification failed:', error.message);
    }
};

/** Invitations were cancelled: their INVITED notifications go away, nothing new is sent (D2). */
const withdrawInvites = async (invitations) => {
    try {
        const list = (invitations || []).filter(Boolean);
        if (list.length === 0) return;
        await Notification.deleteMany({ invitationId: { $in: list.map((i) => i._id) }, action: 'INVITED' });
        await signal(
            list.map((i) => idOf(i.invitedTo)),
            { t: 'invite' },
        );
    } catch (error) {
        console.error('Invite withdrawal failed:', error.message);
    }
};

/** The owner removed a member: the removed person is always told. `group` has the remaining members. */
const notifyRemoved = async ({ group, removedUserId, actor }) => {
    try {
        await Notification.create({
            recipient: removedUserId,
            sender: actor._id,
            groupId: group._id,
            action: 'REMOVED',
            title: `Removed from ${group.groupName}`,
            message: `${fullName(actor)} removed you from ${group.groupName}`,
            amount: 0,
        });
        await signalMany([
            [[...(group.members || []).map(idOf), String(removedUserId)], { t: 'group', id: String(group._id) }],
            [[removedUserId], { t: 'notif' }],
        ]);
    } catch (error) {
        console.error('Removed-member notification failed:', error.message);
    }
};

/** The owner deleted a group: the other members are told by their "members" preference (D3). */
const notifyGroupDeleted = async ({ group, actor }) => {
    try {
        const members = (group.members || []).map(idOf);
        const recipients = await filterByPreference(
            members.filter((id) => id !== idOf(actor._id)),
            'groupMembers',
        );
        if (recipients.length) {
            await Notification.insertMany(
                recipients.map((id) => ({
                    recipient: id,
                    sender: actor._id,
                    groupId: group._id,
                    action: 'GROUP_DELETED',
                    title: `${group.groupName} was deleted`,
                    message: `${fullName(actor)} deleted the group ${group.groupName}`,
                    amount: 0,
                })),
            );
        }
        await signalMany([
            [members, { t: 'group', id: String(group._id) }],
            [recipients, { t: 'notif' }],
        ]);
    } catch (error) {
        console.error('Group-deleted notification failed:', error.message);
    }
};

module.exports = {
    notifyGroupMembers,
    notifyLendBorrow,
    notifyMemberLeft,
    notifyPersonal,
    notifyInviteSent,
    notifyInviteAnswered,
    withdrawInvites,
    notifyRemoved,
    notifyGroupDeleted,
    fullName,
    filterByPreference,
};
