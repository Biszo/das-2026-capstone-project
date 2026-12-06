'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');
const { createServices } = require('./services');

const DAY = 24 * 60 * 60 * 1000;
const EVENT_DATE = '2027-01-10';
const START = Date.parse(EVENT_DATE);
const GOOD_CARD = '4242424242424242';
const failsWith = (status, code) => (error) => error.status === status && error.code === code;

// The fake clock starts 30 days before the event and is moved by hand.
async function setup({ eventDate = EVENT_DATE, priceKobo = 500000 } = {}) {
    const clock = { now: START - 30 * DAY };
    const store = new SqliteStore();
    // A very long hold, so unpaid bookings do not expire while the clock jumps around.
    const services = createServices(store, { now: () => clock.now, holdMs: 365 * DAY });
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
        date: eventDate,
        tiers: [{ name: 'General', priceKobo, capacity: 3 }],
    });
    await services.publishEvent(olu, created.id);

    const reserve = (user, quantity = 1) =>
        services.createBooking(user, created.id, {
            tierName: 'General',
            attendeeName: user.name,
            quantity,
        });
    const bookAndPay = async (user = ada, quantity = 1) => {
        const booking = await reserve(user, quantity);
        await services.payBooking(user, created.id, booking.reference, { cardNumber: GOOD_CARD });
        return booking.reference;
    };
    const seatsLeft = async () => (await services.getEvent(null, created.id)).tiers[0].seatsAvailable;
    return { clock, services, ada, bayo, eventId: created.id, reserve, bookAndPay, seatsLeft };
}

test('cancelling a week or more before gives a full refund and frees the seats', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay();
    assert.equal(await seatsLeft(), 2);
    clock.now = START - 10 * DAY;
    const result = await services.cancelBooking(ada, eventId, ref);
    assert.equal(result.refundKobo, 500000);
    assert.equal(result.seatsReleased, 1);
    assert.equal(result.booking.status, 'cancelled');
    assert.equal(result.booking.refundKobo, 500000);
    assert.equal(await seatsLeft(), 3);
});

test('cancelling between 48 hours and a week before gives half', async () => {
    const { clock, services, ada, eventId, bookAndPay } = await setup();
    const ref = await bookAndPay();
    clock.now = START - 5 * DAY;
    assert.equal((await services.cancelBooking(ada, eventId, ref)).refundKobo, 250000);
});

test('cancelling under 48 hours before refunds nothing but is allowed and frees the seats', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay();
    clock.now = START - DAY;
    const result = await services.cancelBooking(ada, eventId, ref);
    assert.equal(result.refundKobo, 0);
    assert.equal(result.booking.status, 'cancelled');
    assert.equal(await seatsLeft(), 3);
});

test('the refund boundaries hold through the whole service', async () => {
    const { clock, services, ada, eventId, bookAndPay } = await setup();
    const first = await bookAndPay();
    const second = await bookAndPay();
    clock.now = START - 7 * DAY;
    assert.equal((await services.cancelBooking(ada, eventId, first)).refundKobo, 500000);
    clock.now = START - 7 * DAY + 1;
    assert.equal((await services.cancelBooking(ada, eventId, second)).refundKobo, 250000);
});

test('once the event has started, cancelling is refused and nothing changes', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay();
    clock.now = START;
    await assert.rejects(
        services.cancelBooking(ada, eventId, ref),
        failsWith(409, 'CANCELLATION_CLOSED'),
    );
    assert.equal((await services.getBooking(ada, eventId, ref)).status, 'paid');
    assert.equal(await seatsLeft(), 2);
});

test('cancelling twice is refused and the seats are released only once', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay(ada, 2);
    assert.equal(await seatsLeft(), 1);
    clock.now = START - 10 * DAY;
    await services.cancelBooking(ada, eventId, ref);
    assert.equal(await seatsLeft(), 3);
    await assert.rejects(
        services.cancelBooking(ada, eventId, ref),
        failsWith(409, 'INVALID_TRANSITION'),
    );
    assert.equal(await seatsLeft(), 3);
});

test('two cancels at the same moment release the seats once', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay(ada, 2);
    clock.now = START - 10 * DAY;
    const results = await Promise.allSettled([
        services.cancelBooking(ada, eventId, ref),
        services.cancelBooking(ada, eventId, ref),
    ]);
    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason.code, 'INVALID_TRANSITION');
    assert.equal(won[0].value.refundKobo, 1000000);
    assert.equal(await seatsLeft(), 3);
});

test('cancelling an unpaid booking refunds nothing and frees the seats', async () => {
    const { services, ada, eventId, reserve, seatsLeft } = await setup();
    const booking = await reserve(ada, 2);
    assert.equal(await seatsLeft(), 1);
    const result = await services.cancelBooking(ada, eventId, booking.reference);
    assert.equal(result.refundKobo, 0);
    assert.equal(await seatsLeft(), 3);
});

test('the quote shows the refund first and changes nothing', async () => {
    const { clock, services, ada, eventId, bookAndPay, seatsLeft } = await setup();
    const ref = await bookAndPay();
    clock.now = START - 5 * DAY;
    const quote = await services.quoteCancellation(ada, eventId, ref);
    assert.deepEqual(quote, { allowed: true, percent: 50, refundKobo: 250000, paid: true });
    assert.equal((await services.getBooking(ada, eventId, ref)).status, 'paid');
    assert.equal(await seatsLeft(), 2);
    const result = await services.cancelBooking(ada, eventId, ref);
    assert.equal(result.refundKobo, quote.refundKobo);
});

test('the quote says so when cancelling is closed, and for unpaid bookings', async () => {
    const { clock, services, ada, eventId, reserve, bookAndPay } = await setup();
    const unpaid = await reserve(ada);
    assert.deepEqual(await services.quoteCancellation(ada, eventId, unpaid.reference), {
        allowed: true,
        percent: 0,
        refundKobo: 0,
        paid: false,
    });
    const paid = await bookAndPay();
    clock.now = START + DAY;
    assert.deepEqual(await services.quoteCancellation(ada, eventId, paid), {
        allowed: false,
        percent: 0,
        refundKobo: 0,
        paid: true,
    });
});

test('another attendee cannot quote or cancel your booking', async () => {
    const { services, bayo, eventId, bookAndPay } = await setup();
    const ref = await bookAndPay();
    await assert.rejects(services.quoteCancellation(bayo, eventId, ref), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.cancelBooking(bayo, eventId, ref), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.quoteCancellation(null, eventId, ref), failsWith(401, 'UNAUTHENTICATED'));
});

test('refunds are whole kobo, rounded down', async () => {
    const { clock, services, ada, eventId, bookAndPay } = await setup({ priceKobo: 12345 });
    const ref = await bookAndPay();
    clock.now = START - 5 * DAY;
    assert.equal((await services.cancelBooking(ada, eventId, ref)).refundKobo, 6172);
});

test('a cancelled booking cannot be paid again', async () => {
    const { clock, services, ada, eventId, bookAndPay } = await setup();
    const ref = await bookAndPay();
    clock.now = START - 10 * DAY;
    await services.cancelBooking(ada, eventId, ref);
    await assert.rejects(
        services.payBooking(ada, eventId, ref, { cardNumber: GOOD_CARD }),
        failsWith(409, 'INVALID_TRANSITION'),
    );
});

test('an event with no date always refunds in full', async () => {
    const { clock, services, ada, eventId, bookAndPay } = await setup({ eventDate: null });
    const ref = await bookAndPay();
    clock.now = START + 100 * DAY;
    assert.equal((await services.cancelBooking(ada, eventId, ref)).refundKobo, 500000);
});