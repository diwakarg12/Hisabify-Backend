// Turns net balances into the fewest payments that settle everyone.
//
// Input:  [{ key, paise }]  positive = is owed money, negative = owes money.
// Output: { transfers: [{ from, to, paise }], residualPaise }
//
// Everything is whole paise and deterministic: the same balances always give
// the same payments, whatever order they arrive in.
//
// Method: the fewest payments equals (number of parties) - (largest number of
// groups the parties can be split into where each group sums to zero). For up
// to EXACT_LIMIT parties that split is found exactly with a bitmask search;
// inside each group, the largest creditor is paired with the largest debtor.
// Above the limit, the same greedy pairing runs over everyone (at most n-1
// payments, not always the minimum).

const EXACT_LIMIT = 14;

const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// Pairs the largest creditor with the largest debtor until one side runs out.
// Ties go to the lowest key, because `parties` is sorted by key.
const greedy = (parties, transfers) => {
    const bal = parties.map((p) => ({ key: p.key, paise: p.paise }));
    for (;;) {
        let cred = null;
        let debt = null;
        for (const p of bal) {
            if (p.paise > 0 && (!cred || p.paise > cred.paise)) cred = p;
            if (p.paise < 0 && (!debt || p.paise < debt.paise)) debt = p;
        }
        if (!cred || !debt) return;
        const amount = Math.min(cred.paise, -debt.paise);
        transfers.push({ from: debt.key, to: cred.key, paise: amount });
        cred.paise -= amount;
        debt.paise += amount;
    }
};

// Splits parties into the largest number of zero-sum groups (exact search).
// If the total is not zero, the first group holds the leftover.
const zeroSumGroups = (parties) => {
    const n = parties.length;
    const full = (1 << n) - 1;
    const sum = new Float64Array(1 << n);
    const best = new Int32Array(1 << n);
    for (let mask = 1; mask <= full; mask++) {
        const low = mask & -mask;
        const i = 31 - Math.clz32(low);
        sum[mask] = sum[mask ^ low] + parties[i].paise;
        let top = -1;
        for (let j = 0; j < n; j++) {
            if (mask & (1 << j)) {
                const v = best[mask ^ (1 << j)];
                if (v > top) top = v;
            }
        }
        best[mask] = top + (sum[mask] === 0 ? 1 : 0);
    }

    // Walk back from the full set, removing one party at a time (lowest index
    // that keeps the optimum). Each time what is left sums to zero, the parties
    // removed since the last cut form one group.
    const groups = [];
    let current = [];
    let mask = full;
    while (mask) {
        const target = best[mask] - (sum[mask] === 0 ? 1 : 0);
        let pick = -1;
        for (let j = 0; j < n; j++) {
            if ((mask & (1 << j)) && best[mask ^ (1 << j)] === target) {
                pick = j;
                break;
            }
        }
        current.push(parties[pick]);
        mask ^= 1 << pick;
        if (mask === 0 || sum[mask] === 0) {
            groups.push(current);
            current = [];
        }
    }
    return groups;
};

const simplifyDebts = (nets = []) => {
    const parties = nets
        .filter((p) => p && p.key && Number.isInteger(p.paise) && p.paise !== 0)
        .map((p) => ({ key: String(p.key), paise: p.paise }))
        .sort(byKey);

    // Rounding noise (at most 1 paisa per party) is absorbed into the largest
    // balance so the books close. Anything bigger is a real imbalance in old
    // data: it is reported, not hidden.
    let residualPaise = parties.reduce((s, p) => s + p.paise, 0);
    if (residualPaise !== 0 && Math.abs(residualPaise) <= parties.length) {
        let largest = parties[0];
        for (const p of parties) if (Math.abs(p.paise) > Math.abs(largest.paise)) largest = p;
        largest.paise -= residualPaise;
        residualPaise = 0;
    }

    const transfers = [];
    const live = parties.filter((p) => p.paise !== 0);
    if (live.length <= EXACT_LIMIT) {
        for (const group of zeroSumGroups(live)) greedy(group.sort(byKey), transfers);
    } else {
        greedy(live, transfers);
    }
    return { transfers, residualPaise };
};

module.exports = { simplifyDebts, EXACT_LIMIT };
