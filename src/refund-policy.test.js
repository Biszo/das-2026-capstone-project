'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { refundFor } = require('./refund-policy');

const HOUR = 60 * 60 * 1000;
const EVENT_DATE = '2026-12-20';
const START = Date.parse(EVENT_DATE);
const before = (ms) => START - ms;
const refund = (now, totalPriceKobo = 500000, eventDate = EVENT_DATE) =>
    refundFor({ totalPriceKobo, eventDate, now });

test('a week or more before the event gives a full refund', () => {
    assert.deepEqual(refund(before(7 * 24 * HOUR)), { allowed: true, percent: 100, refundKobo: 500000 });
    assert.equal(refund(before(30 * 24 * HOUR)).refundKobo, 500000);
});

test('one millisecond under a week gives half', () => {
    assert.deepEqual(refund(before(7 * 24 * HOUR - 1)), { allowed: true, percent: 50, refundKobo: 250000 });
});

test('exactly 48 hours before still gives half', () => {
    assert.equal(refund(before(48 * HOUR)).percent, 50);
});

test('under 48 hours gives nothing back, but cancelling is still allowed', () => {
    assert.deepEqual(refund(before(48 * HOUR - 1)), { allowed: true, percent: 0, refundKobo: 0 });
    assert.deepEqual(refund(before(1)), { allowed: true, percent: 0, refundKobo: 0 });
});

test('once the event has started, cancelling is not allowed', () => {
    assert.deepEqual(refund(START), { allowed: false, percent: 0, refundKobo: 0 });
    assert.equal(refund(START + HOUR).allowed, false);
});

test('an event with no date gives a full refund', () => {
    assert.equal(refund(START, 500000, null).refundKobo, 500000);
    assert.equal(refundFor({ totalPriceKobo: 500000, now: START }).percent, 100);
});

test('a bad date or a bad amount is rejected', () => {
    assert.throws(() => refund(START, 500000, 'not a date'), TypeError);
    assert.throws(() => refund(START, -1), TypeError);
    assert.throws(() => refund(START, 12.5), TypeError);
    assert.throws(() => refund(Number.NaN), TypeError);
});

test('refunds are whole kobo and never more than was paid', () => {
    const half = refund(before(3 * 24 * HOUR), 12345);
    assert.equal(half.refundKobo, 6172);
    assert.ok(half.refundKobo <= 12345);
    assert.ok(Number.isInteger(half.refundKobo));
});

test('a free booking refunds nothing', () => {
    assert.equal(refund(before(30 * 24 * HOUR), 0).refundKobo, 0);
});