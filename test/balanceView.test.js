const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const {
    computeNetsFromLedger,
    computeMonthStats,
    nameHintsFromLedger,
    monthOf,
} = require('../src/utils/groupBalances');
const { buildGroupBalanceView, summarize } = require('../src/utils/balanceView');

const id = () => new Types.ObjectId();
const me = id();
const bob = id();
const gone = id(); // deleted account: no user document
const left = id(); // former member: user exists, no longer in the group
const guest = { _id: id(), name: 'Guesty' };
const removedGuest = id();

const group = { _id: id(), groupName: 'Trip', createdBy: me, members: [me, bob], dummyMembers: [guest] };
const usersById = new Map([
    [String(me), { _id: me, firstName: 'Me', lastName: 'Self' }],
    [String(bob), { _id: bob, firstName: 'Bob', lastName: '' }],
    [String(left), { _id: left, firstName: 'Lefty', lastName: 'L' }],
]);
const split = (...parts) => ({
    splits: parts.map(([who, amt, name]) =>
        who.dummy
            ? { user: null, dummyId: who.dummy, name: name || null, splittedAmount: amt }
            : { user: who, dummyId: null, splittedAmount: amt },
    ),
});

const rows = [
    // New-style expense: I paid 300 for me, Bob, Guesty (December).
    {
        exp: {
            amount: 300,
            paidBy: { user: me },
            createdBy: me,
            type: 'expense',
            description: 'Dinner',
            date: '2026-12-05',
        },
        split: split([me, 100], [bob, 100], [{ dummy: guest._id }, 100, 'Guesty']),
    },
    // Legacy row, payer stored as the guest id in createdFor (November).
    {
        exp: { amount: 90, createdBy: me, createdFor: guest._id, description: 'Cab', date: '2026-11-30' },
        split: split([me, 45], [bob, 45]),
    },
    // Legacy settlement: Bob paid me 50 (December). Moves balances, not spending.
    {
        exp: {
            amount: 50,
            createdBy: bob,
            createdFor: bob,
            description: 'Settlement: Bob settled with Me',
            date: '2026-12-10',
        },
        split: split([me, 50]),
    },
    // Deleted account and former member owe me; removed guest owes too.
    {
        exp: {
            amount: 120,
            paidBy: { user: me },
            createdBy: me,
            type: 'expense',
            description: 'Old',
            date: '2026-10-01',
        },
        split: split([gone, 40], [left, 40], [{ dummy: removedGuest }, 40, 'Ravi']),
    },
    // No split doc: skipped everywhere.
    {
        exp: {
            amount: 999,
            paidBy: { user: bob },
            createdBy: bob,
            type: 'expense',
            description: 'Broken',
            date: '2026-12-01',
        },
        split: null,
    },
    // No date: counted in the month it was created.
    {
        exp: {
            amount: 20,
            paidBy: { user: bob },
            createdBy: bob,
            type: 'expense',
            description: 'Tea',
            createdAt: new Date('2026-12-20T03:00:00Z'),
        },
        split: split([me, 10], [bob, 10]),
    },
];
const ledger = { group, rows };
const k = (x) => `u:${x}`;
const g = `d:${guest._id}`;

test('nets follow the payer rules from #2 (legacy guest payer, settlements)', () => {
    const { net } = computeNetsFromLedger(ledger);
    // me: +300 -100 -45 -50(settlement received) +120 -10 = 215
    assert.equal(net.get(k(me)), 215);
    // bob: -100 -45 +50 +20 -10 = -85
    assert.equal(net.get(k(bob)), -85);
    // guest: -100 +90 = -10
    assert.equal(net.get(g), -10);
    assert.equal(net.get(k(gone)), -40);
    assert.equal(net.get(k(left)), -40);
    assert.equal(net.get(`d:${removedGuest}`), -40);
    const total = [...net.values()].reduce((s, v) => s + v, 0);
    assert.equal(Math.round(total * 100), 0);
});

test('month stats skip settlements, use the date prefix and fall back to createdAt', () => {
    assert.equal(monthOf({ date: '2026-12-31' }), '2026-12');
    assert.equal(monthOf({ createdAt: new Date('2026-11-30T20:00:00Z') }), '2026-11');
    const dec = computeMonthStats(ledger, '2026-12');
    assert.equal(dec.totalSpend, 320); // 300 dinner + 20 tea; settlement and broken row excluded
    assert.equal(dec.paid.get(k(me)), 300);
    assert.equal(dec.paid.get(k(bob)), 20);
    assert.equal(dec.share.get(k(me)), 110);
    const nov = computeMonthStats(ledger, '2026-11');
    assert.equal(nov.paid.get(g), 90);
});

test('view: former, deleted and removed-guest balances are listed apart and never suggested', () => {
    const { net } = computeNetsFromLedger(ledger);
    const view = buildGroupBalanceView({
        group,
        nets: net,
        usersById,
        meKey: k(me),
        monthStats: computeMonthStats(ledger, '2026-12'),
        nameHints: nameHintsFromLedger(ledger),
    });
    const byKey = new Map(view.parties.map((p) => [p.key, p]));
    assert.equal(byKey.get(k(gone)).isDeletedAccount, true);
    assert.equal(byKey.get(k(gone)).name, 'Former member');
    assert.equal(byKey.get(k(left)).isFormer, true);
    assert.equal(byKey.get(k(left)).isDeletedAccount, false);
    assert.equal(byKey.get(`d:${removedGuest}`).name, 'Ravi');
    assert.equal(byKey.get(`d:${removedGuest}`).settleable, false);
    assert.equal(byKey.get(g).settleable, true);
    assert.equal(view.unsettleable.length, 3);

    const settleable = new Set(view.parties.filter((p) => p.settleable).map((p) => p.key));
    for (const t of view.simplified) {
        assert.ok(settleable.has(t.from) && settleable.has(t.to));
    }
    // Among current people: me +215, bob -85, guest -10 -> sums to +120, which
    // is what the former people owe. Too large to absorb: reported as residual.
    assert.equal(view.residual, 120);
    assert.deepEqual(view.me.owed.map((t) => t.amount).sort(), [10, 85]);
    assert.equal(view.myNet, 215);
    assert.deepEqual(view.month, { totalSpend: 320, myPaid: 300, myShare: 110 });
    // Current people come before former ones.
    const firstFormer = view.parties.findIndex((p) => p.isFormer);
    assert.ok(view.parties.slice(firstFormer).every((p) => p.isFormer));
});

test('view lists every member and guest, even with no balance', () => {
    const empty = buildGroupBalanceView({ group, nets: new Map(), usersById, meKey: k(me) });
    assert.deepEqual(empty.parties.map((p) => p.key).sort(), [k(me), k(bob), g].sort());
    assert.equal(empty.settledUp, true);
    assert.deepEqual(empty.simplified, []);
    assert.equal(empty.month, undefined);
});

test('summary nets each group separately', () => {
    const s = summarize(
        [
            { myNet: 100.5, month: { myShare: 10, myPaid: 0 } },
            { myNet: -40.25, month: { myShare: 5.5, myPaid: 7 } },
        ],
        '2026-12',
    );
    assert.deepEqual(s, {
        totals: { youAreOwed: 100.5, youOwe: 40.25, net: 60.25 },
        monthTotals: { groupShare: 15.5, groupPaid: 7 },
    });
});

test('#15: all-time spending per party and the month balance (paid - share)', () => {
    const all = computeMonthStats(ledger, null);
    const nov = computeMonthStats(ledger, '2026-11');
    const dec = computeMonthStats(ledger, '2026-12');
    // All months cover at least November + December; settlements still excluded.
    assert.ok(all.totalSpend >= dec.totalSpend + nov.totalSpend);
    assert.ok(all.paid.get(k(me)) >= dec.paid.get(k(me)));
    assert.ok(all.paid.get(g) >= nov.paid.get(g));

    const { net } = computeNetsFromLedger(ledger);
    const view = buildGroupBalanceView({
        group,
        nets: net,
        usersById,
        meKey: k(me),
        monthStats: dec,
        allTimeStats: all,
        nameHints: nameHintsFromLedger(ledger),
    });
    const byKey = new Map(view.parties.map((p) => [p.key, p]));
    const meP = byKey.get(k(me));
    assert.deepEqual(meP.month, { paid: 300, share: 110, net: 190 });
    assert.equal(byKey.get(k(bob)).month.net, Math.round((20 - dec.share.get(k(bob))) * 100) / 100);
    assert.equal(meP.allTime.paid, Math.round(all.paid.get(k(me)) * 100) / 100);
    assert.deepEqual(view.allTime, {
        totalSpend: Math.round(all.totalSpend * 100) / 100,
        myPaid: meP.allTime.paid,
        myShare: meP.allTime.share,
    });
    // Old fields are unchanged.
    assert.deepEqual(view.month, { totalSpend: 320, myPaid: 300, myShare: 110 });
    // Without stats, no extra fields.
    const plain = buildGroupBalanceView({ group, nets: net, usersById, meKey: k(me) });
    assert.equal(plain.allTime, undefined);
    assert.equal(plain.parties[0].allTime, undefined);
});
