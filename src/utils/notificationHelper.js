const Group = require('../models/group.model');
const User = require('../models/user.model');
const Notification = require('../models/notification.model');
const logEvent = require('./logger');
const { wants } = require('./userSettings');

// Recipients (ids) who have this kind of notification on (#12 settings).
// `always` (an id or null) is kept whatever its settings say.
const filterByPreference = async (recipientIds, key, always = null) => {
  if (recipientIds.length === 0) return [];
  const users = await User.find({ _id: { $in: recipientIds } }).select('settings').lean();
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

    // Members who turned this kind off get nothing, except the counterpart:
    // a change to an expense they recorded or paid is always told.
    const recipientIds = await filterByPreference(
      (group.members || [])
        .map((id) => id.toString())
        .filter((id) => id !== senderId.toString()),
      settlement ? 'settlements' : 'groupExpenses',
      counterpartId
    );

    if (recipientIds.length === 0) return;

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
    if (!recipient) return;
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
      message = shared
        ? `${actorName} shared a record with you: ${what}`
        : `${actorName} recorded that ${what}`;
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
  } catch (error) {
    console.error('Failed to send member-left notifications:', error.message);
  }
};

module.exports = { notifyGroupMembers, notifyLendBorrow, notifyMemberLeft, fullName, filterByPreference };
