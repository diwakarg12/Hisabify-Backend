const test = require('node:test');
const assert = require('node:assert/strict');
const { toPaise, fromPaise } = require('../src/utils/money');

test('toPaise rounds half away from zero', () => {
    assert.equal(toPaise(0.005), 1);
    assert.equal(toPaise(-0.005), -1);
    assert.equal(toPaise(0.285), 29);
    assert.equal(toPaise(-0.285), -29);
    assert.equal(toPaise(1.005), 101);
    assert.equal(toPaise(33.333333), 3333);
    assert.equal(toPaise(-33.336), -3334);
});

test('toPaise handles zero, junk and strings', () => {
    assert.equal(toPaise(0), 0);
    assert.equal(Object.is(toPaise(-0), 0), true);
    assert.equal(toPaise(null), 0);
    assert.equal(toPaise(undefined), 0);
    assert.equal(toPaise(NaN), 0);
    assert.equal(toPaise('12.5'), 1250);
});

test('fromPaise', () => {
    assert.equal(fromPaise(1250), 12.5);
    assert.equal(Object.is(fromPaise(0), 0), true);
    assert.equal(fromPaise(-1), -0.01);
});
