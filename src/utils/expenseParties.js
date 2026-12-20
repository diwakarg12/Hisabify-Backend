const mongoose = require('mongoose');
const User = require('../models/user.model');
const { isGroupMember } = require('./groupAccess');

// A "party" is anyone who can pay or receive money in a group: a real member
// (user) or a guest (dummy member). It is stored on Expense.paidBy and
// Expense.settlementTo as { user, dummyId, name }.

class PartyError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const idStr = (v) => (v ? String(v._id || v) : null);

const isGuestOf = (group, dummyId) =>
    !!dummyId && (group?.dummyMembers || []).some((d) => String(d._id) === String(dummyId));

const guestOf = (group, dummyId) => (group?.dummyMembers || []).find((d) => String(d._id) === String(dummyId)) || null;

// Validates a client-supplied party ({ userId } or { dummyId }) against the
// group's CURRENT members/guests and returns the shape stored in the DB.
const partyFromInput = (group, input, label = 'Person') => {
    if (!input || typeof input !== 'object') {
        throw new PartyError(400, `${label} is required`);
    }
    const userId = input.userId || input.user || null;
    const dummyId = input.dummyId || null;
    if (userId && dummyId) {
        throw new PartyError(400, `${label} must be either a member or a guest`);
    }
    if (userId) {
        if (!mongoose.Types.ObjectId.isValid(String(userId)) || !isGroupMember(group, userId)) {
            throw new PartyError(400, `${label} must be a member of this group`);
        }
        return { user: new mongoose.Types.ObjectId(String(userId)), dummyId: null, name: null };
    }
    if (dummyId) {
        const guest = mongoose.Types.ObjectId.isValid(String(dummyId)) ? guestOf(group, dummyId) : null;
        if (!guest) {
            throw new PartyError(400, `${label} must be a guest of this group`);
        }
        return { user: null, dummyId: guest._id, name: guest.name };
    }
    throw new PartyError(400, `${label} is required`);
};

const partyKey = (p) => (p?.user ? `u:${idStr(p.user)}` : p?.dummyId ? `d:${idStr(p.dummyId)}` : null);

const sameParty = (a, b) => !!a && !!b && partyKey(a) === partyKey(b);

// Who paid, for any expense document (new or legacy).
// New docs store paidBy. Legacy docs: the old form stored the payer in
// createdFor (recorder in createdBy); newer clients stored the payer in both.
// So createdFor is the best legacy source, then createdBy. A legacy payer id
// may be a guest id (older clients sent guest ids as createdBy/createdFor).
const resolvePayer = (expense, group) => {
    const stored = expense.paidBy;
    if (stored && (stored.user || stored.dummyId)) {
        return { user: stored.user || null, dummyId: stored.dummyId || null, name: stored.name || null };
    }
    // Use the raw ids captured before populate(): populating a guest id or a
    // deleted user's id yields null and would lose the reference.
    const raw = expense.__rawRefs || expense;
    const legacyId = idStr(raw.createdFor) || idStr(raw.createdBy);
    if (legacyId && isGuestOf(group, legacyId)) {
        const guest = guestOf(group, legacyId);
        return { user: null, dummyId: guest._id, name: guest.name };
    }
    return { user: legacyId, dummyId: null, name: null };
};

const LEGACY_SETTLEMENT = /^Settlement: .+ settled with .+$/;

// type for any expense document (legacy settlements were ordinary expenses
// with a "Settlement: X settled with Y" description and a one-person split).
const resolveType = (expense, splitDoc) => {
    if (expense.type === 'settlement' || expense.type === 'expense') return expense.type;
    const splits = splitDoc?.splits || [];
    if (LEGACY_SETTLEMENT.test(expense.description || '') && splits.length === 1) return 'settlement';
    return 'expense';
};

const resolveSettlementTo = (expense, splitDoc) => {
    const stored = expense.settlementTo;
    if (stored && (stored.user || stored.dummyId)) {
        return { user: stored.user || null, dummyId: stored.dummyId || null, name: stored.name || null };
    }
    const only = (splitDoc?.splits || [])[0];
    if (!only) return null;
    return { user: only.user || null, dummyId: only.dummyId || null, name: only.name || null };
};

// Turns a stored/resolved party into what the client renders.
const presentParty = (party, group, usersById) => {
    if (!party) return null;
    if (party.dummyId) {
        const guest = guestOf(group, party.dummyId);
        return {
            key: `d:${idStr(party.dummyId)}`,
            userId: null,
            dummyId: idStr(party.dummyId),
            name: guest?.name || party.name || 'Former guest',
            isGuest: true,
            isFormer: !guest,
        };
    }
    const uid = idStr(party.user);
    const user = uid ? usersById.get(uid) : null;
    const name = user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Member' : 'Former member';
    return {
        key: `u:${uid}`,
        userId: uid,
        dummyId: null,
        name,
        isGuest: false,
        isFormer: !user || !isGroupMember(group, uid),
    };
};

const loadUsers = async (ids) => {
    const unique = [...new Set(ids.filter((id) => id && mongoose.Types.ObjectId.isValid(id)))];
    if (unique.length === 0) return new Map();
    const users = await User.find({ _id: { $in: unique } })
        .select('firstName lastName email profile')
        .lean();
    return new Map(users.map((u) => [String(u._id), u]));
};

// Adds paidBy, type, settlementTo and addedBy to group expense rows (lean
// objects that already carry splitInfo). Works for new and legacy documents.
// Rows should carry __rawRefs ({ createdBy, createdFor } before populate).
const enrichGroupExpenses = async (rows, group) => {
    const resolved = rows.map((row) => {
        const payer = resolvePayer(row, group);
        const type = resolveType(row, row.splitInfo);
        const to = type === 'settlement' ? resolveSettlementTo(row, row.splitInfo) : null;
        return { row, payer, type, to };
    });
    const userIds = [];
    resolved.forEach(({ row, payer, to }) => {
        if (payer?.user) userIds.push(idStr(payer.user));
        if (to?.user) userIds.push(idStr(to.user));
        const recorder = (row.__rawRefs || row).createdBy;
        if (recorder) userIds.push(idStr(recorder));
    });
    const usersById = await loadUsers(userIds);

    return resolved.map(({ row, payer, type, to }) => {
        const { __rawRefs, ...rest } = row;
        const recorder = (__rawRefs || row).createdBy;
        return {
            ...rest,
            type,
            paidBy: presentParty(payer, group, usersById),
            settlementTo: type === 'settlement' ? presentParty(to, group, usersById) : null,
            addedBy: presentParty({ user: recorder?._id || recorder }, group, usersById),
        };
    });
};

// Edit/delete rule: the person who added the record or the person who paid.
// The group owner may step in only when neither of them is still in the group.
const canModifyExpense = (expense, group, userId) => {
    const me = String(userId);
    const recorder = idStr(expense.createdBy);
    const payer = resolvePayer(expense, group);
    const payerUser = idStr(payer.user);

    if (me === recorder || (payerUser && me === payerUser))
        return { allowed: true, role: me === recorder ? 'recorder' : 'payer' };

    const recorderActive = recorder && isGroupMember(group, recorder);
    const payerActive = payerUser && isGroupMember(group, payerUser);
    if (String(group.createdBy) === me && !recorderActive && !payerActive) {
        return { allowed: true, role: 'owner' };
    }
    return { allowed: false };
};

module.exports = {
    PartyError,
    partyFromInput,
    partyKey,
    sameParty,
    resolvePayer,
    resolveType,
    resolveSettlementTo,
    presentParty,
    loadUsers,
    enrichGroupExpenses,
    canModifyExpense,
    idStr,
    isGuestOf,
    guestOf,
};
