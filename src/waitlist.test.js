'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');
const { createServices } = require('./services');

const T0 = 1_700_000_000_000;
const MINUTE = 60 * 1000;
const HOLD = 10 * MINUTE;
const OFFER = 15 * MINUTE;
const GOOD_CARD = '4242424242424242';
const failsWith = (status, code) => (error) => error.status === status && error.code === code;

// One organizer and five attendees, and a published event with one ticket type.
// The fake clock starts years before the event, so refunds are in full.
async function setup({ capacity = 1 } = {}) {
    const clock = { now: T0 };
    const store = new SqliteStore();
    const services = createServices(store, { now: () => clock.now, holdMs: HOLD, offerMs: OFFER });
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
    const zed = await person('attendee', 'Zed');
    const ada = await person('attendee', 'Ada');
    const bayo = await person('attendee', 'Bayo');
    const chika = await person('attendee', 'Chika');
    const created = await services.createEvent(olu, {
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2027-06-01',
        tiers: [{ name: 'General', priceKobo: 500000, capacity }],
    });
    await services.publishEvent(olu, created.id);

    const eventId = created.id;
    const reserve = (user, quantity = 1) =>
        services.createBooking(user, eventId, { tierName: 'General', attendeeName: user.name, quantity });
    const wait = (user, quantity = 1) =>
        services.joinWaitlist(user, eventId, { tierName: 'General', quantity });
    const mine = async (user) => (await services.listMyWaitlist(user))[0];
    const seatsLeft = async () => (await services.getEvent(null, eventId)).tiers[0].seatsAvailable;
    return { clock, store, services, olu, zed, ada, bayo, chika, eventId, reserve, wait, mine, seatsLeft };
}

test('only a sold-out ticket type has a waitlist', async () => {
    const { services, zed, ada, chika, eventId, reserve, wait } = await setup({ capacity: 2 });
    await reserve(zed);
    await assert.rejects(wait(ada), failsWith(409, 'NOT_SOLD_OUT'));
    await reserve(chika);
    assert.equal((await wait(ada)).status, 'waiting');
    assert.equal((await services.getEvent(null, eventId)).tiers[0].seatsAvailable, 0);
});

test('only logged-in attendees can join', async () => {
    const { olu, zed, reserve, wait } = await setup();
    await reserve(zed);
    await assert.rejects(wait(null), failsWith(401, 'UNAUTHENTICATED'));
    await assert.rejects(wait(olu), failsWith(403, 'FORBIDDEN'));
});

test('joining twice is refused', async () => {
    const { zed, ada, reserve, wait } = await setup();
    await reserve(zed);
    await wait(ada);
    await assert.rejects(wait(ada), failsWith(409, 'ALREADY_WAITING'));
});

test('a draft event or an unknown event has no waitlist', async () => {
    const { services, olu, zed, ada, reserve } = await setup();
    await reserve(zed);
    const draft = await services.createEvent(olu, {
        name: 'Draft',
        city: null,
        date: null,
        tiers: [{ name: 'General', priceKobo: 1000, capacity: 1 }],
    });
    const body = { tierName: 'General', quantity: 1 };
    await assert.rejects(services.joinWaitlist(ada, draft.id, body), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.joinWaitlist(ada, 'evt_99', body), failsWith(404, 'NOT_FOUND'));
});

test('bad waitlist requests are rejected', async () => {
    const { services, zed, ada, eventId, reserve } = await setup();
    await reserve(zed);
    const join = (body) => services.joinWaitlist(ada, eventId, body);
    await assert.rejects(join({ tierName: 'General', quantity: 0 }), failsWith(400, 'VALIDATION'));
    await assert.rejects(join({ tierName: 'General', quantity: 11 }), failsWith(400, 'VALIDATION'));
    await assert.rejects(join({ quantity: 1 }), failsWith(400, 'VALIDATION'));
    await assert.rejects(join({ tierName: 'VIP', quantity: 1 }), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(
        join({ tierName: 'General', quantity: 1, attendeeName: '  ' }),
        failsWith(400, 'VALIDATION'),
    );
});

test('freed seats are offered to the first person, who pays like any booking', async () => {
    const { services, zed, ada, bayo, eventId, reserve, wait, mine, seatsLeft } = await setup();
    const held = await reserve(zed);
    assert.equal((await wait(ada)).position, 1);
    assert.equal((await wait(bayo)).position, 2);

    await services.cancelBooking(zed, eventId, held.reference);

    const offer = await mine(ada);
    assert.equal(offer.status, 'offered');
    assert.equal(offer.offerExpiresAt, T0 + OFFER);
    assert.ok(offer.bookingReference);
    assert.equal(await seatsLeft(), 0); // the seats are held for Ada, not on sale

    const paid = await services.payBooking(ada, eventId, offer.bookingReference, { cardNumber: GOOD_CARD });
    assert.equal(paid.status, 'paid');
    assert.equal((await mine(ada)).status, 'fulfilled');
    const bayoEntry = await mine(bayo);
    assert.equal(bayoEntry.status, 'waiting');
    assert.equal(bayoEntry.position, 1);
});

test('an offer that runs out passes to the next person', async () => {
    const { clock, services, zed, ada, bayo, eventId, reserve, wait, mine, seatsLeft } = await setup();
    const held = await reserve(zed);
    await wait(ada);
    await wait(bayo);
    await services.cancelBooking(zed, eventId, held.reference);
    const adaRef = (await mine(ada)).bookingReference;

    clock.now = T0 + OFFER - 1;
    assert.equal((await mine(ada)).status, 'offered');

    clock.now = T0 + OFFER;
    assert.equal((await mine(ada)).status, 'lapsed');
    const bayoEntry = await mine(bayo);
    assert.equal(bayoEntry.status, 'offered');
    assert.equal(bayoEntry.offerExpiresAt, T0 + 2 * OFFER);
    await assert.rejects(
        services.payBooking(ada, eventId, adaRef, { cardNumber: GOOD_CARD }),
        failsWith(409, 'HOLD_EXPIRED'),
    );

    clock.now = T0 + 2 * OFFER;
    assert.equal((await mine(bayo)).status, 'lapsed');
    assert.equal(await seatsLeft(), 1); // nobody left in line, so the seat is on sale again
});

test('declining an offer by cancelling passes it on', async () => {
    const { clock, services, zed, ada, bayo, eventId, reserve, wait, mine } = await setup();
    const held = await reserve(zed);
    await wait(ada);
    await wait(bayo);
    await services.cancelBooking(zed, eventId, held.reference);

    clock.now = T0 + 1000;
    const declined = await services.cancelBooking(ada, eventId, (await mine(ada)).bookingReference);
    assert.equal(declined.booking.status, 'cancelled');
    assert.equal((await mine(ada)).status, 'lapsed');
    const bayoEntry = await mine(bayo);
    assert.equal(bayoEntry.status, 'offered');
    assert.equal(bayoEntry.offerExpiresAt, T0 + 1000 + OFFER);
});

test('an offer belongs to the person it was made to', async () => {
    const { services, zed, ada, bayo, eventId, reserve, wait, mine } = await setup();
    const held = await reserve(zed);
    await wait(ada);
    await services.cancelBooking(zed, eventId, held.reference);
    const ref = (await mine(ada)).bookingReference;
    await assert.rejects(
        services.payBooking(bayo, eventId, ref, { cardNumber: GOOD_CARD }),
        failsWith(404, 'NOT_FOUND'),
    );
    await assert.rejects(services.cancelBooking(bayo, eventId, ref), failsWith(404, 'NOT_FOUND'));
});

test('an unpaid hold that runs out feeds the waitlist too', async () => {
    const { clock, zed, ada, reserve, wait, mine } = await setup();
    await reserve(zed);
    await wait(ada);
    clock.now = T0 + HOLD;
    const offer = await mine(ada);
    assert.equal(offer.status, 'offered');
    assert.equal(offer.offerExpiresAt, T0 + HOLD + OFFER);
});

test('cancelling a paid booking for a refund feeds the waitlist too', async () => {
    const { services, zed, ada, eventId, reserve, wait, mine } = await setup();
    const held = await reserve(zed);
    await services.payBooking(zed, eventId, held.reference, { cardNumber: GOOD_CARD });
    await wait(ada);
    const result = await services.cancelBooking(zed, eventId, held.reference);
    assert.equal(result.refundKobo, 500000);
    assert.equal((await mine(ada)).status, 'offered');
});

test('leaving the waitlist: only while waiting, and only your own place', async () => {
    const { services, zed, ada, bayo, eventId, reserve, wait, mine } = await setup();
    const held = await reserve(zed);
    const adaEntry = await wait(ada);
    await wait(bayo);

    await assert.rejects(services.leaveWaitlist(bayo, adaEntry.id), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.leaveWaitlist(ada, 'abc'), failsWith(404, 'NOT_FOUND'));
    assert.equal((await services.leaveWaitlist(ada, adaEntry.id)).status, 'left');
    await assert.rejects(services.leaveWaitlist(ada, adaEntry.id), failsWith(409, 'NOT_WAITING'));
    assert.equal((await mine(bayo)).position, 1);

    // The freed seat now goes to Bayo. Bayo cannot "leave" an offer: they cancel it instead.
    await services.cancelBooking(zed, eventId, held.reference);
    const bayoEntry = await mine(bayo);
    assert.equal(bayoEntry.status, 'offered');
    await assert.rejects(services.leaveWaitlist(bayo, bayoEntry.id), failsWith(409, 'NOT_WAITING'));

    // Ada gave up her place, so she can join again later, at the back of the line.
    assert.equal((await wait(ada)).position, 1);
});

test('everyone sees only their own places, with their place in line', async () => {
    const { services, zed, ada, bayo, reserve, wait } = await setup();
    await reserve(zed);
    await wait(ada);
    await wait(bayo);
    const adas = await services.listMyWaitlist(ada);
    const bayos = await services.listMyWaitlist(bayo);
    assert.equal(adas.length, 1);
    assert.equal(adas[0].position, 1);
    assert.equal(adas[0].eventName, 'Lagos Live');
    assert.equal(adas[0].tierName, 'General');
    assert.equal(adas[0].userId, undefined);
    assert.equal(bayos[0].position, 2);
    assert.equal(adas[0].eventId, 'evt_1');
});

test('two cancels at the same moment offer the seat to only one person', async () => {
    const { services, zed, ada, bayo, eventId, reserve, wait, mine, seatsLeft } = await setup();
    const held = await reserve(zed);
    await wait(ada);
    await wait(bayo);
    const results = await Promise.allSettled([
        services.cancelBooking(zed, eventId, held.reference),
        services.cancelBooking(zed, eventId, held.reference),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await mine(ada)).status, 'offered');
    assert.equal((await mine(bayo)).status, 'waiting');
    assert.equal(await seatsLeft(), 0);
});