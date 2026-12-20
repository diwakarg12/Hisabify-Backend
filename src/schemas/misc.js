// Schemas for the smaller routers: invites, notifications, contact messages,
// lend/borrow, uploads, live updates and export.
const { z, rule, objectId, optText, textOrNumber } = require('./common');

// ─── Invites ─────────────────────────────────────────────────────────────────
const INVALID_INVITE = 'Invalid group or user';
const inviteSendParams = z.object({ groupId: objectId(INVALID_INVITE) });
const inviteSendBody = z.object({ invitedTo: objectId(INVALID_INVITE) });
const inviteGroupParams = z.object({ groupId: objectId('Invalid Group ID') });
// :groupId is kept in the URL for old clients but never read.
const inviteReviewParams = z.object({
    status: z.enum(['accepted', 'rejected', 'cancelled'], { errorMap: () => ({ message: 'Invalid status' }) }),
    requestId: objectId('Invalid invitation'),
    groupId: z.string().max(64),
});

// ─── Notifications ───────────────────────────────────────────────────────────
const MAX_PAGE_SIZE = 50;
const notificationParams = z.object({ id: objectId('Invalid notification') });
const notificationListQuery = z.object({
    before: rule(
        'Invalid "before" date',
        (v) => v === undefined || (typeof v === 'string' && v.length <= 64 && !Number.isNaN(new Date(v).getTime())),
    ),
    limit: rule(
        `"limit" must be 1 to ${MAX_PAGE_SIZE}`,
        (v) =>
            v === undefined ||
            (typeof v === 'string' && Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= MAX_PAGE_SIZE),
    ),
});

// ─── Contact messages ────────────────────────────────────────────────────────
const MAX_TITLE = 150;
const MAX_MESSAGE = 5000;
const messageSendBody = z.object({
    title: rule(
        `Title is required (max ${MAX_TITLE} characters)`,
        (v) => typeof v === 'string' && !!v.trim() && v.trim().length <= MAX_TITLE,
    ),
    message: rule(
        `Message is required (max ${MAX_MESSAGE} characters)`,
        (v) => typeof v === 'string' && !!v.trim() && v.trim().length <= MAX_MESSAGE,
    ),
});
const messageParams = z.object({ id: objectId('Invalid message ID') });

// ─── Lend & Borrow ───────────────────────────────────────────────────────────
// The handler checks names, phones, amounts and dates with its own messages.
const DIRECTION = 'Choose whether you lent or borrowed';
const counterparty = z.object(
    {
        userId: optText(64),
        name: optText(500),
        phone: textOrNumber(40).nullable().optional(),
    },
    { invalid_type_error: 'Choose who the money is with' },
);
const lendBorrowAddBody = z.object({
    direction: rule(DIRECTION, (v) => v === 'lent' || v === 'borrowed'),
    amount: textOrNumber(64).nullable().optional(),
    counterparty: counterparty.nullable().optional(),
    date: optText(64),
    note: optText(5000),
});
// The amount is locked, so it is not read (and dropped).
const lendBorrowEditBody = z.object({
    direction: optText(20),
    counterparty: counterparty.nullable().optional(),
    date: optText(64),
    note: optText(5000),
});
const lendBorrowParams = z.object({ id: objectId('Invalid record') });
const findPersonQuery = z.object({ email: z.string().max(1000).optional(), phone: z.string().max(100).optional() });

// ─── Uploads, live updates, export ───────────────────────────────────────────
const uploadSignBody = z.object({ kind: optText(20) });
const realtimeAuthBody = z.object({
    socket_id: textOrNumber(100).nullable().optional(),
    channel_name: optText(200),
});
const exportQuery = z.object({
    scope: z.string().max(100).optional(),
    from: z.string().max(20).optional(),
    to: z.string().max(20).optional(),
});

module.exports = {
    inviteSendParams,
    inviteSendBody,
    inviteGroupParams,
    inviteReviewParams,
    notificationParams,
    notificationListQuery,
    messageSendBody,
    messageParams,
    lendBorrowAddBody,
    lendBorrowEditBody,
    lendBorrowParams,
    findPersonQuery,
    uploadSignBody,
    realtimeAuthBody,
    exportQuery,
};
