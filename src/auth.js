'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;
const TOKEN_LIFETIME_SECONDS = 60 * 60 * 8;

// Passwords are never stored. We store a random salt and the scrypt hash of the password.
async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, KEY_LENGTH);
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, stored) {
    if (typeof password !== 'string' || typeof stored !== 'string') return false;
    const [scheme, saltText, hashText] = stored.split('$');
    if (scheme !== 'scrypt' || !saltText || !hashText) return false;
    const expected = Buffer.from(hashText, 'base64');
    const actual = await scrypt(password, Buffer.from(saltText, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function sign(data, secret) {
    return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

// A token is  <payload>.<signature>. Anyone can READ the payload, but nobody can
// change it without the secret, because the signature would no longer match.
function createToken(payload, secret, { now = Date.now(), lifetimeSeconds = TOKEN_LIFETIME_SECONDS } = {}) {
    const body = encode({ ...payload, exp: Math.floor(now / 1000) + lifetimeSeconds });
    return `${body}.${sign(body, secret)}`;
}

// Returns the payload if the token is genuine and not expired, otherwise null.
function verifyToken(token, secret, { now = Date.now() } = {}) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, signature] = parts;

    const given = Buffer.from(signature);
    const expected = Buffer.from(sign(body, secret));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

    let payload;
    try {
        payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (!payload || typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return null;
    return payload;
}

// The signing secret comes from the environment, or from a file that is created once
// and kept out of Git. It is never written in the code.
function loadSecret(filename) {
    if (process.env.TOKEN_SECRET) return process.env.TOKEN_SECRET;
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    if (fs.existsSync(filename)) return fs.readFileSync(filename, 'utf8').trim();
    const secret = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(filename, secret, { mode: 0o600 });
    return secret;
}

module.exports = { hashPassword, verifyPassword, createToken, verifyToken, loadSecret };