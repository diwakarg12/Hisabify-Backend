const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { parseRupeesToPaise, allocate, splitEqually, MoneyError, MAX_AMOUNT_PAISE } = require('../src/utils/money');
const { todayIST, isValidDateString, dateRangeIST, checkExpenseDate } = require('../src/utils/dates');
const { computeNetsFromLedger, computeMonthStats } = require('../src/utils/groupBalances');
const { resolvePayer, partyKey } = require('../src/utils/expenseParties');

// ─── parseRupeesToPaise ──────────────────────────────────────────────────────
test('parseRupeesToPaise accepts up to 2 decimals, numbers and strings', () => {
    assert.equal(parseRupeesToPaise(100), 10000);
    assert.equal(parseRupeesToPaise(33.33), 3333);
    assert.equal(parseRupeesToPaise(0.01), 1);
    assert.equal(parseRupeesToPaise(1.1), 110);
    assert.equal(parseRupeesToPaise('409'), 40900);
    assert.equal(parseRupeesToPaise(' 12.5 '), 1250);
    assert.equal(parseRupeesToPaise('0.29'), 29);
    assert.equal(parseRupeesToPaise(10000000), MAX_AMOUNT_PAISE);
});

test('parseRupeesToPaise rejects bad amounts with a 400', () => {
    for (const bad of [
        0,
        -5,
        '0',
        '0.00',
        10.005,
        '10.005',
        0.001,
        1e-7,
        '12.',
        '.5',
        'abc',
        '',
        null,
        undefined,
        NaN,
        Infinity,
        10000000.01,
        '1e3',
        true,
        {},
        [],
        '-1',
    ]) {
        assert.throws(
            () => parseRupeesToPaise(bad),
            (e) => e instanceof MoneyError && e.status === 400,
            String(bad),
        );
    }
});

// ─── allocate / splitEqually ──────────────────────────────────────────────────
test('splitEqually gives leftover paise to the first entries', () => {
    assert.deepEqual(splitEqually(10000, 3), [3334, 3333, 3333]);
    assert.deepEqual(splitEqually(40900, 5), [8180, 8180, 8180, 8180, 8180]);
    assert.deepEqual(splitEqually(10001, 4), [2501, 2500, 2500, 2500]);
    assert.deepEqual(splitEqually(10002, 4), [2501, 2501, 2500, 2500]);
    assert.deepEqual(splitEqually(1, 3), [1, 0, 0]);
    assert.deepEqual(splitEqually(500, 1), [500]);
});

test('allocate always adds up exactly and stays within 1 paisa of the fair share', () => {
    let seed = 42;
    const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
    };
    for (let i = 0; i < 10000; i += 1) {
        const total = 1 + rnd(MAX_AMOUNT_PAISE);
        const weights = Array.from({ length: 1 + rnd(20) }, () => 1 + rnd(1000));
        const parts = allocate(total, weights);
        assert.equal(
            parts.reduce((a, b) => a + b, 0),
            total,
        );
        const W = weights.reduce((a, b) => a + b, 0);
        parts.forEach((p, j) => assert.ok(Math.abs(p - (total * weights[j]) / W) < 1));
    }
});

test('allocate rejects bad input', () => {
    assert.throws(() => allocate(100, []));
    assert.throws(() => allocate(100, [1, 0]));
    assert.throws(() => allocate(1.5, [1]));
});

// ─── dates (IST) ──────────────────────────────────────────────────────────────
test('todayIST switches day at 18:30 UTC', () => {
    assert.equal(todayIST(new Date('2026-12-16T18:29:59Z')), '2026-12-16');
    assert.equal(todayIST(new Date('2026-12-16T18:30:00Z')), '2026-12-17');
    assert.equal(todayIST(new Date('2026-12-31T19:00:00Z')), '2027-01-01');
});

test('isValidDateString checks real calendar dates', () => {
    assert.equal(isValidDateString('2024-02-29'), true);
    assert.equal(isValidDateString('2025-02-29'), false);
    assert.equal(isValidDateString('2024-02-30'), false);
    assert.equal(isValidDateString('2024-13-01'), false);
    assert.equal(isValidDateString('2024-1-01'), false);
    assert.equal(isValidDateString('2024-01-01T00:00:00Z'), false);
    assert.equal(isValidDateString(20240101), false);
});

test('dateRangeIST: 1st of last month to today + 89 days', () => {
    // 1 Jan (IST) → 1 Dec .. 31 Mar
    assert.deepEqual(dateRangeIST(new Date('2027-01-01T04:00:00Z')), {
        min: '2026-12-01',
        max: '2027-03-31',
        today: '2027-01-01',
    });
    // 16 Dec → 1 Nov .. 15 Mar
    assert.deepEqual(dateRangeIST(new Date('2026-12-16T10:00:00Z')), {
        min: '2026-11-01',
        max: '2027-03-15',
        today: '2026-12-16',
    });
    // 31 Dec 23:00 IST is still 31 Dec
    assert.equal(dateRangeIST(new Date('2026-12-31T17:30:00Z')).min, '2026-11-01');
    // Leap year: 1 Mar 2028 → min 1 Feb 2028
    assert.equal(dateRangeIST(new Date('2028-03-01T06:00:00Z')).min, '2028-02-01');
});

test('checkExpenseDate', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    assert.equal(checkExpenseDate('2026-11-01', now), null);
    assert.equal(checkExpenseDate('2027-03-15', now), null);
    assert.match(checkExpenseDate('2026-10-31', now), /last month/);
    assert.match(checkExpenseDate('2027-03-16', now), /90 days/);
    assert.match(checkExpenseDate('2026-02-30', now), /valid date/);
    assert.match(checkExpenseDate('yesterday', now), /valid date/);
});

// ─── ledger: exact (paise) rows next to old float rows ────────────────────────
const id = () => new Types.ObjectId();

// The #3 implementation, kept here to prove old rows give the same numbers.
const oldNets = (ledger) => {
    const net = new Map();
    for (const { exp, split } of ledger.rows) {
        if (!split?.splits?.length) continue;
        const pk = partyKey(resolvePayer(exp, ledger.group));
        if (pk) net.set(pk, (net.get(pk) || 0) + (Number(exp.amount) || 0));
        for (const s of split.splits) {
            const key = partyKey({ user: s.user, dummyId: s.dummyId });
            if (key) net.set(key, (net.get(key) || 0) - (Number(s.splittedAmount) || 0));
        }
    }
    return net;
};

test('old float rows give exactly the pre-#4 nets', () => {
    let seed = 7;
    const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
    };
    for (let t = 0; t < 200; t += 1) {
        const people = Array.from({ length: 2 + rnd(5) }, id);
        const group = { _id: id(), members: people, dummyMembers: [], createdBy: people[0] };
        const rows = Array.from({ length: 1 + rnd(30) }, () => {
            const amount = (1 + rnd(100000)) / (rnd(2) ? 100 : 3);
            const share = amount / people.length;
            return {
                exp: { amount, paidBy: { user: people[rnd(people.length)] }, type: 'expense', date: '2026-12-01' },
                split: { splits: people.map((u) => ({ user: u, dummyId: null, splittedAmount: share })) },
            };
        });
        const ledger = { group, rows };
        const expected = oldNets(ledger);
        const { net } = computeNetsFromLedger(ledger);
        assert.equal(net.size, expected.size);
        for (const [k, v] of expected) assert.equal(net.get(k), v);
    }
});

test('exact rows are summed in whole paise; mixed with old rows', () => {
    const [a, b, c] = [id(), id(), id()];
    const group = { _id: id(), members: [a, b, c], dummyMembers: [], createdBy: a };
    const exactRow = (payer, total) => {
        const parts = splitEqually(total, 3);
        return {
            exp: {
                amount: total / 100,
                amountPaise: total,
                paidBy: { user: payer },
                type: 'expense',
                date: '2026-12-02',
            },
            split: {
                splits: [a, b, c].map((u, i) => ({
                    user: u,
                    dummyId: null,
                    splittedAmount: parts[i] / 100,
                    paise: parts[i],
                })),
            },
        };
    };
    const rows = [
        exactRow(a, 10000), // a +6666, b -3333, c -3333
        exactRow(a, 10000),
        exactRow(a, 10000),
        // Old float row: b paid 100 split 3 ways (33.333…)
        {
            exp: { amount: 100, paidBy: { user: b }, type: 'expense', date: '2026-11-02' },
            split: { splits: [a, b, c].map((u) => ({ user: u, dummyId: null, splittedAmount: 100 / 3 })) },
        },
    ];
    const { net, netPaise } = computeNetsFromLedger({ group, rows });
    const kA = `u:${a}`;
    const kB = `u:${b}`;
    const kC = `u:${c}`;
    assert.equal(netPaise.get(kA), 3 * 6666 - 3333);
    assert.equal(netPaise.get(kB), -3 * 3333 + 6667);
    assert.equal(netPaise.get(kC), -3 * 3333 - 3333);
    // The old ₹100 / 3 row rounds each party separately (66.667 → 6667,
    // -33.333 → -3333 twice), which leaves 1 paisa, as before #4.
    assert.equal(
        [...netPaise.values()].reduce((x, y) => x + y, 0),
        1,
    );
    // Exact rows alone always sum to 0.
    const exactOnly = computeNetsFromLedger({ group, rows: rows.slice(0, 3) }).netPaise;
    assert.equal(
        [...exactOnly.values()].reduce((x, y) => x + y, 0),
        0,
    );
    assert.equal(Math.round(net.get(kA) * 100), netPaise.get(kA));

    const dec = computeMonthStats({ group, rows }, '2026-12');
    assert.equal(dec.totalSpend, 300);
    assert.equal(dec.paid.get(kA), 300);
    assert.equal(dec.share.get(kA), 100.02);
    assert.equal(dec.share.get(kB), 99.99);
});

test('a row counts as exact only when every split entry has paise', () => {
    const [a, b] = [id(), id()];
    const group = { _id: id(), members: [a, b], dummyMembers: [], createdBy: a };
    const rows = [
        {
            exp: { amount: 10, amountPaise: 1000, paidBy: { user: a }, type: 'expense', date: '2026-12-02' },
            split: {
                splits: [
                    { user: a, splittedAmount: 5, paise: 500 },
                    { user: b, splittedAmount: 5 },
                ],
            },
        },
    ];
    const { net, netPaise } = computeNetsFromLedger({ group, rows });
    assert.equal(net.get(`u:${b}`), -5);
    assert.equal(netPaise.get(`u:${b}`), -500);
});
