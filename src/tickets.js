'use strict';

const crypto = require('node:crypto');

// A ticket code is  <reference>.<signature>  for example  TKT-000012.k3JxQ...
// The reference can be read by anyone, but nobody can make a valid signature without the
// secret, so a code that was typed up or edited is caught. This is SIGNING, not encrypting.
const SIGNATURE_LENGTH = 22; // 22 base64url characters carry 132 bits of an HMAC-SHA-256
const REFERENCE_PATTERN = /^TKT-\d{6,}$/;
const MAX_CODE_LENGTH = 100;

// Tickets get their own key, made from the main secret, so a login token can never be used as
// a ticket and a ticket can never be used as a login token.
function ticketKey(secret) {
    return crypto.createHmac('sha256', secret).update('ticket-signing-key-v1').digest();
}

function sign(reference, secret) {
    return crypto
        .createHmac('sha256', ticketKey(secret))
        .update(reference)
        .digest('base64url')
        .slice(0, SIGNATURE_LENGTH);
}

function createTicketCode(reference, secret) {
    if (typeof reference !== 'string' || !REFERENCE_PATTERN.test(reference)) {
        throw new TypeError('A ticket code needs a booking reference such as TKT-000012.');
    }
    return `${reference}.${sign(reference, secret)}`;
}

// Returns the booking reference if the code is genuine, otherwise null.
function verifyTicketCode(code, secret) {
    if (typeof code !== 'string' || code.length > MAX_CODE_LENGTH) return null;
    const parts = code.trim().split('.');
    if (parts.length !== 2) return null;
    const [reference, signature] = parts;
    if (!REFERENCE_PATTERN.test(reference)) return null;

    const given = Buffer.from(signature);
    const expected = Buffer.from(sign(reference, secret));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    return reference;
}

module.exports = { createTicketCode, verifyTicketCode };