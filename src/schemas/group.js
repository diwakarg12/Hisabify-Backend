const { z, rule, objectId, optText, optMonth } = require('./common');

const GROUP_ID = 'Invalid Group ID';
const groupParams = z.object({ groupId: objectId(GROUP_ID) });
const monthQuery = z.object({ month: optMonth('month must look like YYYY-MM') });

const NAME_MESSAGE = 'Group name is required (max 100 characters)';
const DESCRIPTION_MESSAGE = 'Group description must be text (max 500 characters)';
const categories = z
    .array(z.union([z.string().max(100), z.number().finite()]))
    .max(100)
    .nullable()
    .optional();

// Same checks and order as the route had before #14.
const createBody = z.object({
    groupName: rule(NAME_MESSAGE, (v) => typeof v === 'string' && !!v.trim() && v.length <= 100),
    description: rule(DESCRIPTION_MESSAGE, (v) => typeof v === 'string' && v.length <= 500).superRefine((v, ctx) => {
        if (typeof v === 'string' && v.length <= 500 && !v.trim()) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Group description is required' });
        }
    }),
    dummyMembers: z
        .array(z.any(), { invalid_type_error: 'Guest member names must be non-empty text' })
        .max(100)
        .refine(
            (list) => list.every((n) => typeof n === 'string' && !!n.trim() && n.length <= 100),
            'Guest member names must be non-empty text',
        )
        .optional(),
    categories,
});

// The owner check runs first in the handler, so these are type checks only;
// the handler keeps its messages for an empty name or description.
const updateBody = z.object({
    groupName: optText(1000),
    description: optText(1000),
    categories,
});

const addDummyBody = z.object({
    name: rule('Dummy user name is required', (v) => typeof v === 'string' && !!v.trim() && v.length <= 100),
});

const removeDummyParams = z.object({ groupId: objectId(GROUP_ID), dummyId: objectId('Invalid guest ID') });
const removeUserParams = z.object({ groupId: objectId(GROUP_ID), userId: objectId('Invalid user ID') });

const searchParams = z.object({ query: z.string().max(1000).optional() });
const searchQuery = z.object({ query: z.string().max(1000).optional() });

// removeMember checks that the new owner is a member.
const leaveBody = z.object({ newOwnerId: optText(64) });

module.exports = {
    groupParams,
    monthQuery,
    createBody,
    updateBody,
    addDummyBody,
    removeDummyParams,
    removeUserParams,
    searchParams,
    searchQuery,
    leaveBody,
};
