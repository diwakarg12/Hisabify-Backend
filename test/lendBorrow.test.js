const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const {
    isLegacyLendBorrow,
    parseLegacy,
    normalizePhone,
    phoneCandidates,
    viewFor,
    legacyView,
    partyFromGroupParty,
    settlementSides,
    settlementNote,
    contactKeyFor,
    cleanNote,
    cleanName,
    formatDay,
    LendBorrowError,
} = require('../src/utils/lendBorrow');

const personal = (description, category = 'other') => ({ description, category, isPersonal: true, groupId: null });

// ─── isLegacyLendBorrow: the "lent" substring bug ───────────────────────────
test('isLegacyLendBorrow: category or a whole-word prefix only', () => {
    assert.equal(isLegacyLendBorrow(personal('Rahul', 'lentMoney')), true);
    assert.equal(isLegacyLendBorrow(personal('Landlord (rent)', 'borrowedMoney')), true);
    assert.equal(isLegacyLendBorrow(personal('Lent to Rahul')), true);
    assert.equal(isLegacyLendBorrow(personal('lent Priya')), true);
    assert.equal(isLegacyLendBorrow(personal('Borrowed from Uncle')), true);
    assert.equal(isLegacyLendBorrow(personal('Talent show')), false);
    assert.equal(isLegacyLendBorrow(personal('Excellent dosa')), false);
    assert.equal(isLegacyLendBorrow(personal('Lentils')), false);
    assert.equal(isLegacyLendBorrow(personal('Silent disco')), false);
    assert.equal(isLegacyLendBorrow(personal('Books I borrowed')), false);
    assert.equal(isLegacyLendBorrow(personal('Lent')), false);
    // Category that merely contains the word is not lend/borrow.
    assert.equal(isLegacyLendBorrow(personal('Library', 'Borrowed books')), false);
    // Group rows never are.
    assert.equal(
        isLegacyLendBorrow({
            description: 'Lent to X',
            category: 'lentMoney',
            isPersonal: false,
            groupId: new Types.ObjectId(),
        }),
        false,
    );
    assert.equal(isLegacyLendBorrow(null), false);
});

// ─── parseLegacy ─────────────────────────────────────────────────────────────
test('parseLegacy reads every old format', () => {
    assert.deepEqual(parseLegacy(personal('Rahul (for rent)', 'lentMoney')), {
        direction: 'lent',
        name: 'Rahul',
        note: 'for rent',
    });
    assert.deepEqual(parseLegacy(personal('Uncle - school fees', 'borrowedMoney')), {
        direction: 'borrowed',
        name: 'Uncle',
        note: 'school fees',
    });
    assert.deepEqual(parseLegacy(personal('Lent to Priya')), { direction: 'lent', name: 'Priya', note: '' });
    assert.deepEqual(parseLegacy(personal('Borrowed from Amit (cab)')), {
        direction: 'borrowed',
        name: 'Amit',
        note: 'cab',
    });
    assert.deepEqual(parseLegacy(personal('', 'lentMoney')), { direction: 'lent', name: 'General Contact', note: '' });
    // Category wins over text: "Clement" contains "lent" but was borrowed.
    assert.equal(parseLegacy(personal('Clement', 'borrowedMoney')).direction, 'borrowed');
    // Nested brackets in the note survive.
    assert.equal(parseLegacy(personal('Ravi (trip (Goa))', 'lentMoney')).note, 'trip (Goa)');
});

// ─── phones ──────────────────────────────────────────────────────────────────
test('normalizePhone: digits with country code', () => {
    assert.equal(normalizePhone('98765 43210'), '919876543210');
    assert.equal(normalizePhone('+91-98765-43210'), '919876543210');
    assert.equal(normalizePhone('09876543210'), '919876543210');
    assert.equal(normalizePhone('+44 7911 123456'), '447911123456');
    assert.equal(normalizePhone(''), null);
    assert.equal(normalizePhone(undefined), null);
    assert.throws(() => normalizePhone('12345'), LendBorrowError);
    assert.throws(() => normalizePhone('1234567890123456'), LendBorrowError);
});

test('phoneCandidates covers the stored forms', () => {
    const c = phoneCandidates('9876543210');
    for (const f of ['+919876543210', '919876543210', '9876543210', '09876543210']) assert.ok(c.includes(f), f);
    assert.deepEqual(phoneCandidates(''), []);
});

// ─── viewFor ─────────────────────────────────────────────────────────────────
const A = new Types.ObjectId();
const B = new Types.ObjectId();
const C = new Types.ObjectId();
const users = new Map([
    [String(A), { firstName: 'Asha', lastName: 'K' }],
    [String(B), { firstName: 'Bala', lastName: '', profile: 'https://res.cloudinary.com/x/image/upload/b.jpg' }],
]);

test('viewFor: one shared record reads opposite for each side', () => {
    const rec = {
        _id: new Types.ObjectId(),
        from: { user: A, name: 'Asha K' },
        to: { user: B, name: 'Bala', phone: '919876543210' },
        amount: 500,
        amountPaise: 50000,
        date: '2026-12-16',
        note: 'cab',
        createdBy: A,
    };
    const va = viewFor(rec, A, users);
    const vb = viewFor(rec, B, users);
    assert.equal(va.direction, 'lent');
    assert.equal(vb.direction, 'borrowed');
    assert.equal(va.counterparty.key, `u:${B}`);
    assert.equal(va.counterparty.name, 'Bala');
    assert.equal(va.counterparty.phone, '919876543210');
    assert.equal(vb.counterparty.name, 'Asha K');
    assert.equal(vb.counterparty.phone, null);
    assert.equal(va.shared, true);
    assert.equal(va.createdByMe, true);
    assert.equal(vb.createdByMe, false);
    assert.equal(vb.createdByName, 'Asha K');
    assert.equal(viewFor(rec, C, users), null);
    // #16: the contact's profile photo, only when they have one.
    assert.equal(va.counterparty.photo, 'https://res.cloudinary.com/x/image/upload/b.jpg');
    assert.equal(vb.counterparty.photo, null);
});

test('viewFor: private, former member and linked records', () => {
    const priv = {
        _id: new Types.ObjectId(),
        from: { user: null, name: 'Ravi ' },
        to: { user: A },
        amount: 1,
        amountPaise: 100,
        date: '2026-12-01',
        createdBy: A,
    };
    const v = viewFor(priv, A, users);
    assert.equal(v.direction, 'borrowed');
    assert.equal(v.shared, false);
    assert.equal(v.counterparty.key, 'n:ravi');

    const gone = {
        _id: new Types.ObjectId(),
        from: { user: A },
        to: { user: C, name: 'Old Name' },
        amount: 1,
        amountPaise: 100,
        createdBy: A,
    };
    const g = viewFor(gone, A, users);
    assert.equal(g.counterparty.name, 'Old Name');
    assert.equal(g.counterparty.accountDeleted, true);
    assert.equal(g.counterparty.photo, null);
    // The model's stock picture is not a photo.
    const stock = new Map([
        [String(C), { firstName: 'C', profile: 'https://cdn.vectorstock.com/i/2000v/51/87/x.avif' }],
    ]);
    assert.equal(viewFor(gone, A, stock).counterparty.photo, null);
    assert.equal(v.counterparty.photo, null);

    const gid = new Types.ObjectId();
    const linked = { ...gone, source: { kind: 'settlement', groupId: gid, expenseId: new Types.ObjectId() } };
    const l = viewFor(linked, A, users, new Map([[String(gid), 'Goa trip']]));
    assert.equal(l.linked.groupName, 'Goa trip');
    assert.equal(l.canEdit, false);
    assert.equal(l.canDelete, false);
});

test('legacyView: private, keyed by name, paise from rupees', () => {
    const v = legacyView({
        _id: new Types.ObjectId(),
        ...personal('Rahul (rent)', 'lentMoney'),
        amount: 45.5,
        date: '2026-11-03T10:00:00.000Z',
    });
    assert.equal(v.kind, 'legacy');
    assert.equal(v.amountPaise, 4550);
    assert.equal(v.date, '2026-11-03');
    assert.equal(v.counterparty.key, contactKeyFor({ name: 'Rahul' }));
    assert.equal(v.note, 'rent');
});

// ─── settlements ─────────────────────────────────────────────────────────────
test('settlementSides: receiver lent to payer; guests become names', () => {
    const guestId = new Types.ObjectId();
    const group = { dummyMembers: [{ _id: guestId, name: 'Guest Gita' }] };
    const names = new Map([
        [String(A), 'Asha K'],
        [String(B), 'Bala'],
    ]);
    const s = settlementSides({ user: A }, { user: B }, group, names);
    assert.equal(String(s.from.user), String(B));
    assert.equal(String(s.to.user), String(A));
    assert.equal(s.to.name, 'Asha K');

    const g = settlementSides({ user: null, dummyId: guestId }, { user: A }, group, names);
    assert.equal(g.to.user, null);
    assert.equal(g.to.name, 'Guest Gita');

    assert.throws(
        () => settlementSides({ dummyId: guestId }, { dummyId: new Types.ObjectId(), name: 'X' }, group, names),
        LendBorrowError,
    );
    assert.deepEqual(partyFromGroupParty({ user: A }, group, names), { user: A, name: 'Asha K', phone: null });
});

test('settlementNote, cleanNote, cleanName, formatDay', () => {
    assert.equal(settlementNote('Goa', 'Settlement'), 'Settlement in Goa');
    assert.equal(settlementNote('Goa', 'cash later'), 'Settlement in Goa: cash later');
    assert.equal(cleanNote('  hi '), 'hi');
    assert.equal(cleanNote(undefined), '');
    assert.throws(() => cleanNote('x'.repeat(201)), LendBorrowError);
    assert.equal(cleanName('  Ravi   Kumar '), 'Ravi Kumar');
    assert.throws(() => cleanName('  '), LendBorrowError);
    assert.equal(formatDay('2026-12-16'), '16 Dec 2026');
});
