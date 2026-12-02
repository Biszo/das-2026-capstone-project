'use strict';

const crypto = require('node:crypto');
const { hashPassword, verifyPassword, createToken, verifyToken } = require('./auth');
const { ApiError, guarded } = require('./services');

// Staff accounts are created by organizers later (Build 9), not by self-signup.
const SELF_SIGNUP_ROLES = ['attendee', 'organizer'];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

function createAccounts(store, options = {}) {
    // With no secret given, a random one is made. Tokens then stop working on restart,
    // which is safe. The real server passes a stored secret (see server.js).
    const secret = options.secret || crypto.randomBytes(32).toString('base64url');
    const now = options.now || (() => Date.now());

    // Checked when an email is unknown, so "no such user" takes as long as "wrong password".
    const decoyHash = hashPassword('decoy-password');

    const present = (user) => ({ id: user.id, email: user.email, name: user.name, role: user.role });

    function startSession(user) {
        const token = createToken({ sub: user.id, role: user.role }, secret, { now: now() });
        return { token, user: present(user) };
    }

    async function signup(input) {
        const body = input || {};
        if (typeof body.email !== 'string' || !EMAIL_PATTERN.test(body.email.trim())) {
            throw new ApiError(400, 'VALIDATION', 'Enter a valid email address.');
        }
        if (typeof body.name !== 'string' || body.name.trim() === '') {
            throw new ApiError(400, 'VALIDATION', 'Enter your name.');
        }
        if (
            typeof body.password !== 'string' ||
            body.password.length < MIN_PASSWORD_LENGTH ||
            body.password.length > MAX_PASSWORD_LENGTH
        ) {
            throw new ApiError(
                400,
                'VALIDATION',
                `Password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`,
            );
        }
        if (!SELF_SIGNUP_ROLES.includes(body.role)) {
            throw new ApiError(400, 'VALIDATION', 'Role must be attendee or organizer.');
        }

        const result = await store.createUser({
            email: body.email.trim().toLowerCase(),
            name: body.name.trim(),
            passwordHash: await hashPassword(body.password),
            role: body.role,
        });
        if (result.outcome === 'email_taken') {
            throw new ApiError(409, 'EMAIL_TAKEN', 'That email is already registered.');
        }
        return startSession(result.user);
    }

    async function login(input) {
        const body = input || {};
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password =
            typeof body.password === 'string' && body.password.length <= MAX_PASSWORD_LENGTH
                ? body.password
                : '';

        const user = email ? await store.findUserByEmail(email) : null;
        const passwordOk = await verifyPassword(password, user ? user.passwordHash : await decoyHash);
        // One message for both cases, so the answer never reveals which emails exist.
        if (!user || !passwordOk) {
            throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
        }
        return startSession(user);
    }

    // Turns a token into a user. The role is read from the DATABASE, not from the token,
    // so a changed or removed account takes effect straight away.
    async function authenticate(token) {
        const payload = verifyToken(token, secret, { now: now() });
        const user = payload ? await store.getUser(payload.sub) : null;
        if (!user) throw new ApiError(401, 'UNAUTHENTICATED', 'Please log in.');
        return present(user);
    }

    return {
        signup: guarded(signup),
        login: guarded(login),
        authenticate: guarded(authenticate),
    };
}

module.exports = { createAccounts };