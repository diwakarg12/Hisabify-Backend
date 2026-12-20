const { z, objectId, optText, textOrNumber, party } = require('./common');

const MAX_IMAGE_FIELD = 15 * 1024 * 1024; // old apps send receipts as data URIs

const optionalGroupParams = z.object({ groupId: objectId('Invalid Group ID').optional() });
const expenseParams = z.object({ expenseId: objectId('Invalid expense ID') });

// The handler checks the amount, the date, who paid and the split, with its
// own messages (money.js, dates.js, expenseParties.js). Here: types only.
const common = {
    description: optText(500),
    category: optText(100),
    date: optText(64),
    receiptImage: optText(MAX_IMAGE_FIELD),
    splitwith: z.array(party).max(500).nullable().optional(),
    paidBy: party.nullable().optional(),
    settlementTo: party.nullable().optional(),
    moveToLendBorrow: z.boolean().nullable().optional(),
};

// Old apps send the payer of a group expense as createdBy.
const addBody = z.object({
    ...common,
    amount: textOrNumber(64).nullable().optional(),
    type: optText(20),
    createdBy: optText(64),
});

// The amount can't be changed, so it is not read (and dropped).
const editBody = z.object(common);

const listQuery = z.object({ month: z.string({ invalid_type_error: 'Month must be YYYY-MM' }).max(20).optional() });

module.exports = { optionalGroupParams, expenseParams, addBody, editBody, listQuery };
