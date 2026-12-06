'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');

const T = 1_700_000_000_000;
const OFFER = 15 * 60 * 1000;
const FAR = T + 10 ** 10; // a hold that never runs out during a test

// One organizer, one event with one ticket type, and four attendees.
async function setup(capacity = 1) {
    const store = new SqliteStore();
    const make = async (role, name) =>
        (
            await store.createUser({
                email: `${name.toLowerCase()}@example.com`,
                name,
                passwordHash: 'not-used',
                role,
            })
        ).user;
    const olu = await make('organizer', 'Olu');
    const eventId = await store.createEvent(
        {
            name: 'Lagos Live',
            city: 'Lagos',
            date: '2027-06-01',
            tiers: [{ name: 'General', priceKobo: 500000, capacity }],
        },
        olu.id,
    );
    return {
        store,
        eventId,
        zed: await make('attendee', 'Zed'),
        ada: await make('attendee', 'Ada'),
        bayo: await make('attendee', 'Bayo'),
        chika: await make('attendee', 'Chika'),
    };
}

const hold = async (store, eventId, user, quantity = 1) => {
    const result = await store.createBooking({
        eventId,
        tierName: 'General',
        attendeeName: user.name,
        quantity,
        userId: user.id,
        expiresAt: FAR,
    });
    assert.equal(result.outcome, 'ok');
    return result.booking;
};
const join = (store, eventId, user, quantity = 1) =>
    store.joinWaitlist({
        eventId,
        tierName: 'General',
        userId: user.id,
        attendeeName: user.name,
        quantity,
        now: T,
    });
const entryOf = async (store, user) => (await store.listWaitlistForUser(user.id))[0];
const release = (store, booking, now = T) =>
    store.changeBookingStatus(booking.reference, 'pending', 'cancelled', {
        releaseSeats: true,
        offer: { now, offerMs: OFFER },
    });
const seatsSold = async (store, eventId) => (await store.getEvent(eventId)).tiers[0].seatsSold;

test('only a sold-out ticket type has a waitlist', async () => {
    const { store, eventId, zed, ada } = await setup(2);
    await hold(store, eventId, zed);
    assert.deepEqual(await join(store, eventId, ada), { outcome: 'not_sold_out', seatsAvailable: 1 });
    const missing = await store.joinWaitlist({
        eventId,
        tierName: 'VIP',
        userId: ada.id,
        attendeeName: 'Ada',
        quantity: 1,
        now: T,
    });
    assert.equal(missing.outcome, 'no_tier');
    await hold(store, eventId, zed);
    assert.equal((await join(store, eventId, ada)).outcome, 'ok');
});

test('people join in order and their place in line follows', async () => {
    const { store, eventId, zed, ada, bayo, chika } = await setup();
    await hold(store, eventId, zed);
    assert.equal((await join(store, eventId, ada)).entry.position, 1);
    assert.equal((await join(store, eventId, bayo)).entry.position, 2);
    assert.equal((await join(store, eventId, chika)).entry.position, 3);

    const adaEntry = await entryOf(store, ada);
    assert.equal((await store.leaveWaitlist(ada.id, adaEntry.id)).outcome, 'ok');
    assert.equal((await entryOf(store, bayo)).position, 1);
    assert.equal((await entryOf(store, chika)).position, 2);
});

test('a person can wait only once per ticket type, and the database enforces it', async () => {
    const { store, eventId, zed, ada } = await setup();
    await hold(store, eventId, zed);
    assert.equal((await join(store, eventId, ada)).outcome, 'ok');
    assert.equal((await join(store, eventId, ada)).outcome, 'already_waiting');
    assert.throws(() => {
        store.db
            .prepare(
                `INSERT INTO waitlist_entries
           (event_id, tier_id, user_id, attendee_name, quantity, status, joined_at)
         VALUES (1, 1, ?, 'Ada', 1, 'waiting', 0)`,
            )
            .run(ada.id);
    });
});

test('freed seats are offered to the first person in line as a held booking', async () => {
    const { store, eventId, zed, ada, bayo } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);

    await release(store, held);

    const adaEntry = await entryOf(store, ada);
    assert.equal(adaEntry.status, 'offered');
    assert.equal(adaEntry.offerExpiresAt, T + OFFER);
    const booking = await store.getBooking(eventId, adaEntry.bookingReference);
    assert.equal(booking.userId, ada.id);
    assert.equal(booking.status, 'pending');
    assert.equal(booking.quantity, 1);
    assert.equal(booking.expiresAt, T + OFFER);

    const bayoEntry = await entryOf(store, bayo);
    assert.equal(bayoEntry.status, 'waiting');
    assert.equal(bayoEntry.position, 1);
    assert.equal(await seatsSold(store, eventId), 1);
});

test('a request too big for the freed seats is skipped and keeps its place', async () => {
    const { store, eventId, zed, ada, bayo } = await setup(2);
    const first = await hold(store, eventId, zed);
    await hold(store, eventId, zed);
    await join(store, eventId, ada, 2);
    await join(store, eventId, bayo, 1);

    await release(store, first);

    assert.equal((await entryOf(store, bayo)).status, 'offered');
    const adaEntry = await entryOf(store, ada);
    assert.equal(adaEntry.status, 'waiting');
    assert.equal(adaEntry.position, 1);
    assert.equal(await seatsSold(store, eventId), 2);
});

test('one release can serve several people', async () => {
    const { store, eventId, zed, ada, bayo } = await setup(2);
    const held = await hold(store, eventId, zed, 2);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);

    await release(store, held);

    const adaEntry = await entryOf(store, ada);
    const bayoEntry = await entryOf(store, bayo);
    assert.equal(adaEntry.status, 'offered');
    assert.equal(bayoEntry.status, 'offered');
    assert.notEqual(adaEntry.bookingReference, bayoEntry.bookingReference);
    assert.equal(await seatsSold(store, eventId), 2);
});

test('without an offer setting nothing is offered', async () => {
    const { store, eventId, zed, ada } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await store.changeBookingStatus(held.reference, 'pending', 'cancelled', { releaseSeats: true });
    assert.equal((await entryOf(store, ada)).status, 'waiting');
    assert.equal(await seatsSold(store, eventId), 0);
});

test('an offer that runs out passes to the next person', async () => {
    const { store, eventId, zed, ada, bayo } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);
    await release(store, held);

    // One millisecond before the offer ends, nothing changes.
    assert.equal(await store.expireHolds(T + OFFER - 1, OFFER), 0);
    assert.equal((await entryOf(store, ada)).status, 'offered');

    // At the exact moment it ends, it passes to Bayo.
    assert.equal(await store.expireHolds(T + OFFER, OFFER), 1);
    const adaEntry = await entryOf(store, ada);
    assert.equal(adaEntry.status, 'lapsed');
    assert.equal((await store.getBooking(eventId, adaEntry.bookingReference)).status, 'expired');

    const bayoEntry = await entryOf(store, bayo);
    assert.equal(bayoEntry.status, 'offered');
    assert.equal(bayoEntry.offerExpiresAt, T + 2 * OFFER);
    assert.equal(await seatsSold(store, eventId), 1);

    // When the last offer runs out too, the seat goes back on sale.
    assert.equal(await store.expireHolds(T + 2 * OFFER, OFFER), 1);
    assert.equal((await entryOf(store, bayo)).status, 'lapsed');
    assert.equal(await seatsSold(store, eventId), 0);
});

test('paying for an offer fulfils the waitlist entry and it is never expired', async () => {
    const { store, eventId, zed, ada, bayo } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);
    await release(store, held);

    const adaEntry = await entryOf(store, ada);
    await store.changeBookingStatus(adaEntry.bookingReference, 'pending', 'paid');
    assert.equal((await entryOf(store, ada)).status, 'fulfilled');

    assert.equal(await store.expireHolds(T + 10 * OFFER, OFFER), 0);
    assert.equal((await entryOf(store, bayo)).status, 'waiting');
    assert.equal(await seatsSold(store, eventId), 1);
});

test('declining an offer by cancelling passes it on', async () => {
    const { store, eventId, zed, ada, bayo } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);
    await release(store, held);

    const adaEntry = await entryOf(store, ada);
    const declined = await store.changeBookingStatus(
        adaEntry.bookingReference,
        'pending',
        'cancelled',
        { releaseSeats: true, offer: { now: T + 1000, offerMs: OFFER } },
    );
    assert.equal(declined.changed, true);
    assert.equal((await entryOf(store, ada)).status, 'lapsed');
    const bayoEntry = await entryOf(store, bayo);
    assert.equal(bayoEntry.status, 'offered');
    assert.equal(bayoEntry.offerExpiresAt, T + 1000 + OFFER);
    assert.equal(await seatsSold(store, eventId), 1);
});

test('leaving the waitlist: only while waiting, and only your own place', async () => {
    const { store, eventId, zed, ada, bayo } = await setup();
    const held = await hold(store, eventId, zed);
    await join(store, eventId, ada);
    await join(store, eventId, bayo);
    const adaEntry = await entryOf(store, ada);
    const bayoEntry = await entryOf(store, bayo);

    assert.equal((await store.leaveWaitlist(bayo.id, adaEntry.id)).outcome, 'not_found');
    assert.equal((await store.leaveWaitlist(ada.id, 999)).outcome, 'not_found');
    const left = await store.leaveWaitlist(ada.id, adaEntry.id);
    assert.equal(left.outcome, 'ok');
    assert.equal(left.entry.status, 'left');
    assert.equal((await store.leaveWaitlist(ada.id, adaEntry.id)).outcome, 'not_waiting');

    // Ada gave up her place, so the freed seat goes to Bayo.
    await release(store, held);
    assert.equal((await entryOf(store, bayo)).status, 'offered');
    assert.equal((await store.leaveWaitlist(bayo.id, bayoEntry.id)).outcome, 'not_waiting');
    // And Ada can join again later.
    assert.equal((await join(store, eventId, ada)).outcome, 'ok');
});