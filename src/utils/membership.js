const Invitation = require('../models/invitation.model');

// Taking a user out of a group (#12): used by "Leave group", by account delete
// and by the owner's "remove member". Balances are checked by the caller.

class MembershipError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const idStr = (v) => (v ? String(v._id || v) : null);

// Members other than userId, in the order they joined (members are appended
// with $addToSet when an invitation is accepted, and the creator is first).
const otherMembers = (group, userId) =>
    (group.members || []).map(idStr).filter((id) => id && id !== String(userId));

// The member who would take over if the owner left without choosing.
const longestStandingMember = (group, userId) => otherMembers(group, userId)[0] || null;

const isOwner = (group, userId) => idStr(group.createdBy) === String(userId);

/**
 * Removes userId from a hydrated group and saves it.
 * options:
 *  - session      Mongo session (transaction)
 *  - newOwnerId   when the owner leaves: the member who takes over; if not
 *                 given, the longest-standing member does
 *  - whenAlone    the owner is the only member: 'error' (409) or 'delete'
 *                 (soft-delete the group, used by account delete)
 * Returns { removed: true, newOwnerId: string|null, deletedGroup: boolean }.
 * Also cancels the pending invitations the user sent for this group.
 */
const removeMember = async (group, userId, { session = null, newOwnerId = null, whenAlone = 'error' } = {}) => {
    const me = String(userId);
    let takeover = null;
    let deletedGroup = false;

    if (isOwner(group, me)) {
        const others = otherMembers(group, me);
        if (others.length === 0) {
            if (whenAlone !== 'delete') {
                throw new MembershipError(409, "You're the only member. Delete the group instead.");
            }
            group.isDeleted = true;
            deletedGroup = true;
        } else if (newOwnerId) {
            if (!others.includes(String(newOwnerId))) {
                throw new MembershipError(400, 'The new owner must be another member of this group');
            }
            takeover = String(newOwnerId);
        } else {
            takeover = others[0];
        }
        if (takeover) group.createdBy = takeover;
    } else if (newOwnerId) {
        throw new MembershipError(400, 'Only the owner can choose a new owner');
    }

    group.members = (group.members || []).filter((m) => idStr(m) !== me);
    await group.save({ session });

    await Invitation.updateMany(
        { groupId: group._id, invitedBy: userId, status: 'pending' },
        { $set: { status: 'cancelled' } },
        { session }
    );

    return { removed: true, newOwnerId: takeover, deletedGroup };
};

module.exports = { MembershipError, otherMembers, longestStandingMember, isOwner, removeMember };
