const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const userAuth = require('../middlewares/userAuth.middleware');
const Notification = require('../models/notification.model');
const Invitation = require('../models/invitation.model');
const { isValidId } = require('../utils/groupAccess');

const notificationRouter = express.Router();

const OLD_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 50;

const unreadCountFor = (userId) => Notification.countDocuments({ recipient: userId, isRead: false });

// Pending invitations to live groups (#13). An invitation to a group deleted
// before #13 can't be accepted, so it isn't counted.
const pendingInvitesFor = async (userId) => {
    const invites = await Invitation.find({ invitedTo: userId, status: 'pending' })
        .select('groupId')
        .populate({ path: 'groupId', select: 'isDeleted' })
        .lean();
    return invites.filter((i) => i.groupId && !i.groupId.isDeleted).length;
};

// GET all notifications for the logged-in user, newest first.
// #13: ?before=<ISO date>&limit=1..50 pages through older ones (with hasMore).
// Without either, the newest 30 as before (old PWAs).
notificationRouter.get('/getAll', userAuth, validate({ query: schema.notificationListQuery }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        const filter = { recipient: loggedInUser._id };

        if (req.query.before !== undefined) {
            const before = new Date(String(req.query.before));
            if (Number.isNaN(before.getTime())) {
                return res.status(400).json({ message: 'Invalid "before" date' });
            }
            filter.createdAt = { $lt: before };
        }

        let limit = OLD_PAGE_SIZE;
        if (req.query.limit !== undefined) {
            limit = Number(req.query.limit);
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
                return res.status(400).json({ message: `"limit" must be 1 to ${MAX_PAGE_SIZE}` });
            }
        }

        const rows = await Notification.find(filter)
            .sort({ createdAt: -1 })
            .limit(limit + 1)
            .populate('sender', 'firstName lastName profile')
            .populate('groupId', 'groupName')
            .populate('invitationId', 'status')
            .lean();

        const hasMore = rows.length > limit;
        const notifications = hasMore ? rows.slice(0, limit) : rows;
        const unreadCount = await unreadCountFor(loggedInUser._id);

        res.status(200).json({
            message: 'Notifications fetched successfully',
            notifications,
            unreadCount,
            hasMore,
        });
    } catch (error) {
        console.error('Notification list failed:', error.message);
        res.status(500).json({ message: 'Could not load notifications, please try again' });
    }
});

// Badge counts (#9; #13 adds pendingInvites): one request for both header badges.
notificationRouter.get('/unread-count', userAuth, async (req, res) => {
    try {
        const [unreadCount, pendingInvites] = await Promise.all([
            unreadCountFor(req.user._id),
            pendingInvitesFor(req.user._id),
        ]);
        res.status(200).json({ unreadCount, pendingInvites });
    } catch (error) {
        console.error('Unread count failed:', error.message);
        res.status(500).json({ message: 'Could not load notifications, please try again' });
    }
});

// Mark single notification as read
notificationRouter.put(
    '/markAsRead/:id',
    userAuth,
    validate({ params: schema.notificationParams }),
    async (req, res) => {
        try {
            const { id } = req.params;
            if (!isValidId(id)) {
                return res.status(400).json({ message: 'Invalid notification' });
            }

            const notification = await Notification.findOneAndUpdate(
                { _id: id, recipient: req.user._id },
                { isRead: true },
                { new: true },
            );
            // Someone else's notification answers the same as a missing one.
            if (!notification) {
                return res.status(404).json({ message: 'Notification not found' });
            }

            res.status(200).json({
                message: 'Notification marked as read',
                notification,
                unreadCount: await unreadCountFor(req.user._id),
            });
        } catch (error) {
            console.error('Mark as read failed:', error.message);
            res.status(500).json({ message: 'Something went wrong, please try again' });
        }
    },
);

// Mark all notifications as read
notificationRouter.put('/markAllRead', userAuth, async (req, res) => {
    try {
        await Notification.updateMany({ recipient: req.user._id, isRead: false }, { isRead: true });

        res.status(200).json({ message: 'All notifications marked as read' });
    } catch (error) {
        console.error('Mark all read failed:', error.message);
        res.status(500).json({ message: 'Something went wrong, please try again' });
    }
});

// Delete all of my read notifications (#13, "Clear read"). Declared before /:id.
notificationRouter.delete('/read', userAuth, async (req, res) => {
    try {
        const result = await Notification.deleteMany({ recipient: req.user._id, isRead: true });
        res.status(200).json({
            message: 'Read notifications cleared',
            deletedCount: result.deletedCount,
            unreadCount: await unreadCountFor(req.user._id),
        });
    } catch (error) {
        console.error('Clear read failed:', error.message);
        res.status(500).json({ message: 'Something went wrong, please try again' });
    }
});

// Delete a notification
notificationRouter.delete('/:id', userAuth, validate({ params: schema.notificationParams }), async (req, res) => {
    try {
        const { id } = req.params;
        if (!isValidId(id)) {
            return res.status(400).json({ message: 'Invalid notification' });
        }

        const result = await Notification.deleteOne({ _id: id, recipient: req.user._id });
        if (result.deletedCount === 0) {
            return res.status(404).json({ message: 'Notification not found' });
        }

        res.status(200).json({
            message: 'Notification deleted successfully',
            unreadCount: await unreadCountFor(req.user._id),
        });
    } catch (error) {
        console.error('Notification delete failed:', error.message);
        res.status(500).json({ message: 'Something went wrong, please try again' });
    }
});

module.exports = notificationRouter;
