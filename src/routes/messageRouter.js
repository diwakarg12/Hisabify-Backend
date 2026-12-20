const express = require('express');
const { validate } = require('../middlewares/validate.middleware');
const schema = require('../schemas/misc');
const Message = require('../models/message.model');
const userAuth = require('../middlewares/userAuth.middleware');
const logEvent = require('../utils/logger');
const { isValidId } = require('../utils/groupAccess');

const messageRouter = express.Router();

const MAX_TITLE = 150;
const MAX_MESSAGE = 5000;

messageRouter.post('/send', userAuth, validate({ body: schema.messageSendBody }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser?._id) {
            return res.status(401).json({ message: 'You are not Authorized, Please Login' });
        }

        const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
        const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';

        if (!title || title.length > MAX_TITLE) {
            return res.status(400).json({ message: `Title is required (max ${MAX_TITLE} characters)` });
        }
        if (!message || message.length > MAX_MESSAGE) {
            return res.status(400).json({ message: `Message is required (max ${MAX_MESSAGE} characters)` });
        }

        const result = await Message.create({
            userId: loggedInUser._id,
            title,
            message,
        });

        await logEvent({
            action: 'MESSAGE_SENT',
            description: 'Message sent Successfully',
            performedBy: loggedInUser._id,
            group: null,
            meta: { title },
        });

        res.status(200).json({ message: 'Message sent successfully!', data: result });
    } catch (error) {
        console.error('Send message failed:', error.message);
        res.status(500).json({ message: 'Could not send message, please try again' });
    }
});

messageRouter.delete('/delete/:id', userAuth, validate({ params: schema.messageParams }), async (req, res) => {
    try {
        const loggedInUser = req.user;
        const { id } = req.params;
        if (!loggedInUser?._id) {
            return res.status(401).json({ message: 'user is not Authorized, Please Login' });
        }

        if (!isValidId(id)) {
            return res.status(400).json({ message: 'Invalid message ID' });
        }

        // Users can only delete their own messages.
        const existing = await Message.findOne({ _id: id, userId: loggedInUser._id, isDeleted: false });
        if (!existing) {
            return res.status(404).json({ message: 'No Message Found' });
        }

        existing.isDeleted = true;
        await existing.save();

        res.status(200).json({ message: 'Message Deleted Successfully', data: existing });
    } catch (error) {
        console.error('Delete message failed:', error.message);
        res.status(500).json({ message: 'Something went wrong, please try again' });
    }
});

messageRouter.get('/getAll', userAuth, async (req, res) => {
    try {
        const loggedInUser = req.user;
        if (!loggedInUser?._id) {
            return res.status(401).json({ message: 'user is not Authorized, Please Login' });
        }

        // Only the caller's own messages.
        const messages = await Message.find({ userId: loggedInUser._id, isDeleted: false });

        res.status(200).json({ message: `You Got ${messages.length} messages`, messages });
    } catch (error) {
        console.error('Get messages failed:', error.message);
        res.status(500).json({ message: 'Something went wrong, please try again' });
    }
});

module.exports = messageRouter;
