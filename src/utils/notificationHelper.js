const Group = require('../models/group.model');
const User = require('../models/user.model');
const Notification = require('../models/notification.model');
const logEvent = require('./logger');

const fullName = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'A member' : 'A member');

/**
 * Notifies all members of a group except the sender when an expense or
 * settlement is added, updated, or deleted.
 *
 * Optional:
 *  - payerName:   shown as "(paid by X)" when someone other than the sender paid
 *  - settlement:  { fromName, toName } — settlement wording instead of expense wording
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

    const recipientIds = (group.members || [])
      .map((id) => id.toString())
      .filter((id) => id !== senderId.toString());

    if (recipientIds.length === 0) return;

    const expenseTitle = expense?.description || expense?.category || 'expense';
    const amount = expense?.amount || 0;
    const paidByText = payerName ? ` (paid by ${payerName})` : '';

    let title = '';
    let message = '';
    let storedAction = action;

    if (settlement) {
      const what = `${settlement.fromName} paid ${settlement.toName} ₹${amount}`;
      if (action === 'ADDED') {
        storedAction = 'SETTLED';
        title = `Settlement in ${group.groupName}`;
        message = `${senderName} recorded: ${what} in ${group.groupName}`;
      } else if (action === 'UPDATED') {
        title = `Settlement updated in ${group.groupName}`;
        message = `${senderName} updated the settlement: ${what} in ${group.groupName}`;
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

    const counterpartId = counterpart?.userId ? String(counterpart.userId) : null;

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

module.exports = { notifyGroupMembers, fullName };
