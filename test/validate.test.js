// The validate middleware (#14) and the reply shape it produces.
const test = require('node:test');
const assert = require('node:assert/strict');
const { validate, firstProblem } = require('../src/middlewares/validate.middleware');
const { wrap } = require('../src/middlewares/envelope.middleware');
const { z, objectId } = require('../src/schemas/common');
const { envProblems, checkEnv } = require('../src/config/env');

const fakeRes = () => {
    const res = { statusCode: 200, body: undefined };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (body) => {
        res.body = body;
        return res;
    };
    return res;
};

const run = (mw, req) => {
    const res = fakeRes();
    let nextCalled = false;
    mw(req, res, () => {
        nextCalled = true;
    });
    return { res, nextCalled };
};

const schemas = {
    params: z.object({ id: objectId('Invalid ID') }),
    body: z.object({ name: z.string().max(5), count: z.number().optional() }),
};

test('valid input: next() and the parsed values replace the request parts', () => {
    const req = { params: { id: '0123456789abcdef01234567' }, body: { name: 'abc', extra: 1 } };
    const { res, nextCalled } = run(validate(schemas), req);
    assert.equal(nextCalled, true);
    assert.equal(res.body, undefined);
    assert.deepEqual(req.body, { name: 'abc' });
});

test('invalid input: 400 with code, first message and the fields', () => {
    const req = { params: { id: '0123456789abcdef01234567' }, body: { name: 'too long', count: 'x' } };
    const { res, nextCalled } = run(validate(schemas), req);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'VALIDATION_FAILED');
    assert.equal(res.body.message, 'name can be at most 5 characters');
    assert.deepEqual(res.body.fields, [
        { in: 'body', path: 'name', message: 'name can be at most 5 characters' },
        { in: 'body', path: 'count', message: 'count must be a number' },
    ]);
});

test('parts are checked in the order given (the first failing part answers)', () => {
    const req = { params: { id: 'bad' }, body: { name: 'too long' } };
    assert.equal(
        run(validate({ body: schemas.body, params: schemas.params }), req).res.body.message,
        'name can be at most 5 characters',
    );
    const req2 = { params: { id: 'bad' }, body: { name: 'too long' } };
    assert.equal(run(validate({ params: schemas.params, body: schemas.body }), req2).res.body.message, 'Invalid ID');
});

test('a missing body counts as {}', () => {
    const { res } = run(validate({ body: z.object({ name: z.string() }) }), {});
    assert.equal(res.body.message, 'name is required');
});

test('a JSON array as the body is refused', () => {
    const { res } = run(validate({ body: z.object({}) }), { body: [1, 2] });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, 'Request must be an object');
});

test('unknown request part is a programming error', () => {
    assert.throws(() => validate({ headers: z.object({}) }), /unknown part/);
});

test('on /api the envelope moves fields into error.details', () => {
    const { res } = run(validate(schemas), { params: { id: 'x' }, body: { name: 'a' } });
    assert.deepEqual(wrap(400, res.body), {
        data: null,
        error: {
            code: 'VALIDATION_FAILED',
            message: 'Invalid ID',
            details: { fields: [{ in: 'params', path: 'id', message: 'Invalid ID' }] },
        },
    });
});

test('firstProblem: null when fine, else the first message', () => {
    const schema = z.object({ a: z.string(), b: z.string() });
    assert.equal(firstProblem(schema, { a: 'x', b: 'y' }), null);
    assert.equal(firstProblem(schema, { a: 1, b: 2 }), 'a must be text');
});

test('env: same rules as before #14', () => {
    assert.deepEqual(envProblems({}), ['JWT_SECRET is not set', 'MONGO_URI is not set']);
    assert.deepEqual(envProblems({ JWT_SECRET: 'short', MONGO_URI: 'mongodb://x' }), [
        'JWT_SECRET must be at least 32 characters (currently 5)',
    ]);
    assert.deepEqual(envProblems({ JWT_SECRET: 'x'.repeat(32), MONGO_URI: 'mongodb://x' }), []);
    assert.throws(() => checkEnv({}, true), /JWT_SECRET is not set/);
    const warn = console.warn;
    let warned = '';
    console.warn = (m) => {
        warned = m;
    };
    try {
        assert.doesNotThrow(() => checkEnv({}, false));
    } finally {
        console.warn = warn;
    }
    assert.match(warned, /ignored outside production/);
});
