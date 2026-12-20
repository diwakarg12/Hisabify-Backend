const test = require('node:test');
const assert = require('node:assert/strict');
const { channelAuth, signedQuery, signal, pusherConfig, userChannel } = require('../src/utils/realtime');

// The worked examples in Pusher's documentation.
const DOC = { key: '278d425bdf160c739803', secret: '7ad3773142a6692b25b8' };

test('private channel auth matches the Pusher docs example', () => {
    assert.equal(
        channelAuth(DOC, '1234.1234', 'private-foobar'),
        '278d425bdf160c739803:58df8b0c36d6982b82c3ecf6b4662e34fe8c25bba48f5369f135bf843651c3a4',
    );
});

test('REST signature matches the Pusher docs example', () => {
    const body = '{"name":"foo","channels":["project-3"],"data":"{\\"some\\":\\"data\\"}"}';
    const q = signedQuery(DOC, 'POST', '/apps/3/events', body, 1353088179);
    assert.match(q, /body_md5=ec365a775a4cd0599faeb73354201b6f/);
    assert.match(q, /auth_signature=da454824c97ba181a32ccc17a72625ba02771f50b50e1e7430e47a1f3f457e6c$/);
});

const ENV = { PUSHER_APP_ID: '9', PUSHER_KEY: 'k', PUSHER_SECRET: 's', PUSHER_CLUSTER: 'ap2', NODE_ENV: 'production' };

test('config: all four or nothing; stand-in hosts only outside production', () => {
    assert.equal(pusherConfig({}), null);
    assert.equal(pusherConfig({ PUSHER_KEY: 'k' }), null);
    const prod = pusherConfig({ ...ENV, PUSHER_HOST: 'http://x', PUSHER_WS_URL: 'ws://x' });
    assert.equal(prod.apiBase, 'https://api-ap2.pusher.com');
    assert.equal(prod.wsUrl, null);
    const local = pusherConfig({ ...ENV, NODE_ENV: 'test', PUSHER_HOST: 'http://x', PUSHER_WS_URL: 'ws://x' });
    assert.equal(local.apiBase, 'http://x');
    assert.equal(local.wsUrl, 'ws://x');
});

test('signal does nothing without config', async () => {
    let calls = 0;
    await signal(
        ['a'],
        { t: 'notif' },
        {
            env: {},
            fetchImpl: async () => {
                calls += 1;
                return { ok: true };
            },
        },
    );
    assert.equal(calls, 0);
});

test('signal: deduplicates, splits above 100 channels, sends only the payload', async () => {
    const bodies = [];
    const fetchImpl = async (url, init) => {
        assert.match(url, /^https:\/\/api-ap2\.pusher\.com\/apps\/9\/events\?auth_key=k&/);
        bodies.push(JSON.parse(init.body));
        return { ok: true };
    };
    const ids = Array.from({ length: 150 }, (_, i) => `u${i}`);
    await signal([...ids, 'u1', null], { t: 'group', id: 'g1' }, { env: ENV, fetchImpl });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].channels.length + bodies[1].channels.length, 150);
    assert.equal(bodies[0].channels[0], userChannel('u0'));
    assert.equal(bodies[0].name, 'signal');
    assert.deepEqual(JSON.parse(bodies[0].data), { t: 'group', id: 'g1' });
});

test('signal never throws (network error or 500)', async () => {
    await signal(
        ['a'],
        { t: 'notif' },
        {
            env: ENV,
            fetchImpl: async () => {
                throw new Error('down');
            },
        },
    );
    await signal(['a'], { t: 'notif' }, { env: ENV, fetchImpl: async () => ({ ok: false, status: 500 }) });
});
