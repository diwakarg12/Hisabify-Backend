const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { settingsFor, settingsUpdate, SettingsError, wants } = require('../src/utils/userSettings');
const { maskEmail } = require('../src/utils/mailer');
const { otherMembers, longestStandingMember, isOwner } = require('../src/utils/membership');
const { publicIdOf } = require('../src/utils/uploads');

test('settingsFor: old accounts get every default', () => {
    assert.deepEqual(settingsFor({}), {
        defaultCategory: null,
        notifications: { groupExpenses: true, settlements: true, lendBorrow: true, groupMembers: true },
    });
    assert.deepEqual(settingsFor(null).notifications.groupMembers, true);
});

test('settingsFor: stored values win, junk is ignored', () => {
    const s = settingsFor({
        settings: { defaultCategory: 'travel', notifications: { settlements: false, lendBorrow: 'no' } },
    });
    assert.equal(s.defaultCategory, 'travel');
    assert.equal(s.notifications.settlements, false);
    assert.equal(s.notifications.lendBorrow, true);
    assert.equal(settingsFor({ settings: { defaultCategory: 'Rent & Bills' } }).defaultCategory, null);
});

test('settingsUpdate: dotted paths only', () => {
    assert.deepEqual(settingsUpdate({ notifications: { settlements: false } }), {
        $set: { 'settings.notifications.settlements': false },
    });
    assert.deepEqual(settingsUpdate({ defaultCategory: 'groceries' }), {
        $set: { 'settings.defaultCategory': 'groceries' },
    });
    assert.deepEqual(settingsUpdate({ defaultCategory: null }), { $unset: { 'settings.defaultCategory': 1 } });
});

test('settingsUpdate: rejects unknown keys, bad types and categories', () => {
    for (const bad of [
        null,
        [],
        'x',
        {},
        { theme: 'dark' },
        { defaultCategory: 'settlement' },
        { notifications: { push: true } },
        { notifications: { settlements: 'false' } },
        { notifications: [] },
    ]) {
        assert.throws(() => settingsUpdate(bad), SettingsError, JSON.stringify(bad));
    }
});

test('wants', () => {
    assert.equal(wants({}, 'groupExpenses'), true);
    assert.equal(wants({ settings: { notifications: { groupExpenses: false } } }, 'groupExpenses'), false);
});

test('maskEmail', () => {
    assert.equal(maskEmail('nikhil@example.com'), 'n***@example.com');
    assert.equal(maskEmail('a@b.co'), 'a***@b.co');
    assert.equal(maskEmail('nonsense'), '***');
});

test('membership: longest-standing member is the first other member', () => {
    const [a, b, c] = [1, 2, 3].map(() => new mongoose.Types.ObjectId());
    const group = { createdBy: a, members: [a, b, c] };
    assert.deepEqual(otherMembers(group, a), [String(b), String(c)]);
    assert.equal(longestStandingMember(group, a), String(b));
    assert.equal(longestStandingMember({ createdBy: a, members: [a] }, a), null);
    assert.equal(isOwner(group, a), true);
    assert.equal(isOwner(group, b), false);
});

test('publicIdOf', () => {
    assert.equal(
        publicIdOf('https://res.cloudinary.com/c/image/upload/v1/hisabify/avatars/u/0123456789abcdef.jpg'),
        'hisabify/avatars/u/0123456789abcdef',
    );
    assert.equal(
        publicIdOf('https://res.cloudinary.com/c/image/upload/hisabify/receipts/u/0123456789abcdef.webp'),
        'hisabify/receipts/u/0123456789abcdef',
    );
    assert.equal(publicIdOf('not a url'), null);
});
