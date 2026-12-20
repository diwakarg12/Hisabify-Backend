const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMonth, clientDayOf, clientMonthOf, inMonth, formatStamp } = require('../src/utils/expenseMonth');

test('parseMonth accepts YYYY-MM and gives the next month as the upper bound', () => {
    assert.deepEqual(parseMonth('2026-12'), { key: '2026-12', from: '2026-12', to: '2027-01' });
    assert.deepEqual(parseMonth('2026-01'), { key: '2026-01', from: '2026-01', to: '2026-02' });
    assert.deepEqual(parseMonth('2026-09'), { key: '2026-09', from: '2026-09', to: '2026-10' });
    for (const bad of [
        '2026-13',
        '2026-00',
        '2026-1',
        '26-12',
        '2026-12-01',
        '',
        null,
        undefined,
        202612,
        ['2026-12'],
        { $gt: '' },
    ]) {
        assert.equal(parseMonth(bad), null, String(bad));
    }
});

test('the string range keeps the 1st and the last day and drops the next month', () => {
    const m = parseMonth('2026-12');
    const inRange = (d) => d >= m.from && d < m.to;
    assert.ok(inRange('2026-12-01'));
    assert.ok(inRange('2026-12-31'));
    assert.ok(!inRange('2026-11-30'));
    assert.ok(!inRange('2027-01-01'));
});

test('clientDayOf follows the client toDateInput rule', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    assert.equal(clientDayOf('2026-12-05', now), '2026-12-05');
    // An ISO string keeps its first 10 characters (as the client does).
    assert.equal(clientDayOf('2026-11-30T18:30:00.000Z', now), '2026-11-30');
    // A BSON Date is sent as an ISO string, so the client sees its UTC day.
    assert.equal(clientDayOf(new Date('2026-11-30T18:30:00.000Z'), now), '2026-11-30');
    // Other strings go through new Date() → IST day.
    assert.equal(clientDayOf('Dec 1, 2026 01:00 GMT+0530', now), '2026-12-01');
    // Missing or invalid → today in IST.
    assert.equal(clientDayOf(undefined, now), '2026-12-17');
    assert.equal(clientDayOf(null, now), '2026-12-17');
    assert.equal(clientDayOf('not a date', now), '2026-12-17');
    assert.equal(clientMonthOf(new Date('2026-12-31T19:00:00Z'), now), '2026-12');
});

test('inMonth uses the client month', () => {
    const m = parseMonth('2026-12');
    assert.ok(inMonth({ date: '2026-12-31' }, m));
    assert.ok(!inMonth({ date: '2027-01-01' }, m));
    assert.ok(!inMonth({ date: new Date('2026-11-30T18:30:00Z') }, m));
    assert.ok(inMonth({ date: new Date('2026-12-01T00:00:00Z') }, m));
});

test('formatStamp', () => {
    assert.equal(formatStamp(undefined), '0:');
    assert.equal(formatStamp({ n: 3, latest: new Date('2026-12-17T10:00:00Z') }), '3:2026-12-17T10:00:00.000Z');
    assert.equal(formatStamp({ n: 2, latest: null }), '2:');
});
