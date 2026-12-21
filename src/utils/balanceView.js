const { presentParty, guestOf, isGuestOf } = require('./expenseParties');
const { isGroupMember } = require('./groupAccess');
const { toPaise, fromPaise } = require('./money');
const { simplifyDebts } = require('./simplifyDebts');
const { loadGroupLedgers, computeNetsFromLedger, computeMonthStats, nameHintsFromLedger } = require('./groupBalances');
const { loadUsers } = require('./expenseParties');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const rupees = (n) => fromPaise(toPaise(n || 0));

const partyFromKey = (key) =>
    key.startsWith('d:') ? { user: null, dummyId: key.slice(2) } : { user: key.slice(2), dummyId: null };

// One group's balances, ready for the client.
// nets: Map<key, rupees> from computeNetsFromLedger; netsPaise (optional) the
// same in whole paise, used when given. monthStats and allTimeStats (from
// computeMonthStats with a month / with null) are optional.
const buildGroupBalanceView = ({
    group,
    nets,
    netsPaise = null,
    usersById,
    meKey,
    monthStats = null,
    allTimeStats = null,
    nameHints = new Map(),
}) => {
    const paiseOf = (key) => (netsPaise ? netsPaise.get(key) || 0 : toPaise(nets.get(key) || 0));
    const keys = new Set();
    (group.members || []).forEach((m) => keys.add(`u:${String(m?._id || m)}`));
    (group.dummyMembers || []).forEach((d) => keys.add(`d:${String(d._id)}`));
    nets.forEach((_, k) => keys.add(k));
    for (const stats of [monthStats, allTimeStats]) {
        if (!stats) continue;
        stats.paid.forEach((_, k) => keys.add(k));
        stats.share.forEach((_, k) => keys.add(k));
    }

    const parties = [...keys].map((key) => {
        const shown = presentParty(partyFromKey(key), group, usersById);
        const isGuest = key.startsWith('d:');
        const id = key.slice(2);
        const user = isGuest ? null : usersById.get(id);
        if (isGuest && !guestOf(group, id)) shown.name = nameHints.get(key) || 'Former guest';
        const netPaise = paiseOf(key);
        const party = {
            key,
            userId: shown.userId,
            dummyId: shown.dummyId,
            name: shown.name,
            profile: user?.profile || null,
            isGuest,
            isFormer: shown.isFormer,
            isDeletedAccount: !isGuest && !user,
            isMe: key === meKey,
            settleable: isGuest ? isGuestOf(group, id) : !!user && isGroupMember(group, id),
            net: fromPaise(netPaise),
            netPaise,
        };
        if (monthStats) {
            const paidPaise = toPaise(monthStats.paid.get(key) || 0);
            const sharePaise = toPaise(monthStats.share.get(key) || 0);
            // net: this month's spending only (paid - share); settlements are not counted.
            party.month = {
                paid: fromPaise(paidPaise),
                share: fromPaise(sharePaise),
                net: fromPaise(paidPaise - sharePaise),
            };
        }
        if (allTimeStats) {
            party.allTime = {
                paid: rupees(allTimeStats.paid.get(key)),
                share: rupees(allTimeStats.share.get(key)),
            };
        }
        return party;
    });

    // Current people first; within them, open balances before settled ones.
    parties.sort(
        (a, b) =>
            a.isFormer - b.isFormer ||
            (a.netPaise === 0) - (b.netPaise === 0) ||
            Math.abs(b.netPaise) - Math.abs(a.netPaise) ||
            a.name.localeCompare(b.name) ||
            (a.key < b.key ? -1 : 1),
    );

    // Only people who can still record a settlement get suggestions. Balances
    // of former members, deleted accounts and removed guests are listed apart.
    const { transfers, residualPaise } = simplifyDebts(
        parties.filter((p) => p.settleable).map((p) => ({ key: p.key, paise: p.netPaise })),
    );
    const simplified = transfers.map((t) => ({ from: t.from, to: t.to, amount: fromPaise(t.paise) }));
    const unsettleable = parties
        .filter((p) => !p.settleable && p.netPaise !== 0)
        .map((p) => ({
            key: p.key,
            name: p.name,
            net: p.net,
            isGuest: p.isGuest,
            isDeletedAccount: p.isDeletedAccount,
        }));

    const myNetPaise = paiseOf(meKey);
    const view = {
        groupId: String(group._id),
        groupName: group.groupName,
        myNet: fromPaise(myNetPaise),
        settledUp: myNetPaise === 0,
        parties: parties.map(({ netPaise, ...p }) => p),
        simplified,
        me: {
            key: meKey,
            owes: simplified.filter((t) => t.from === meKey).map((t) => ({ to: t.to, amount: t.amount })),
            owed: simplified.filter((t) => t.to === meKey).map((t) => ({ from: t.from, amount: t.amount })),
        },
        unsettleable,
        residual: fromPaise(residualPaise),
    };
    if (monthStats) {
        view.month = {
            totalSpend: rupees(monthStats.totalSpend),
            myPaid: rupees(monthStats.paid.get(meKey)),
            myShare: rupees(monthStats.share.get(meKey)),
        };
    }
    if (allTimeStats) {
        view.allTime = {
            totalSpend: rupees(allTimeStats.totalSpend),
            myPaid: rupees(allTimeStats.paid.get(meKey)),
            myShare: rupees(allTimeStats.share.get(meKey)),
        };
    }
    return view;
};

// Balances for several groups the user belongs to: 3 queries in total
// (expenses, splits, users), whatever the number of groups.
const buildBalanceViews = async (groups, userId, month = null) => {
    const meKey = `u:${String(userId)}`;
    const ledgers = await loadGroupLedgers(groups);

    const computed = groups.map((group) => {
        const ledger = ledgers.get(String(group._id));
        const { net, netPaise } = computeNetsFromLedger(ledger);
        return {
            group,
            nets: net,
            netsPaise: netPaise,
            monthStats: month ? computeMonthStats(ledger, month) : null,
            allTimeStats: computeMonthStats(ledger, null),
            nameHints: nameHintsFromLedger(ledger),
        };
    });

    const userIds = [];
    for (const c of computed) {
        (c.group.members || []).forEach((m) => userIds.push(String(m?._id || m)));
        const keys = [...c.nets.keys()];
        for (const stats of [c.monthStats, c.allTimeStats]) {
            if (stats) keys.push(...stats.paid.keys(), ...stats.share.keys());
        }
        keys.forEach((k) => k.startsWith('u:') && userIds.push(k.slice(2)));
    }
    const usersById = await loadUsers(userIds);

    return computed.map((c) => buildGroupBalanceView({ ...c, usersById, meKey }));
};

// Totals across groups: each group is netted on its own, then the positive
// and negative positions are added up separately.
const summarize = (views, month = null) => {
    let owedPaise = 0;
    let owePaise = 0;
    let sharePaise = 0;
    let paidPaise = 0;
    for (const v of views) {
        const p = toPaise(v.myNet);
        if (p > 0) owedPaise += p;
        else owePaise -= p;
        if (v.month) {
            sharePaise += toPaise(v.month.myShare);
            paidPaise += toPaise(v.month.myPaid);
        }
    }
    const out = {
        totals: {
            youAreOwed: fromPaise(owedPaise),
            youOwe: fromPaise(owePaise),
            net: fromPaise(owedPaise - owePaise),
        },
    };
    if (month) out.monthTotals = { groupShare: fromPaise(sharePaise), groupPaid: fromPaise(paidPaise) };
    return out;
};

module.exports = { MONTH_RE, buildGroupBalanceView, buildBalanceViews, summarize };
