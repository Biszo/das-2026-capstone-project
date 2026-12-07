'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTicketCode, verifyTicketCode } = require('./tickets');
const { createToken, verifyToken } = require('./auth');

const SECRET = 'ticket-test-secret';

test('a genuine code gives back its booking reference', () => {
    const code = createTicketCode('TKT-000012', SECRET);
    assert.equal(verifyTicketCode(code, SECRET), 'TKT-000012');
});

test('a code is short enough for a small QR image', () => {
    const code = createTicketCode('TKT-000012', SECRET);
    assert.match(code, /^TKT-000012\.[A-Za-z0-9_-]{22}$/);
    assert.ok(code.length <= 40);
});

test('the same booking always gets the same code, and different bookings differ', () => {
    assert.equal(createTicketCode('TKT-000001', SECRET), createTicketCode('TKT-000001', SECRET));
    assert.notEqual(createTicketCode('TKT-000001', SECRET), createTicketCode('TKT-000002', SECRET));
});

test('a code cannot be moved onto another booking', () => {
    const signature = createTicketCode('TKT-000001', SECRET).split('.')[1];
    assert.equal(verifyTicketCode(`TKT-000002.${signature}`, SECRET), null);
});

test('changing any single character of the signature is caught', () => {
    const code = createTicketCode('TKT-000001', SECRET);
    const start = code.indexOf('.') + 1;
    for (let i = start; i < code.length; i += 1) {
        const replacement = code[i] === 'A' ? 'B' : 'A';
        const forged = code.slice(0, i) + replacement + code.slice(i + 1);
        assert.equal(verifyTicketCode(forged, SECRET), null, `position ${i}`);
    }
});

test('a code made with a different secret is rejected', () => {
    const code = createTicketCode('TKT-000001', 'someone-elses-secret');
    assert.equal(verifyTicketCode(code, SECRET), null);
});

test('garbage instead of a code is rejected', () => {
    const real = createTicketCode('TKT-000001', SECRET);
    const signature = real.split('.')[1];
    const bad = [
        undefined,
        null,
        123,
        {},
        '',
        '   ',
        'TKT-000001',
        'TKT-000001.',
        '.abc',
        `TKT-1.${signature}`,
        `tkt-000001.${signature}`,
        `${real}.extra`,
        `TKT-000001.${signature}`.repeat(10),
        'x'.repeat(5000),
    ];
    for (const value of bad) {
        // The one real exception: a code with surrounding spaces is a pasted code (next test).
        assert.equal(verifyTicketCode(value, SECRET), null, String(value).slice(0, 30));
    }
});

test('spaces around a pasted code are ignored', () => {
    const code = createTicketCode('TKT-000007', SECRET);
    assert.equal(verifyTicketCode(`  ${code}\n`, SECRET), 'TKT-000007');
});

test('a login token is not a ticket and a ticket is not a login token', () => {
    const login = createToken({ sub: 1, role: 'organizer' }, SECRET);
    assert.equal(verifyTicketCode(login, SECRET), null);
    const ticket = createTicketCode('TKT-000001', SECRET);
    assert.equal(verifyToken(ticket, SECRET), null);
});

test('only real booking references can be turned into codes', () => {
    assert.throws(() => createTicketCode('hello', SECRET), TypeError);
    assert.throws(() => createTicketCode('TKT-1', SECRET), TypeError);
    assert.throws(() => createTicketCode(undefined, SECRET), TypeError);
});