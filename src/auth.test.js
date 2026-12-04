'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword, verifyPassword, createToken, verifyToken, loadSecret } = require('./auth');

const SECRET = 'test-secret';
const T0 = 1_700_000_000_000;

test('the same password hashes differently each time and still verifies', async () => {
    const first = await hashPassword('correct horse battery');
    const second = await hashPassword('correct horse battery');
    assert.notEqual(first, second);
    assert.ok(!first.includes('correct horse battery'));
    assert.equal(await verifyPassword('correct horse battery', first), true);
    assert.equal(await verifyPassword('correct horse battery', second), true);
});

test('a wrong password and a damaged hash are refused', async () => {
    const stored = await hashPassword('correct horse battery');
    assert.equal(await verifyPassword('wrong password', stored), false);
    assert.equal(await verifyPassword('anything', 'not-a-real-hash'), false);
    assert.equal(await verifyPassword('anything', undefined), false);
});

test('a token carries who you are', () => {
    const token = createToken({ sub: 7, role: 'attendee' }, SECRET, { now: T0 });
    const payload = verifyToken(token, SECRET, { now: T0 });
    assert.equal(payload.sub, 7);
    assert.equal(payload.role, 'attendee');
});

test('a token whose role was changed is rejected', () => {
    const token = createToken({ sub: 7, role: 'attendee' }, SECRET, { now: T0 });
    const signature = token.split('.')[1];
    const forgedBody = Buffer.from(
        JSON.stringify({ sub: 7, role: 'organizer', exp: Math.floor(T0 / 1000) + 3600 }),
    ).toString('base64url');
    assert.equal(verifyToken(`${forgedBody}.${signature}`, SECRET, { now: T0 }), null);
});

test('a token signed with a different secret is rejected', () => {
    const token = createToken({ sub: 7, role: 'attendee' }, 'another-secret', { now: T0 });
    assert.equal(verifyToken(token, SECRET, { now: T0 }), null);
});

test('a token stops working exactly when it expires', () => {
    const token = createToken({ sub: 7, role: 'attendee' }, SECRET, { now: T0, lifetimeSeconds: 60 });
    assert.notEqual(verifyToken(token, SECRET, { now: T0 + 59_000 }), null);
    assert.equal(verifyToken(token, SECRET, { now: T0 + 60_000 }), null);
    assert.equal(verifyToken(token, SECRET, { now: T0 + 61_000 }), null);
});

test('garbage instead of a token is rejected', () => {
    for (const bad of [undefined, null, '', 'abc', 'a.b.c', '.', 'e30.']) {
        assert.equal(verifyToken(bad, SECRET, { now: T0 }), null);
    }
});

test('a secret is generated once and then reused', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'nested', 'token-secret');
    const first = loadSecret(file);
    assert.ok(first.length >= 32);
    assert.equal(loadSecret(file), first);
});

test('TOKEN_SECRET from the environment wins', () => {
    const saved = process.env.TOKEN_SECRET;
    process.env.TOKEN_SECRET = 'from-env';
    try {
        assert.equal(loadSecret('/nonexistent/never-created'), 'from-env');
    } finally {
        if (saved === undefined) delete process.env.TOKEN_SECRET;
        else process.env.TOKEN_SECRET = saved;
    }
});