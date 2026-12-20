const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/group');
const Group = require('../models/group.model');
const userAuth = require('../middlewares/userAuth.middleware');
const User = require('../models/user.model');
const logEvent = require('../utils/logger');
const { rateLimit } = require('../middlewares/rateLimit.middleware');
const { netFor } = require('../utils/groupBalances');
const { assertGroupMember } = require('../utils/groupAccess');
const { MONTH_RE, buildBalanceViews, summarize } = require('../utils/balanceView');
const { withTransaction } = require('../utils/db');
const { removeMember, MembershipError } = require('../utils/membership');
const { notifyMemberLeft, notifyRemoved, notifyGroupDeleted, withdrawInvites } = require('../utils/notificationHelper');
const Invitation = require('../models/invitation.model');

// Removing someone with an unsettled balance would make that money silently
// disappear from the group's books, so it is refused until they settle up.
const balanceBlockMessage = (name, net) =>
    net > 0
        ? `${name} is still owed ₹${net}. Record a settlement before removing them.`
        : `${name} still owes ₹${Math.abs(net)}. Record a settlement before removing them.`;
const groupRouter = express.Router();

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Group names are unique per creator (not across all users), ignoring case
// and surrounding spaces. Old names are compared trimmed as well.
const findOwnGroupWithName = (userId, name, excludeId = null) => {
    const query = {
        createdBy: userId,
        isDeleted: false,
        groupName: new RegExp(`^\\s*${escapeRegex(name)}\\s*$`, 'i'),
    };
    if (excludeId) query._id = { $ne: excludeId };
    return Group.findOne(query).select('_id').lean();
};
const DUPLICATE_NAME = 'You already have a group with this name';

// Reads ?month=YYYY-MM. Returns { month } (null when absent) or { error }.
const readMonth = (req) => {
    const raw = req.query.month;
    if (raw === undefined || raw === '') return { month: null };
    if (typeof raw !== 'string' || !MONTH_RE.test(raw)) return { error: 'month must look like YYYY-MM' };
    return { month: raw };
};

// All-time balances for every group the user is in, plus spending for one
// month when ?month= is given. Read-only; about 5 queries in total.
groupRouter.get('/balances/summary', userAuth, validate({ query: schema.monthQuery }), async (req, res) => {
    try {
        const { month, error } = readMonth(req);
        if (error) return res.status(400).json({ message: error });

        const groups = await Group.find({ members: req.user._id, isDeleted: false })
            .select('groupName members dummyMembers createdBy')
            .lean();
        const views = await buildBalanceViews(groups, req.user._id, month);
        res.status(200).json({
            asOf: new Date().toISOString(),
            ...(month ? { month } : {}),
            ...summarize(views, month),
            groups: views,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// The same balances for one group.
groupRouter.get(
    '/:groupId/balances',
    userAuth,
    validate({ query: schema.monthQuery, params: schema.groupParams }),
    async (req, res) => {
        try {
            const { month, error } = readMonth(req);
            if (error) return res.status(400).json({ message: error });

            const access = await assertGroupMember(req.params.groupId, req.user._id);
            if (!access.group) return res.status(access.status).json({ message: access.message });

            const [view] = await buildBalanceViews([access.group.toObject()], req.user._id, month);
            res.status(200).json({ asOf: new Date().toISOString(), ...view });
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    },
);

groupRouter.post('/create', userAuth, validate({ body: schema.createBody }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser) {
            return res.status(401).json({ message: 'You are not authorized, please login' });
        }

        // Members are never taken from the request: everyone except the creator joins via invitation.
        const { groupName, description, dummyMembers = [], categories } = req.body || {};

        if (typeof groupName !== 'string' || !groupName.trim() || groupName.length > 100) {
            return res.status(400).json({ message: 'Group name is required (max 100 characters)' });
        }
        if (typeof description !== 'string' || description.length > 500) {
            return res.status(400).json({ message: 'Group description must be text (max 500 characters)' });
        }
        // The model requires a description; say so instead of failing with a 500.
        if (!description.trim()) {
            return res.status(400).json({ message: 'Group description is required' });
        }
        if (!Array.isArray(dummyMembers) || dummyMembers.some((n) => typeof n !== 'string' || !n.trim())) {
            return res.status(400).json({ message: 'Guest member names must be non-empty text' });
        }

        const user = await User.findById(loggedInUser._id);
        if (!user) {
            return res.status(401).json({ message: 'User is not Authorized, please Login First' });
        }

        const name = groupName.trim();
        if (await findOwnGroupWithName(user._id, name)) {
            return res.status(409).json({ message: DUPLICATE_NAME });
        }

        // Dummy user duplication check (case-insensitive)
        const uniqueDummy = new Set(dummyMembers.map((n) => n.toLowerCase()));
        if (uniqueDummy.size !== dummyMembers.length) {
            return res.status(400).json({ message: 'Duplicate dummy user names are not allowed' });
        }

        const defaultCategories = [
            'Food & Dining',
            'Rent & Bills',
            'Travel & Fuel',
            'Shopping',
            'Entertainment',
            'Medical',
        ];
        const finalCategories =
            Array.isArray(categories) && categories.length > 0
                ? Array.from(new Set(categories.map((c) => String(c).trim()).filter(Boolean)))
                : defaultCategories;

        const group = await Group.create({
            groupName: name,
            description: description.trim(),
            createdBy: user._id,
            members: [user._id],
            dummyMembers: dummyMembers.map((name) => ({
                name,
                createdBy: user._id,
            })),
            categories: finalCategories,
        });

        await logEvent({
            action: 'GROUP_CREATED',
            description: 'Group created successfully',
            performedBy: loggedInUser._id,
            group: group._id,
            meta: { groupName: group.groupName },
        });

        res.status(200).json({ message: 'Group Created Successfully', group });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Add a dummy user to an existing group (admin only)
groupRouter.post(
    '/add-dummy/:groupId',
    userAuth,
    validate({ body: schema.addDummyBody, params: schema.groupParams }),
    async (req, res) => {
        try {
            const { groupId } = req.params;
            const { name } = req.body;
            const loggedInUser = req.user;

            if (!loggedInUser) {
                return res.status(401).json({ message: 'You are not authorized, please login' });
            }

            if (!name || !name.trim()) {
                return res.status(400).json({ message: 'Dummy user name is required' });
            }

            // ✅ Fixed: was Group.findByOne (typo bug) — corrected to Group.findOne
            const group = await Group.findOne({ _id: groupId, isDeleted: false });
            if (!group) {
                return res.status(404).json({ message: 'Group Not Found' });
            }

            if (String(group.createdBy) !== String(loggedInUser._id)) {
                return res.status(403).json({ message: 'Only admin can add dummy users' });
            }

            // Case-insensitive duplicate check
            const exists = group.dummyMembers.some((d) => d.name.toLowerCase() === name.trim().toLowerCase());
            if (exists) {
                return res.status(400).json({ message: 'A dummy user with this name already exists in the group' });
            }

            group.dummyMembers.push({ name: name.trim(), createdBy: loggedInUser._id });
            await group.save();

            await logEvent({
                action: 'DUMMY_USER_ADDED',
                description: 'Dummy user added to group',
                performedBy: loggedInUser._id,
                group: group._id,
                meta: { dummyName: name.trim() },
            });

            res.status(200).json({ message: 'Dummy user added successfully', dummyMembers: group.dummyMembers });
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    },
);

// Remove a dummy user from group (admin only)
groupRouter.delete(
    '/remove-dummy/:groupId/:dummyId',
    userAuth,
    validate({ params: schema.removeDummyParams }),
    async (req, res) => {
        try {
            const { groupId, dummyId } = req.params;
            const loggedInUser = req.user;

            if (!loggedInUser) {
                return res.status(401).json({ message: 'You are not authorized, please login' });
            }

            const group = await Group.findOne({ _id: groupId, isDeleted: false });
            if (!group) {
                return res.status(404).json({ message: 'Group Not Found' });
            }

            if (String(group.createdBy) !== String(loggedInUser._id)) {
                return res.status(403).json({ message: 'Only admin can remove dummy users' });
            }

            const dummyExists = group.dummyMembers.some((d) => String(d._id) === String(dummyId));
            if (!dummyExists) {
                return res.status(404).json({ message: 'Dummy user not found in this group' });
            }

            const guest = group.dummyMembers.find((d) => String(d._id) === String(dummyId));
            const guestNet = await netFor(group, `d:${guest._id}`);
            if (Math.abs(guestNet) >= 0.01) {
                return res.status(409).json({ message: balanceBlockMessage(guest.name, guestNet), balance: guestNet });
            }

            group.dummyMembers = group.dummyMembers.filter((d) => String(d._id) !== String(dummyId));
            await group.save();

            res.status(200).json({ message: 'Dummy user removed successfully', dummyMembers: group.dummyMembers });
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    },
);

const searchLimiter = rateLimit({
    name: 'search-user',
    windowMs: 60 * 1000,
    max: 30,
    keyFn: (req) => (req.user ? String(req.user._id) : null),
    message: 'Too many searches. Please slow down.',
});

groupRouter.get(
    '/searchUser/:query?',
    userAuth,
    searchLimiter,
    validate({ params: schema.searchParams, query: schema.searchQuery }),
    async (req, res) => {
        try {
            const loggedInUser = req.user;
            const searchQuery = String(req.params.query || req.query.query || '')
                .trim()
                .slice(0, 100);

            if (!loggedInUser) {
                return res.status(401).json({ message: 'You are not authorized, please login' });
            }

            if (searchQuery.length < 2) {
                return res.status(200).json({ message: 'Type at least 2 characters to search', users: [], user: null });
            }

            // Escape user input so it is matched literally (no regex injection / ReDoS).
            const searchRegex = new RegExp(escapeRegex(searchQuery), 'i');
            const users = await User.find({
                _id: { $ne: loggedInUser._id },
                $or: [{ firstName: searchRegex }, { lastName: searchRegex }, { email: searchRegex }],
            })
                .select('_id firstName lastName email profile')
                .limit(15);

            if (!users || users.length === 0) {
                return res.status(200).json({ message: 'No users found matching query', users: [], user: null });
            }

            res.status(200).json({ message: 'Users found successfully', users, user: users[0] });
        } catch (error) {
            console.error('User search failed:', error.message);
            res.status(500).json({ message: 'Search failed, please try again' });
        }
    },
);

groupRouter.get('/view', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser) {
            return res.status(401).json({ message: 'You are not Authorized, Please Login' });
        }

        const groups = await Group.find({ members: loggedInUser._id, isDeleted: false })
            .lean()
            .populate('createdBy', 'firstName lastName email profile')
            .populate('members', 'firstName lastName email profile');

        res.status(200).json({ message: `You are in ${groups.length} Groups`, groups });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

groupRouter.put(
    '/update/:groupId',
    userAuth,
    validate({ params: schema.groupParams, body: schema.updateBody }),
    async (req, res) => {
        try {
            const loggedInUser = req.user;
            const { groupId } = req.params;
            const { groupName, description, categories } = req.body;

            if (!loggedInUser || !loggedInUser._id) {
                return res.status(401).json({ message: 'You are not Authorized, Please Login' });
            }

            const group = await Group.findById(groupId);
            if (!group || group.isDeleted) {
                return res.status(404).json({ message: 'No Group Found' });
            }

            if (String(group.createdBy) !== String(loggedInUser._id)) {
                return res.status(403).json({ message: 'Only admin can update the group' });
            }

            if (typeof groupName !== 'string' || !groupName.trim() || groupName.length > 100) {
                return res.status(400).json({ message: 'Group name is required (max 100 characters)' });
            }
            if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
                return res.status(400).json({ message: 'Group description must be text (max 500 characters)' });
            }
            if (description !== undefined && !description.trim()) {
                return res.status(400).json({ message: 'Group description is required' });
            }
            const name = groupName.trim();
            if (await findOwnGroupWithName(loggedInUser._id, name, group._id)) {
                return res.status(409).json({ message: DUPLICATE_NAME });
            }

            group.groupName = name;
            if (description !== undefined) group.description = description.trim();

            // Preserve existing categories so old expenses are never corrupted
            const existingCats = group.categories || [];
            const incomingCats = Array.isArray(categories)
                ? categories.map((c) => String(c).trim()).filter(Boolean)
                : [];
            const mergedCategories = Array.from(new Set([...existingCats, ...incomingCats]));
            group.categories = mergedCategories;

            await group.save();

            await logEvent({
                action: 'GROUP_UPDATED',
                description: 'Group updated successfully',
                performedBy: loggedInUser._id,
                group: group._id,
                meta: { updatedGroupName: group.groupName },
            });

            res.status(200).json({ message: 'Group updated Successfully', group });
        } catch (error) {
            res.status(500).json({ message: error.message });
        }
    },
);

groupRouter.post(
    '/remove-user/:groupId/:userId',
    userAuth,
    validate({ params: schema.removeUserParams }),
    async (req, res) => {
        try {
            const loggedInUser = req.user;
            const { groupId, userId } = req.params;

            if (!loggedInUser || !loggedInUser._id) {
                return res.status(401).json({ message: 'You are not Authorized, please Login' });
            }

            const group = await Group.findOne({ _id: groupId, isDeleted: false });
            if (!group) {
                return res.status(404).json({ message: 'No Group Found' });
            }

            if (group.createdBy.toString() !== loggedInUser._id.toString()) {
                return res.status(403).json({ message: 'Only Admin can remove any user' });
            }

            if (!group.members.some((m) => m.toString() === userId)) {
                return res.status(404).json({ message: "User doesn't exist in the Group" });
            }

            const user = await User.findById(userId);
            if (!user) {
                return res.status(404).json({ message: 'User not found' });
            }

            if (user._id.toString() === group.createdBy.toString()) {
                return res.status(400).json({ message: 'Admin cannot be removed' });
            }

            const memberNet = await netFor(group, `u:${user._id}`);
            if (Math.abs(memberNet) >= 0.01) {
                return res.status(409).json({
                    message: balanceBlockMessage(`${user.firstName} ${user.lastName || ''}`.trim(), memberNet),
                    balance: memberNet,
                });
            }

            await withTransaction((session) => removeMember(group, user._id, { session }));

            await logEvent({
                action: 'USER_REMOVED_FROM_GROUP',
                description: 'User removed from Group successfully',
                performedBy: loggedInUser._id,
                targetUser: user._id,
                group: group._id,
                meta: {
                    groupName: group.groupName,
                    removedUser: `${user.firstName} ${user.lastName}`,
                    removedUserEmail: user.email,
                },
            });
            await notifyRemoved({ group, removedUserId: user._id, actor: loggedInUser });

            res.status(200).json({
                message: `${user.firstName} has been removed`,
                groupId,
                userId,
                removedAt: new Date().toISOString(),
            });
        } catch (error) {
            res.status(500).json({ message: error?.message });
        }
    },
);

// ─── LEAVE GROUP (#12) ───────────────────────────────────────────────────────
// Any member may leave once their balance is settled. When the owner leaves,
// the member they choose (newOwnerId) takes over, or by default the member who
// has been in the group longest.
groupRouter.post(
    '/leave/:groupId',
    userAuth,
    validate({ params: schema.groupParams, body: schema.leaveBody }),
    async (req, res) => {
        try {
            const me = req.user;
            const access = await assertGroupMember(req.params.groupId, me._id);
            if (!access.group) {
                return res.status(access.status).json({ message: access.message });
            }
            const group = access.group;
            const newOwnerId = req.body?.newOwnerId ? String(req.body.newOwnerId) : null;

            const net = await netFor(group, `u:${me._id}`);
            if (Math.abs(net) >= 0.01) {
                const message =
                    net > 0
                        ? `You are still owed ₹${net} in this group. Settle up before leaving.`
                        : `You still owe ₹${Math.abs(net)} in this group. Settle up before leaving.`;
                return res.status(409).json({ message, balance: net });
            }

            let result;
            try {
                result = await withTransaction(async (session) => {
                    const fresh = await Group.findOne({ _id: group._id, isDeleted: false }).session(session);
                    if (!fresh) throw new MembershipError(404, 'Group Not Found');
                    return { ...(await removeMember(fresh, me._id, { session, newOwnerId })), group: fresh };
                });
            } catch (error) {
                if (error instanceof MembershipError) return res.status(error.status).json({ message: error.message });
                throw error;
            }

            await logEvent({
                action: 'USER_LEFT_GROUP',
                description: 'User left the group',
                performedBy: me._id,
                group: group._id,
                meta: { groupName: group.groupName, newOwner: result.newOwnerId },
            });
            await notifyMemberLeft({ group: result.group, leaver: me, newOwnerId: result.newOwnerId });

            res.status(200).json({
                message: `You left ${group.groupName}`,
                groupId: String(group._id),
                newOwnerId: result.newOwnerId,
            });
        } catch (error) {
            console.error('Leave group failed:', error.message);
            res.status(500).json({ message: 'Failed to leave the group. Please try again.' });
        }
    },
);

groupRouter.delete('/delete/:groupId', userAuth, validate({ params: schema.groupParams }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { groupId } = req.params;

        if (!loggedInUser || !loggedInUser._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please login Again' });
        }

        const group = await Group.findOne({ _id: groupId, isDeleted: false });
        if (!group) {
            return res.status(404).json({ message: 'No Group Found' });
        }

        const isCreator = String(loggedInUser._id) === String(group.createdBy);
        if (!isCreator) {
            return res.status(403).json({ message: 'Only the group owner can delete this group' });
        }

        group.isDeleted = true;
        await group.save();

        // #13 (D3): the group's pending invitations can't be accepted any more.
        const pending = await Invitation.find({ groupId: group._id, status: 'pending' }).select('_id invitedTo').lean();
        if (pending.length) {
            await Invitation.updateMany({ _id: { $in: pending.map((i) => i._id) } }, { $set: { status: 'cancelled' } });
            await withdrawInvites(pending);
        }
        await notifyGroupDeleted({ group, actor: loggedInUser });

        await logEvent({
            action: 'GROUP_DELETED',
            description: 'Group deleted by owner',
            performedBy: loggedInUser._id,
            group: group._id,
            meta: { groupName: group.groupName },
        });

        res.status(200).json({
            message: 'Group deleted successfully',
            group,
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

module.exports = groupRouter;
