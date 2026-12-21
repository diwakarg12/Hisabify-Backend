// Lend & Borrow helpers (#5).
//
// New records live in the LendBorrow collection: "`from` gave money to `to`".
// Old records are personal Expenses with category lentMoney/borrowedMoney (or,
// very old ones, a "Lent to X" / "Borrowed from X" description). They are read
// as they are and converted only when their owner edits one.
//
// client/src/helpers/lendBorrow.js mirrors isLegacyLendBorrow: keep in sync.

const { toPaise } = require('./money');

class LendBorrowError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const idStr = (v) => (v ? String(v._id || v) : null);

const LEGACY_CATEGORIES = ['lentMoney', 'borrowedMoney'];
// Whole word at the start: "Lent to Rahul", "Borrowed 500". Not "Lentils",
// "Talent show" or "Excellent dosa".
const LEGACY_PREFIX = /^\s*(?:lent|borrowed)\s+\S/i;

const NOTE_MAX = 200;
const NAME_MAX = 60;

// True for an old-style lend/borrow row (a personal Expense).
const isLegacyLendBorrow = (exp) => {
    if (!exp || exp.groupId || exp.isPersonal === false) return false;
    if (LEGACY_CATEGORIES.includes(exp.category)) return true;
    return LEGACY_PREFIX.test(String(exp.description || ''));
};

// Old row → { direction, name, note }. The category decides the direction
// when it is set (the old code also looked for "lent" anywhere in the text,
// so "Clement" read as a loan given).
const parseLegacy = (exp) => {
    const desc = String(exp?.description || '');
    let direction;
    if (exp?.category === 'lentMoney') direction = 'lent';
    else if (exp?.category === 'borrowedMoney') direction = 'borrowed';
    else direction = /^\s*lent\b/i.test(desc) ? 'lent' : 'borrowed';

    const raw = desc
        .replace(/^\s*Lent to\s+/i, '')
        .replace(/^\s*Borrowed from\s+/i, '')
        .replace(/^\s*Lent\s+/i, '')
        .replace(/^\s*Borrowed\s+/i, '')
        .trim();

    let name = raw;
    let note = '';
    if (raw.includes(' (')) {
        const parts = raw.split(' (');
        name = parts[0];
        note = parts.slice(1).join(' (').replace(/\)$/, '');
    } else if (raw.includes(' - ')) {
        const parts = raw.split(' - ');
        name = parts[0];
        note = parts.slice(1).join(' - ');
    }
    name = name.trim() || 'General Contact';
    return { direction, name, note: note.trim() };
};

// Contact key: one per account, or one per (lower-cased) name.
const contactKeyFor = ({ userId, name }) =>
    userId
        ? `u:${userId}`
        : `n:${String(name || '')
              .trim()
              .toLowerCase()}`;

// Digits only, with the country code: 10 digits → India (+91); a leading 0
// on 11 digits is the trunk prefix. Returns null for empty input.
const normalizePhone = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    let digits = String(raw).replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    if (digits.length === 10) digits = `91${digits}`;
    if (digits.length < 11 || digits.length > 15) {
        throw new LendBorrowError(400, 'Phone number must have 10 digits, or a country code and the number');
    }
    return digits;
};

// The forms a phone may have been stored in on a User (signup kept it as
// typed; the profile form requires "+<country><number>").
const phoneCandidates = (raw) => {
    const n = normalizePhone(raw);
    if (!n) return [];
    const out = new Set([`+${n}`, n, String(raw).trim()]);
    if (n.startsWith('91') && n.length === 12) {
        const local = n.slice(2);
        out.add(local);
        out.add(`0${local}`);
        out.add(`+91 ${local}`);
        out.add(`+91-${local}`);
    }
    return [...out];
};

const cleanNote = (note) => {
    if (note === undefined || note === null) return '';
    if (typeof note !== 'string') throw new LendBorrowError(400, 'Note must be text');
    const t = note.trim();
    if (t.length > NOTE_MAX) throw new LendBorrowError(400, `Note can be at most ${NOTE_MAX} characters`);
    return t;
};

const cleanName = (name) => {
    const t = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
    if (!t) throw new LendBorrowError(400, 'Person name is required');
    if (t.length > NAME_MAX) throw new LendBorrowError(400, `Name can be at most ${NAME_MAX} characters`);
    return t;
};

// The User model fills `profile` with a stock picture; that is not their photo,
// so the client shows initials instead (#16).
const STOCK_PHOTO = /^https:\/\/cdn\.vectorstock\.com\//;
const ownPhoto = (u) => (u?.profile && !STOCK_PHOTO.test(u.profile) ? u.profile : null);

const fullNameOf = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'A member' : null);

// One record as user `meId` sees it. `users` maps id → { firstName, lastName, profile }
// (current names), `groups` maps id → groupName. Returns null if meId is not
// on the record.
const viewFor = (rec, meId, users = new Map(), groups = new Map()) => {
    const me = String(meId);
    const iAmFrom = idStr(rec.from?.user) === me;
    const iAmTo = idStr(rec.to?.user) === me;
    if (!iAmFrom && !iAmTo) return null;
    const other = iAmFrom ? rec.to : rec.from;
    const otherId = idStr(other?.user);
    const otherUser = otherId ? users.get(otherId) : null;
    const name = otherId ? fullNameOf(otherUser) || other.name || 'Former member' : other?.name || 'Someone';
    const createdById = idStr(rec.createdBy);
    const createdByName = createdById === me ? null : fullNameOf(users.get(createdById)) || name;
    const linked =
        rec.source?.kind === 'settlement'
            ? {
                  groupId: idStr(rec.source.groupId),
                  groupName: groups.get(idStr(rec.source.groupId)) || 'a group',
                  expenseId: idStr(rec.source.expenseId),
              }
            : null;
    return {
        id: idStr(rec._id),
        kind: 'record',
        direction: iAmFrom ? 'lent' : 'borrowed',
        amount: rec.amount,
        amountPaise: Number.isSafeInteger(rec.amountPaise) ? rec.amountPaise : toPaise(rec.amount),
        date: String(rec.date || '').slice(0, 10),
        note: rec.note || '',
        counterparty: {
            key: contactKeyFor({ userId: otherId, name }),
            userId: otherId,
            name,
            phone: other?.phone || null,
            // Profile photo of a contact with a live account (#16), else null.
            photo: ownPhoto(otherUser),
            hasAccount: !!otherId,
            accountDeleted: !!otherId && !otherUser,
        },
        shared: !!otherId,
        createdByMe: createdById === me,
        createdByName,
        canEdit: !linked,
        canDelete: !linked,
        linked,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
    };
};

// An old Expense row as its owner sees it.
const legacyView = (exp) => {
    const { direction, name, note } = parseLegacy(exp);
    return {
        id: idStr(exp._id),
        kind: 'legacy',
        direction,
        amount: exp.amount,
        amountPaise: Number.isSafeInteger(exp.amountPaise) ? exp.amountPaise : toPaise(exp.amount),
        date: String(exp.date || '').slice(0, 10),
        note,
        counterparty: {
            key: contactKeyFor({ name }),
            userId: null,
            name,
            phone: null,
            photo: null,
            hasAccount: false,
            accountDeleted: false,
        },
        shared: false,
        createdByMe: true,
        createdByName: null,
        canEdit: true,
        canDelete: true,
        linked: null,
        createdAt: exp.createdAt,
        updatedAt: exp.updatedAt,
    };
};

// A group party ({ user } member or { dummyId, name } guest) as a record side.
const partyFromGroupParty = (party, group, names = new Map()) => {
    if (party?.user) {
        const id = idStr(party.user);
        return { user: party.user, name: names.get(id) || null, phone: null };
    }
    if (party?.dummyId) {
        const guest = (group?.dummyMembers || []).find((d) => idStr(d._id) === idStr(party.dummyId));
        return { user: null, name: guest?.name || party.name || 'A guest', phone: null };
    }
    throw new LendBorrowError(400, 'Invalid person in settlement');
};

// "A pays B ₹X" moved to Lend & Borrow means B lent ₹X to A: from = the
// receiver, to = the payer. Two guests can't have a record (no account).
const settlementSides = (payer, receiver, group, names) => {
    if (!payer?.user && !receiver?.user) {
        throw new LendBorrowError(400, "Can't move a settlement between two guests to Lend & Borrow");
    }
    return {
        from: partyFromGroupParty(receiver, group, names),
        to: partyFromGroupParty(payer, group, names),
    };
};

const settlementNote = (groupName, description) => {
    const extra = description && description !== 'Settlement' ? `: ${description}` : '';
    return `Settlement in ${groupName}${extra}`.slice(0, NOTE_MAX);
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const formatDay = (ymd) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
    return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
};

module.exports = {
    LendBorrowError,
    LEGACY_CATEGORIES,
    LEGACY_PREFIX,
    NOTE_MAX,
    NAME_MAX,
    isLegacyLendBorrow,
    parseLegacy,
    contactKeyFor,
    normalizePhone,
    phoneCandidates,
    cleanNote,
    cleanName,
    viewFor,
    legacyView,
    partyFromGroupParty,
    settlementSides,
    settlementNote,
    formatDay,
    idStr,
};
