'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');
const { createServices } = require('./services');
const { startExpiryJob } = require('./server');

const T0 = 1_700_000_000_000;
const MINUTE = 60 * 1000;
const HOLD = 10 * MINUTE;
const GOOD_CARD = '4242424242424242';
const failsWith = (status, code) => (error) => error.status === status && error.code === code;

// A fake clock the test moves by hand, so nothing ever has to wait.
async function setup(options = {}) {
    const clock = { now: T0 };
    const store = new SqliteStore();
    const services = createServices(store, { now: () => clock.now, holdMs: HOLD, ...options });
    const person = async (role, name) =>
        (
            await store.createUser({
                email: `${name.toLowerCase()}@example.com`,
                name,
                passwordHash: 'not-used',
                role,
            })
        ).user;
    const olu = await person('organizer', 'Olu');
    const ada = await person('attendee', 'Ada');
    const bayo = await person('attendee', 'Bayo');
    const created = await services.createEvent(olu, {
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2027-06-01',
        tiers: [{ name: 'General', priceKobo: 500000, capacity: 2 }],
    });
    await services.publishEvent(olu, created.id);

    const book = (user, name = 'Ada') =>
        services.createBooking(user, created.id, { tierName: 'General', attendeeName: name, quantity: 2 });
    const seatsLeft = async () => (await services.getEvent(null, created.id)).tiers[0].seatsAvailable;
    return { clock, store, services, ada, bayo, eventId: created.id, book, seatsLeft };
}

test('the seats come back exactly when the hold ends', async () => {
    const { clock, ada, book, seatsLeft } = await setup();
    await book(ada);
    assert.equal(await seatsLeft(), 0);
    clock.now = T0 + HOLD - 1;
    assert.equal(await seatsLeft(), 0);
    clock.now = T0 + HOLD;
    assert.equal(await seatsLeft(), 2);
});

test('a booking shows when its hold ends', async () => {
    const { ada, book } = await setup();
    const booking = await book(ada);
    assert.equal(booking.expiresAt, T0 + HOLD);
    assert.equal(booking.status, 'pending');
});

test('paying after the time is up is refused and charges nothing', async () => {
    let charges = 0;
    const { clock, services, ada, eventId, book } = await setup({
        processPayment: async () => {
            charges += 1;
            return { approved: true };
        },
    });
    const { reference } = await book(ada);
    clock.now = T0 + HOLD;
    await assert.rejects(
        services.payBooking(ada, eventId, reference, { cardNumber: GOOD_CARD }),
        failsWith(409, 'HOLD_EXPIRED'),
    );
    assert.equal(charges, 0);
    assert.equal((await services.getBooking(ada, eventId, reference)).status, 'expired');
});

test('paying one millisecond before the time is up still works', async () => {
    const { clock, services, ada, eventId, book } = await setup();
    const { reference } = await book(ada);
    clock.now = T0 + HOLD - 1;
    const paid = await services.payBooking(ada, eventId, reference, { cardNumber: GOOD_CARD });
    assert.equal(paid.status, 'paid');
});

test('a paid booking is never expired', async () => {
    const { clock, services, ada, eventId, book, seatsLeft } = await setup();
    const { reference } = await book(ada);
    clock.now = T0 + MINUTE;
    await services.payBooking(ada, eventId, reference, { cardNumber: GOOD_CARD });
    clock.now = T0 + 24 * 60 * MINUTE;
    assert.equal((await services.getBooking(ada, eventId, reference)).status, 'paid');
    assert.equal(await seatsLeft(), 0);
});

test('expired seats can be booked by someone else', async () => {
    const { clock, services, ada, bayo, eventId, book } = await setup();
    await book(ada);
    await assert.rejects(book(bayo, 'Bayo'), failsWith(409, 'SOLD_OUT'));
    clock.now = T0 + HOLD;
    const second = await book(bayo, 'Bayo');
    assert.equal(second.status, 'pending');
    assert.equal((await services.getEvent(null, eventId)).tiers[0].seatsAvailable, 0);
});

test('cancelling an expired booking is refused', async () => {
    const { clock, services, ada, eventId, book } = await setup();
    const { reference } = await book(ada);
    clock.now = T0 + HOLD;
    await assert.rejects(
        services.cancelBooking(ada, eventId, reference),
        failsWith(409, 'INVALID_TRANSITION'),
    );
});

test('the job gives seats back without any request from a customer', async () => {
    const { clock, store, services, ada, book } = await setup();
    await book(ada);
    clock.now = T0 + HOLD;
    assert.equal(await services.expireHolds(), 1);
    // Read straight from the database, so no request could have done it.
    assert.equal((await store.getEvent(1)).tiers[0].seatsSold, 0);
});

test('running the job again changes nothing', async () => {
    const { clock, store, services, ada, book } = await setup();
    await book(ada);
    clock.now = T0 + HOLD;
    assert.equal(await services.expireHolds(), 1);
    assert.equal(await services.expireHolds(), 0);
    assert.equal((await store.getEvent(1)).tiers[0].seatsSold, 0);
});

test('the scheduled job keeps calling the expiry check', async () => {
    let calls = 0;
    const timer = startExpiryJob(
        {
            expireHolds: async () => {
                calls += 1;
                return 0;
            },
        },
        10,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    clearInterval(timer);
    assert.ok(calls >= 2, `expected several calls, got ${calls}`);
});