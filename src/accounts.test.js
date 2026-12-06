'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore, SCHEMA_VERSION } = require('./sqlite-store');
const { createAccounts } = require('./accounts');
const { createToken } = require('./auth');

const SECRET = 'accounts-test-secret';
const T0 = 1_700_000_000_000;

function setup(options = {}) {
    const store = new SqliteStore();
    return { store, accounts: createAccounts(store, { secret: SECRET, ...options }) };
}

const ada = {
    email: 'ada@example.com',
    name: 'Ada',
    password: 'long enough password',
    role: 'attendee',
};
const failsWith = (status, code) => (error) => error.status === status && error.code === code;

test('signing up gives a token and never returns the password', async () => {
    const { accounts } = setup();
    const session = await accounts.signup(ada);
    assert.equal(typeof session.token, 'string');
    assert.equal(session.user.role, 'attendee');
    assert.equal(session.user.passwordHash, undefined);
    assert.equal(session.user.password, undefined);
});

test('the password is stored only as a hash', async () => {
    const { store, accounts } = setup();
    await accounts.signup(ada);
    const row = store.db.prepare('SELECT password_hash FROM users WHERE email = ?').get(ada.email);
    assert.ok(row.password_hash.startsWith('scrypt$'));
    assert.ok(!row.password_hash.includes(ada.password));
});

test('emails are saved in lower case and cannot be registered twice', async () => {
    const { accounts } = setup();
    const session = await accounts.signup({ ...ada, email: ' Ada@Example.com ' });
    assert.equal(session.user.email, 'ada@example.com');
    await assert.rejects(
        accounts.signup({ ...ada, email: 'ADA@EXAMPLE.COM' }),
        failsWith(409, 'EMAIL_TAKEN'),
    );
});

test('bad signup details are rejected with 400', async () => {
    const { accounts } = setup();
    const bad = [
        { ...ada, email: 'not-an-email' },
        { ...ada, name: '   ' },
        { ...ada, password: 'short' },
        { ...ada, password: 'x'.repeat(201) },
        { ...ada, role: 'staff' },
        { ...ada, role: 'admin' },
        {},
    ];
    for (const input of bad) {
        await assert.rejects(accounts.signup(input), failsWith(400, 'VALIDATION'));
    }
});

test('logging in with the right password works, whatever the email case', async () => {
    const { accounts } = setup();
    await accounts.signup(ada);
    const session = await accounts.login({ email: 'ADA@example.com', password: ada.password });
    const user = await accounts.authenticate(session.token);
    assert.equal(user.email, 'ada@example.com');
});

test('a wrong password and an unknown email give the same answer', async () => {
    const { accounts } = setup();
    await accounts.signup(ada);
    const errors = [];
    const attempts = [
        { email: ada.email, password: 'a wrong password' },
        { email: 'nobody@example.com', password: 'whatever it is' },
    ];
    for (const input of attempts) {
        await assert.rejects(accounts.login(input), (error) => {
            errors.push(error);
            return error.status === 401 && error.code === 'INVALID_CREDENTIALS';
        });
    }
    assert.equal(errors[0].message, errors[1].message);
});

test('a good token is turned back into the user', async () => {
    const { accounts } = setup();
    const session = await accounts.signup(ada);
    const user = await accounts.authenticate(session.token);
    assert.deepEqual(user, session.user);
});

test('missing, garbage and wrongly signed tokens are rejected', async () => {
    const { accounts } = setup();
    const session = await accounts.signup(ada);
    const foreign = createToken({ sub: session.user.id, role: 'attendee' }, 'someone-elses-secret');
    for (const bad of [undefined, '', 'garbage', 'a.b', foreign]) {
        await assert.rejects(accounts.authenticate(bad), failsWith(401, 'UNAUTHENTICATED'));
    }
});

test('a login expires after its lifetime', async () => {
    let clock = T0;
    const { accounts } = setup({ now: () => clock });
    const session = await accounts.signup(ada);
    assert.equal((await accounts.authenticate(session.token)).email, ada.email);
    clock += 9 * 60 * 60 * 1000;
    await assert.rejects(accounts.authenticate(session.token), failsWith(401, 'UNAUTHENTICATED'));
});

test('a validly signed token for a user that does not exist is rejected', async () => {
    const { accounts } = setup();
    const token = createToken({ sub: 999, role: 'organizer' }, SECRET);
    await assert.rejects(accounts.authenticate(token), failsWith(401, 'UNAUTHENTICATED'));
});

test('the role comes from the database, not from the token', async () => {
    const { accounts } = setup();
    const session = await accounts.signup(ada);
    // A correctly signed token that CLAIMS organizer, for a real attendee.
    const token = createToken({ sub: session.user.id, role: 'organizer' }, SECRET);
    assert.equal((await accounts.authenticate(token)).role, 'attendee');
});

test('a fresh database is at schema version 2', () => {
    const { store } = setup();
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
});