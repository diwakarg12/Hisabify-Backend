const test = require('node:test');
const assert = require('node:assert/strict');
const { simplifyDebts, EXACT_LIMIT } = require('../src/utils/simplifyDebts');

const settle = (nets, transfers) => {
    const bal = new Map(nets.map((n) => [n.key, n.paise]));
    for (const t of transfers) {
        assert.ok(t.paise > 0, 'transfer amounts are positive');
        assert.notEqual(t.from, t.to);
        bal.set(t.from, bal.get(t.from) + t.paise);
        bal.set(t.to, bal.get(t.to) - t.paise);
    }
    for (const [k, v] of bal) bal.set(k, v + 0);
    return bal;
};

// Fixed-seed random numbers so the property test is repeatable.
const rng = (seed) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
};

test('empty and all-zero input', () => {
    assert.deepEqual(simplifyDebts([]), { transfers: [], residualPaise: 0 });
    assert.deepEqual(
        simplifyDebts([
            { key: 'a', paise: 0 },
            { key: 'b', paise: 0 },
        ]),
        { transfers: [], residualPaise: 0 },
    );
});

test('two parties', () => {
    const r = simplifyDebts([
        { key: 'u:a', paise: 500 },
        { key: 'u:b', paise: -500 },
    ]);
    assert.deepEqual(r.transfers, [{ from: 'u:b', to: 'u:a', paise: 500 }]);
});

test('chain A owes B, B owes C collapses to one payment', () => {
    // A -100, B 0, C +100
    const r = simplifyDebts([
        { key: 'a', paise: -100 },
        { key: 'b', paise: 0 },
        { key: 'c', paise: 100 },
    ]);
    assert.deepEqual(r.transfers, [{ from: 'a', to: 'c', paise: 100 }]);
});

test('two independent zero-sum pairs give exactly 2 payments', () => {
    const nets = [
        { key: 'a', paise: 700 },
        { key: 'b', paise: -700 },
        { key: 'c', paise: 300 },
        { key: 'd', paise: -300 },
    ];
    const r = simplifyDebts(nets);
    assert.equal(r.transfers.length, 2);
    for (const v of settle(nets, r.transfers).values()) assert.equal(v, 0);
});

test('finds the minimum where plain greedy needs one more payment', () => {
    // Greedy pairs 6 with -5 first and ends with 4 payments; optimum is 3:
    // {6,-6} and {5,-2,-3}... here: +6 +5 -5 -3 -3 -> groups {6,-3,-3} and {5,-5}.
    const nets = [
        { key: 'a', paise: 6 },
        { key: 'b', paise: 5 },
        { key: 'c', paise: -5 },
        { key: 'd', paise: -3 },
        { key: 'e', paise: -3 },
    ];
    const r = simplifyDebts(nets);
    assert.equal(r.transfers.length, 3);
    for (const v of settle(nets, r.transfers).values()) assert.equal(v, 0);
});

test('same result whatever the input order', () => {
    const nets = [
        { key: 'u:1', paise: 1500 },
        { key: 'u:2', paise: -400 },
        { key: 'd:3', paise: -600 },
        { key: 'u:4', paise: 250 },
        { key: 'u:5', paise: -750 },
    ];
    const first = simplifyDebts(nets);
    const rand = rng(7);
    for (let i = 0; i < 20; i++) {
        const shuffled = [...nets].sort(() => rand() - 0.5);
        assert.deepEqual(simplifyDebts(shuffled), first);
    }
});

test('rounding noise up to 1 paisa per party is absorbed', () => {
    for (const noise of [1, -1, 2, -3]) {
        const nets = [
            { key: 'a', paise: 3334 + noise },
            { key: 'b', paise: -1667 },
            { key: 'c', paise: -1667 },
        ];
        const r = simplifyDebts(nets);
        assert.equal(r.residualPaise, 0);
        const total = r.transfers.reduce((s, t) => s + t.paise, 0);
        assert.equal(total, 3334);
    }
});

test('a large imbalance is reported, not absorbed', () => {
    const r = simplifyDebts([
        { key: 'a', paise: 1000 },
        { key: 'b', paise: -900 },
    ]);
    assert.equal(r.residualPaise, 100);
    assert.deepEqual(r.transfers, [{ from: 'b', to: 'a', paise: 900 }]);
});

test('more parties than the exact limit falls back to greedy', () => {
    const nets = [];
    for (let i = 0; i < EXACT_LIMIT + 6; i++)
        nets.push({ key: `p${String(i).padStart(2, '0')}`, paise: i % 2 ? -100 * i : 100 * (i + 1) });
    const sum = nets.reduce((s, n) => s + n.paise, 0);
    nets.push({ key: 'zz', paise: -sum });
    const r = simplifyDebts(nets);
    assert.ok(r.transfers.length <= nets.length - 1);
    for (const v of settle(nets, r.transfers).values()) assert.equal(v, 0);
});

test('property: payments settle every balance and never exceed n-1', () => {
    const rand = rng(42);
    for (let round = 0; round < 300; round++) {
        const n = 2 + Math.floor(rand() * 10);
        const nets = [];
        let sum = 0;
        for (let i = 0; i < n - 1; i++) {
            const p = Math.round((rand() - 0.5) * 20000);
            nets.push({ key: `k${i}`, paise: p });
            sum += p;
        }
        nets.push({ key: `k${n - 1}`, paise: -sum });
        const r = simplifyDebts(nets);
        assert.equal(r.residualPaise, 0);
        const live = nets.filter((x) => x.paise !== 0).length;
        assert.ok(r.transfers.length <= Math.max(0, live - 1));
        for (const v of settle(nets, r.transfers).values()) assert.equal(v, 0);
    }
});
