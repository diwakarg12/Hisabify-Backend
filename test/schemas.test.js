// Request schemas (#14): what the current client sends passes; junk fails with
// the right field and message.
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../src/schemas/auth');
const profile = require('../src/schemas/profile');
const group = require('../src/schemas/group');
const expense = require('../src/schemas/expense');
const misc = require('../src/schemas/misc');

const ID = '0123456789abcdef01234567';
const ID2 = 'abcdef0123456789abcdef01';
const PW = 'Str0ng!Pass';

const ok = (schema, value) => {
    const r = schema.safeParse(value);
    assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
    return r.data;
};
const fails = (schema, value, message, path) => {
    const r = schema.safeParse(value);
    assert.equal(r.success, false, `expected failure for ${JSON.stringify(value)}`);
    if (message) assert.equal(r.error.issues[0].message, message);
    if (path !== undefined) assert.equal(r.error.issues[0].path.join('.'), path);
};

const signup = {
    firstName: 'Alice',
    lastName: 'Tester',
    email: 'a@b.co',
    phone: '+919876543210',
    gender: 'Female',
    dob: '1995-05-05',
    password: PW,
};

test('signup: a valid form passes and unknown fields are dropped', () => {
    const data = ok(auth.signupBody, { ...signup, isAdmin: true, tokenVersion: 9 });
    assert.equal(data.isAdmin, undefined);
    assert.equal(data.tokenVersion, undefined);
    assert.equal(data.email, 'a@b.co');
});

test('signup: the first message follows the old check order', () => {
    fails(auth.signupBody, {}, 'First name must be between 3 and 20 characters long', 'firstName');
    fails(auth.signupBody, { ...signup, lastName: 'Al' }, 'Last name must be between 3 and 20 characters long');
    fails(auth.signupBody, { ...signup, email: 'nope' }, 'Please enter a valid email address (e.g. name@example.com)');
    fails(auth.signupBody, { ...signup, phone: '' }, 'Phone number is required');
    fails(
        auth.signupBody,
        { ...signup, phone: '9876543210' },
        'Please include country code (+91) before phone number (e.g. +919876543210)',
    );
    fails(
        auth.signupBody,
        { ...signup, phone: '+12' },
        'Invalid phone number format. Please enter a valid mobile number with country code (e.g. +919876543210)',
    );
    fails(
        auth.signupBody,
        { ...signup, gender: 'robot' },
        'Invalid gender selected. Please select Male, Female, or Other',
    );
    fails(auth.signupBody, { ...signup, password: 'weak' }, auth.STRONG_PASSWORD_MESSAGE);
    fails(auth.signupBody, { ...signup, dob: 'not a date' }, 'Invalid Date of Birth. Must be a valid Date object.');
    fails(auth.signupBody, { ...signup, dob: '2999-01-01' }, 'Date of Birth cannot be in the future.');
    fails(auth.signupBody, { ...signup, dob: '2020-01-01' }, 'You must be between 16 and 80 years old.');
});

test('signup: objects where text is expected are refused (no "[object Object]" names)', () => {
    fails(
        auth.signupBody,
        { ...signup, firstName: { $gt: '' } },
        'First name must be between 3 and 20 characters long',
    );
    fails(auth.signupBody, { ...signup, email: { $ne: null } });
    fails(auth.signupBody, { ...signup, phone: ['+919876543210'] }, 'Phone number is required');
});

test('signup: dob is optional', () => {
    const { dob, ...rest } = signup;
    assert.ok(dob);
    ok(auth.signupBody, rest);
    ok(auth.signupBody, { ...rest, dob: null });
});

test('login: email or phone, then password', () => {
    ok(auth.loginBody, { email: 'a@b.co', password: 'x' });
    ok(auth.loginBody, { email: '+919876543210', password: 'x' });
    fails(auth.loginBody, { password: 'x' }, 'Email or phone number is required');
    fails(
        auth.loginBody,
        { email: 'hello', password: 'x' },
        'Please enter a valid email address or phone number with country code (e.g. +919876543210)',
    );
    fails(auth.loginBody, { email: 'a@b.co' }, 'Password is required');
    fails(auth.loginBody, { email: { $gt: '' }, password: 'x' }, 'Email or phone number is required');
});

test('reset code request: one valid email', () => {
    ok(auth.validEmailBody, { email: ' a@b.co ' });
    fails(auth.validEmailBody, { email: 'x'.repeat(250) + '@b.co' }, 'Please enter a valid email address');
    fails(auth.validEmailBody, {}, 'Please enter a valid email address');
});

test('profile rules keep the old messages', () => {
    assert.equal(
        profile.profileRules.safeParse({ firstName: 'Al' }).error.issues[0].message,
        'FirstName should be between 3 to 20 characters',
    );
    assert.equal(
        profile.profileRules.safeParse({ lastName: 'Al' }).error.issues[0].message,
        'LastName should be between 3 to 20 characters',
    );
    ok(profile.profileRules, { lastName: '' });
    ok(profile.profileRules, { lastName: null });
    assert.equal(profile.profileRules.safeParse({ income: 'lots' }).error.issues[0].message, 'Income is not valid');
    assert.equal(
        profile.profileRules.safeParse({ occupation: 'x'.repeat(51) }).error.issues[0].message,
        'Occupation should be at most 50 characters',
    );
    assert.equal(profile.profileRules.safeParse({ gender: 'robot' }).error.issues[0].message, 'Invalid gender');
    assert.equal(
        profile.profileRules.safeParse({ profile: 'https://x.co/a.txt' }).error.issues[0].message,
        'Invalid profile URL or image',
    );
    ok(profile.profileRules, {
        profile: 'https://res.cloudinary.com/x/image/upload/hisabify/avatars/a.jpg',
        income: 5000,
        gender: 'Male',
    });
    ok(profile.profileRules, {});
});

test('profile update body: types only, unknown fields dropped', () => {
    const data = ok(profile.profileUpdateBody, { firstName: 'Alice', email: 'x@y.z', tokenVersion: 3 });
    assert.deepEqual(data, { firstName: 'Alice' });
    fails(profile.profileUpdateBody, { gender: 5 }, 'gender must be text', 'gender');
    fails(profile.profileUpdateBody, { firstName: { $gt: '' } }, 'firstName must be text');
});

test('settings: same checks and messages as #12', () => {
    ok(profile.settingsBody, { defaultCategory: 'travel' });
    ok(profile.settingsBody, { defaultCategory: null });
    ok(profile.settingsBody, { notifications: { lendBorrow: false } });
    fails(profile.settingsBody, { theme: 'dark' }, 'Unknown setting: theme');
    fails(profile.settingsBody, { defaultCategory: 'cars' }, 'Unknown category');
    fails(profile.settingsBody, { notifications: [] }, 'notifications must be an object');
    fails(profile.settingsBody, { notifications: { email: true } }, 'Unknown notification setting: email');
    fails(profile.settingsBody, { notifications: { settlements: 'no' } }, 'settlements must be true or false');
    fails(profile.settingsBody, {}, 'Nothing to update');
    fails(profile.settingsBody, [], 'Settings must be an object');
});

test('group create: same messages and order as before', () => {
    ok(group.createBody, { groupName: 'Trip', description: 'Goa', dummyMembers: ['Ravi'], categories: ['Food'] });
    fails(group.createBody, {}, 'Group name is required (max 100 characters)');
    fails(
        group.createBody,
        { groupName: 'x'.repeat(101), description: 'd' },
        'Group name is required (max 100 characters)',
    );
    fails(group.createBody, { groupName: 'Trip' }, 'Group description must be text (max 500 characters)');
    fails(group.createBody, { groupName: 'Trip', description: '  ' }, 'Group description is required');
    fails(
        group.createBody,
        { groupName: 'Trip', description: 'd', dummyMembers: 'Ravi' },
        'Guest member names must be non-empty text',
    );
    fails(
        group.createBody,
        { groupName: 'Trip', description: 'd', dummyMembers: ['Ravi', ' '] },
        'Guest member names must be non-empty text',
    );
    const data = ok(group.createBody, { groupName: 'Trip', description: 'd', members: [ID], createdBy: ID });
    assert.equal(data.members, undefined);
    assert.equal(data.createdBy, undefined);
});

test("ids in URLs: 24 hex characters, with the route's message", () => {
    ok(group.groupParams, { groupId: ID });
    fails(group.groupParams, { groupId: 'abc' }, 'Invalid Group ID', 'groupId');
    fails(group.groupParams, { groupId: 'aaaaaaaaaaaa' }, 'Invalid Group ID'); // 12 characters: ObjectId.isValid would say yes
    fails(group.removeDummyParams, { groupId: ID, dummyId: 'x' }, 'Invalid guest ID', 'dummyId');
    fails(expense.expenseParams, { expenseId: 'x' }, 'Invalid expense ID');
    fails(misc.notificationParams, { id: 'x' }, 'Invalid notification');
    fails(misc.messageParams, { id: 'x' }, 'Invalid message ID');
    fails(misc.lendBorrowParams, { id: 'x' }, 'Invalid record');
    ok(expense.optionalGroupParams, {});
});

test('month in the query', () => {
    ok(group.monthQuery, {});
    ok(group.monthQuery, { month: '' });
    ok(group.monthQuery, { month: '2026-12' });
    fails(group.monthQuery, { month: '2026-13' }, 'month must look like YYYY-MM');
    fails(group.monthQuery, { month: ['2026-01', '2026-02'] }, 'month must look like YYYY-MM');
    fails(expense.listQuery, { month: { $gt: '' } }, 'Month must be YYYY-MM');
});

test('expense add: the current client payloads pass unchanged', () => {
    const group = {
        amount: 300,
        description: 'Dinner',
        category: 'foodDining',
        date: '2026-12-20',
        receiptImage: '',
        groupId: ID,
        paidBy: { userId: ID },
        splitwith: [{ userId: ID }, { dummyId: ID2, name: 'Ravi' }],
    };
    const data = ok(expense.addBody, group);
    assert.equal(data.amount, 300);
    assert.deepEqual(data.splitwith, [{ userId: ID }, { dummyId: ID2 }]);
    assert.equal(data.groupId, undefined);
    ok(expense.addBody, {
        type: 'settlement',
        amount: '100',
        paidBy: { userId: ID },
        settlementTo: { dummyId: ID2 },
        moveToLendBorrow: true,
    });
    ok(expense.addBody, { amount: 20, description: 'Chai', createdBy: ID, createdFor: ID }); // personal, old fields
    ok(expense.addBody, { amount: 20, description: 'x', paidBy: { user: ID } }); // old key name
    ok(expense.addBody, { amount: 20, description: 'x', paidBy: null, receiptImage: null, date: null });
});

test('expense add: wrong types are refused', () => {
    fails(expense.addBody, { amount: { $gt: 0 } }, 'amount has the wrong type', 'amount');
    fails(
        expense.addBody,
        { amount: 1, description: 'x'.repeat(501) },
        'description can be at most 500 characters',
        'description',
    );
    fails(expense.addBody, { amount: 1, splitwith: 'all' }, 'splitwith must be a list', 'splitwith');
    fails(expense.addBody, { amount: 1, paidBy: 'me' }, 'paidBy must be an object', 'paidBy');
    fails(
        expense.addBody,
        { amount: 1, splitwith: [{ userId: { $ne: null } }] },
        'splitwith.0.userId must be text',
        'splitwith.0.userId',
    );
    fails(expense.addBody, { amount: 1, moveToLendBorrow: 'yes' }, 'moveToLendBorrow must be true or false');
});

test('expense edit: the amount is not read', () => {
    const data = ok(expense.editBody, { amount: 999, description: 'x', groupId: ID });
    assert.equal(data.amount, undefined);
    assert.equal(data.description, 'x');
});

test('invites', () => {
    ok(misc.inviteSendBody, { invitedTo: ID });
    fails(misc.inviteSendBody, { invitedTo: 'x' }, 'Invalid group or user');
    fails(misc.inviteSendBody, {}, 'Invalid group or user');
    ok(misc.inviteReviewParams, { status: 'accepted', requestId: ID, groupId: 'anything' });
    fails(misc.inviteReviewParams, { status: 'maybe', requestId: ID, groupId: ID }, 'Invalid status');
    fails(misc.inviteReviewParams, { status: 'rejected', requestId: 'x', groupId: ID }, 'Invalid invitation');
});

test('notification paging query', () => {
    ok(misc.notificationListQuery, {});
    ok(misc.notificationListQuery, { before: '2026-12-01T10:00:00.000Z', limit: '20' });
    fails(misc.notificationListQuery, { before: 'yesterday' }, 'Invalid "before" date');
    fails(misc.notificationListQuery, { limit: '0' }, '"limit" must be 1 to 50');
    fails(misc.notificationListQuery, { limit: '51' }, '"limit" must be 1 to 50');
    fails(misc.notificationListQuery, { limit: '2.5' }, '"limit" must be 1 to 50');
});

test('contact message', () => {
    ok(misc.messageSendBody, { title: 'Hi', message: 'Hello' });
    fails(misc.messageSendBody, { title: '  ', message: 'Hello' }, 'Title is required (max 150 characters)');
    fails(
        misc.messageSendBody,
        { title: 'Hi', message: 'x'.repeat(5001) },
        'Message is required (max 5000 characters)',
    );
});

test('lend/borrow add', () => {
    ok(misc.lendBorrowAddBody, {
        direction: 'lent',
        amount: 50,
        counterparty: { userId: ID, phone: '9876543210' },
        date: '2026-12-01',
        note: '',
    });
    ok(misc.lendBorrowAddBody, { direction: 'borrowed', amount: '12.50', counterparty: { name: 'Ravi' } });
    fails(misc.lendBorrowAddBody, { direction: 'gave', amount: 1 }, 'Choose whether you lent or borrowed');
    fails(
        misc.lendBorrowAddBody,
        { direction: 'lent', amount: 1, counterparty: 'Ravi' },
        'Choose who the money is with',
    );
    const data = ok(misc.lendBorrowAddBody, {
        direction: 'lent',
        amount: 1,
        counterparty: { name: 'Ravi' },
        createdBy: ID,
        amountPaise: 1,
    });
    assert.equal(data.createdBy, undefined);
    assert.equal(data.amountPaise, undefined);
});

test('lend/borrow edit: the amount is not read', () => {
    const data = ok(misc.lendBorrowEditBody, { note: 'x', amount: 5 });
    assert.equal(data.amount, undefined);
});
