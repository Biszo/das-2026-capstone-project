'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SqliteStore, SCHEMA_VERSION } = require('./sqlite-store');

function sampleEvent(overrides = {}) {
    return {
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2026-12-20',
        tiers: [{ name: 'General', priceKobo: 500000, capacity: 2 }],
        ...overrides,
    };
}

const book = (store, eventId, name = 'Ada', quantity = 1) =>
    store.createBooking({ eventId, tierName: 'General', attendeeName: name, quantity });

test('an event is saved with its tiers and starts unpublished', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const event = await store.getEvent(id);
    assert.equal(event.name, 'Lagos Live');
    assert.equal(event.published, false);
    assert.deepEqual(event.tiers, [
        { name: 'General', priceKobo: 500000, capacity: 2, seatsSold: 0 },
    ]);
});

test('an unknown event is null and cannot be published', async () => {
    const store = new SqliteStore();
    assert.equal(await store.getEvent(99), null);
    assert.equal(await store.publishEvent(99), false);
});

test('publishing marks the event published', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    assert.equal(await store.publishEvent(id), true);
    assert.equal((await store.getEvent(id)).published, true);
});

test('events are listed in the order they were created', async () => {
    const store = new SqliteStore();
    await store.createEvent(sampleEvent({ name: 'First' }));
    await store.createEvent(sampleEvent({ name: 'Second' }));
    const names = (await store.listEvents()).map((event) => event.name);
    assert.deepEqual(names, ['First', 'Second']);
});

test('booking reserves seats and references are unique across events', async () => {
    const store = new SqliteStore();
    const first = await store.createEvent(sampleEvent());
    const second = await store.createEvent(sampleEvent({ name: 'Other' }));
    const a = await book(store, first);
    const b = await book(store, second);
    assert.equal(a.outcome, 'ok');
    assert.equal(a.booking.reference, 'TKT-000001');
    assert.equal(b.booking.reference, 'TKT-000002');
    assert.equal(a.booking.totalPriceKobo, 500000);
    assert.equal((await store.getEvent(first)).tiers[0].seatsSold, 1);
});

test('asking for more seats than remain is refused and changes nothing', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const result = await book(store, id, 'Ada', 3);
    assert.deepEqual(result, { outcome: 'sold_out', seatsAvailable: 2 });
    assert.equal((await store.getEvent(id)).tiers[0].seatsSold, 0);
});

test('an unknown tier is reported', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const result = await store.createBooking({
        eventId: id,
        tierName: 'VIP',
        attendeeName: 'Ada',
        quantity: 1,
    });
    assert.equal(result.outcome, 'no_tier');
});

test('50 buyers race for the last ticket and exactly one gets it', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(
        sampleEvent({ tiers: [{ name: 'General', priceKobo: 500000, capacity: 1 }] }),
    );
    const attempts = Array.from({ length: 50 }, (_, i) => book(store, id, `Buyer ${i}`));
    const results = await Promise.all(attempts);
    assert.equal(results.filter((result) => result.outcome === 'ok').length, 1);
    assert.equal(results.filter((result) => result.outcome === 'sold_out').length, 49);
    assert.equal((await store.getEvent(id)).tiers[0].seatsSold, 1);
});

test('the database itself refuses to sell more seats than the capacity', async () => {
    const store = new SqliteStore();
    await store.createEvent(sampleEvent());
    assert.throws(() => {
        store.db.prepare('UPDATE tiers SET seats_sold = seats_sold + 5 WHERE id = 1').run();
    });
});

test('a status change only happens from the expected status', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const { booking } = await book(store, id, 'Ada', 2);

    const paid = await store.changeBookingStatus(booking.reference, 'pending', 'paid');
    assert.equal(paid.changed, true);
    const again = await store.changeBookingStatus(booking.reference, 'pending', 'paid');
    assert.equal(again.changed, false);
    assert.equal((await store.getBooking(id, booking.reference)).status, 'paid');
});

test('cancelling can release the seats', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const { booking } = await book(store, id, 'Ada', 2);
    const result = await store.changeBookingStatus(booking.reference, 'pending', 'cancelled', {
        releaseSeats: true,
    });
    assert.deepEqual(result, { changed: true, seatsReleased: 2 });
    assert.equal((await store.getEvent(id)).tiers[0].seatsSold, 0);
});

test('data survives a restart', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'test.db');

    const before = new SqliteStore(file);
    const id = await before.createEvent(sampleEvent());
    await before.publishEvent(id);
    await book(before, id);
    before.close();

    const after = new SqliteStore(file);
    const event = await after.getEvent(id);
    assert.equal(event.name, 'Lagos Live');
    assert.equal(event.published, true);
    assert.equal(event.tiers[0].seatsSold, 1);
    assert.equal((await after.getBooking(id, 'TKT-000001')).attendeeName, 'Ada');
    after.close();
});


async function makeUser(store, role, name) {
    const result = await store.createUser({
        email: `${name.toLowerCase()}@example.com`,
        name,
        passwordHash: 'not-used',
        role,
    });
    return result.user;
}

test('an event remembers its organizer', async () => {
    const store = new SqliteStore();
    const olu = await makeUser(store, 'organizer', 'Olu');
    const kemi = await makeUser(store, 'organizer', 'Kemi');
    const mine = await store.createEvent(sampleEvent({ name: 'Olu event' }), olu.id);
    await store.createEvent(sampleEvent({ name: 'Kemi event' }), kemi.id);
    assert.equal((await store.getEvent(mine)).organizerId, olu.id);
    const list = await store.listEventsByOrganizer(olu.id);
    assert.deepEqual(list.map((event) => event.name), ['Olu event']);
});

test('event details can be updated', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const changed = await store.updateEvent(id, { name: 'Renamed', city: 'Akure', date: null });
    assert.equal(changed, true);
    const event = await store.getEvent(id);
    assert.deepEqual([event.name, event.city, event.date], ['Renamed', 'Akure', null]);
    assert.equal(await store.updateEvent(99, { name: 'x', city: null, date: null }), false);
});

test('a booking remembers who made it', async () => {
    const store = new SqliteStore();
    const eventId = await store.createEvent(sampleEvent());
    const ada = await makeUser(store, 'attendee', 'Ada');
    const bayo = await makeUser(store, 'attendee', 'Bayo');
    const first = await store.createBooking({
        eventId,
        tierName: 'General',
        attendeeName: 'Ada',
        quantity: 1,
        userId: ada.id,
    });
    await store.createBooking({
        eventId,
        tierName: 'General',
        attendeeName: 'Bayo',
        quantity: 1,
        userId: bayo.id,
    });
    const loaded = await store.getBooking(eventId, first.booking.reference);
    assert.equal(loaded.userId, ada.id);
    assert.equal(loaded.eventName, 'Lagos Live');
    const mine = await store.listBookingsForUser(ada.id);
    assert.deepEqual(mine.map((booking) => booking.attendeeName), ['Ada']);
});

test('bookings can be listed per event', async () => {
    const store = new SqliteStore();
    const first = await store.createEvent(sampleEvent());
    const second = await store.createEvent(sampleEvent({ name: 'Other' }));
    await book(store, first, 'Ada');
    await book(store, second, 'Bayo');
    const list = await store.listBookingsForEvent(first);
    assert.deepEqual(list.map((booking) => booking.attendeeName), ['Ada']);
});

test('reopening a database keeps its data and its schema version', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'test.db');

    const first = new SqliteStore(file);
    const organizer = await makeUser(first, 'organizer', 'Olu');
    const id = await first.createEvent(sampleEvent(), organizer.id);
    first.close();

    const second = new SqliteStore(file);
    assert.equal(second.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal((await second.getEvent(id)).organizerId, organizer.id);
    second.close();
});


const seatsSold = async (store, eventId) => (await store.getEvent(eventId)).tiers[0].seatsSold;

test('a booking records when its hold ends', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const { booking } = await store.createBooking({
        eventId: id,
        tierName: 'General',
        attendeeName: 'Ada',
        quantity: 1,
        expiresAt: 5000,
    });
    assert.equal(booking.expiresAt, 5000);
    assert.equal((await store.getBooking(id, booking.reference)).expiresAt, 5000);
});

test('expiring gives the seats back exactly once, at the exact moment', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const { booking } = await store.createBooking({
        eventId: id,
        tierName: 'General',
        attendeeName: 'Ada',
        quantity: 2,
        expiresAt: 1000,
    });
    assert.equal(await store.expireHolds(999), 0);
    assert.equal(await seatsSold(store, id), 2);

    assert.equal(await store.expireHolds(1000), 1);
    assert.equal(await seatsSold(store, id), 0);
    assert.equal((await store.getBooking(id, booking.reference)).status, 'expired');

    assert.equal(await store.expireHolds(5000), 0);
    assert.equal(await seatsSold(store, id), 0);
});

test('a paid booking never expires', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const { booking } = await store.createBooking({
        eventId: id,
        tierName: 'General',
        attendeeName: 'Ada',
        quantity: 1,
        expiresAt: 1000,
    });
    await store.changeBookingStatus(booking.reference, 'pending', 'paid');
    assert.equal(await store.expireHolds(10 ** 12), 0);
    assert.equal(await seatsSold(store, id), 1);
    assert.equal((await store.getBooking(id, booking.reference)).status, 'paid');
});

test('only the bookings past their time expire', async () => {
    const store = new SqliteStore();
    const id = await store.createEvent(sampleEvent());
    const make = (name, expiresAt) =>
        store.createBooking({ eventId: id, tierName: 'General', attendeeName: name, quantity: 1, expiresAt });
    const early = (await make('Ada', 1000)).booking;
    const late = (await make('Bayo', 5000)).booking;

    assert.equal(await store.expireHolds(2000), 1);
    assert.equal((await store.getBooking(id, early.reference)).status, 'expired');
    assert.equal((await store.getBooking(id, late.reference)).status, 'pending');
    assert.equal(await seatsSold(store, id), 1);
});

test('an older database is upgraded and its waiting bookings get an expiry time', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'old.db');

    const first = new SqliteStore(file);
    const id = await first.createEvent(sampleEvent());
    const { booking } = await first.createBooking({
        eventId: id,
        tierName: 'General',
        attendeeName: 'Ada',
        quantity: 1,
    });
    // Pretend this file was made before version 3.
    first.db.exec('ALTER TABLE bookings DROP COLUMN expires_at');
    first.db.exec('ALTER TABLE bookings DROP COLUMN refund_kobo');
    first.db.exec('PRAGMA user_version = 2');
    first.close();

    const upgraded = new SqliteStore(file);
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const loaded = await upgraded.getBooking(id, booking.reference);
    assert.equal(loaded.status, 'pending');
    assert.ok(loaded.expiresAt > Date.now());
    assert.equal(loaded.refundKobo, null);
    upgraded.close();
});