const mongoose = require('mongoose');
const Group = require('../models/group.model');

const isValidId = (id) =>
    typeof id === 'string' || id instanceof mongoose.Types.ObjectId
        ? mongoose.Types.ObjectId.isValid(String(id))
        : false;

const isGroupMember = (group, userId) =>
    !!group && (group.members || []).some((m) => String(m?._id || m) === String(userId));

// Loads a live (not deleted) group and checks that userId is a member.
// Returns { group } on success, or { status, message } describing the failure,
// so routes can respond with: return res.status(r.status).json({ message: r.message })
const assertGroupMember = async (groupId, userId) => {
    if (!isValidId(groupId)) {
        return { status: 400, message: 'Invalid Group ID' };
    }

    const group = await Group.findOne({ _id: groupId, isDeleted: false });
    if (!group) {
        return { status: 404, message: 'Group Not Found' };
    }

    if (!isGroupMember(group, userId)) {
        return { status: 403, message: 'You are not a member of this Group' };
    }

    return { group };
};

module.exports = { assertGroupMember, isGroupMember, isValidId };
