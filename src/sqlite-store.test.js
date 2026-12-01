'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SqliteStore } = require('./sqlite-store');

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