'use strict';

const HOUR_MS = 60 * 60 * 1000;

// From the most generous to the least. minHours is how many hours must remain before
// the event starts for that row to apply. The boundary itself counts (exactly 168 hours
// before still gets the full refund).
const REFUND_TIERS = [
    { minHours: 7 * 24, percent: 100 },
    { minHours: 2 * 24, percent: 50 },
    { minHours: 0, percent: 0 },
];

// now is passed in, never read from the real clock, so tests can pick any moment.
function refundFor({ totalPriceKobo, eventDate, now }) {
    if (!Number.isSafeInteger(totalPriceKobo) || totalPriceKobo < 0) {
        throw new TypeError('The price must be a whole number of kobo, zero or more.');
    }
    if (!Number.isFinite(now)) {
        throw new TypeError('now must be a time in milliseconds.');
    }
    if (eventDate === null || eventDate === undefined) {
        return { allowed: true, percent: 100, refundKobo: totalPriceKobo };
    }

    const start = Date.parse(eventDate);
    if (Number.isNaN(start)) {
        throw new TypeError('The event date is not a valid date.');
    }

    const msLeft = start - now;
    if (msLeft <= 0) {
        return { allowed: false, percent: 0, refundKobo: 0 };
    }

    const tier = REFUND_TIERS.find((row) => msLeft >= row.minHours * HOUR_MS);
    // Whole kobo, rounded down: never refund more than was paid.
    const refundKobo = Math.floor((totalPriceKobo * tier.percent) / 100);
    return { allowed: true, percent: tier.percent, refundKobo };
}

module.exports = { refundFor, REFUND_TIERS };