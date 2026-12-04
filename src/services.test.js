'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');
const { createServices } = require('./services');

// A little world: two organizers (Olu, Kemi) and two attendees (Ada, Bayo).
async function world(options) {
    const store = new SqliteStore();
    const services = createServices(store, options);
    const person = async (role, name) => {
        const result = await store.createUser({
            email: `${name.toLowerCase()}@example.com`,
            name,
            passwordHash: 'not-used',
            role,
        });
        return result.user;
    };
    return {
        services,
        olu: await person('organizer', 'Olu'),
        kemi: await person('organizer', 'Kemi'),
        ada: await person('attendee', 'Ada'),
        bayo: await person('attendee', 'Bayo'),
    };
}

function eventInput(overrides = {}) {
    return {
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2026-12-20',
        tiers: [{ name: 'General', priceKobo: 500000, capacity: 2 }],
        ...overrides,
    };
}

async function published(services, organizer, overrides) {
    const created = await services.createEvent(organizer, eventInput(overrides));
    await services.publishEvent(organizer, created.id);
    return created;
}

const failsWith = (status, code) => (error) => error.status === status && error.code === code;
const seat = { tierName: 'General', attendeeName: 'Ada', quantity: 1 };
const GOOD_CARD = '4242424242424242';
const DECLINED_CARD = '4000000000000002';

test('an organizer creates an unpublished draft', async () => {
    const { services, olu } = await world();
    const event = await services.createEvent(olu, eventInput());
    assert.equal(event.id, 'evt_1');
    assert.equal(event.published, false);
    assert.equal(event.tiers[0].seatsAvailable, 2);
});

test('invalid event details are rejected with 400', async () => {
    const { services, olu } = await world();
    await assert.rejects(services.createEvent(olu, eventInput({ name: '' })), failsWith(400, 'VALIDATION'));
    await assert.rejects(services.createEvent(olu, {}), failsWith(400, 'VALIDATION'));
});

test('only organizers can create events', async () => {
    const { services, ada } = await world();
    await assert.rejects(services.createEvent(ada, eventInput()), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.createEvent(null, eventInput()), failsWith(401, 'UNAUTHENTICATED'));
});

test('a draft event is private to its organizer', async () => {
    const { services, olu, kemi, ada } = await world();
    const draft = await services.createEvent(olu, eventInput({ name: 'Draft' }));
    await assert.rejects(services.getEvent(null, draft.id), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getEvent(ada, draft.id), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getEvent(kemi, draft.id), failsWith(404, 'NOT_FOUND'));
    assert.equal((await services.getEvent(olu, draft.id)).name, 'Draft');
    assert.deepEqual(await services.listEvents({}), []);
});

test('only the owner can publish, and then everyone can see the event', async () => {
    const { services, olu, kemi, ada } = await world();
    const draft = await services.createEvent(olu, eventInput());
    await assert.rejects(services.publishEvent(kemi, draft.id), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.publishEvent(ada, draft.id), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.publishEvent(null, draft.id), failsWith(401, 'UNAUTHENTICATED'));
    assert.equal((await services.publishEvent(olu, draft.id)).published, true);
    assert.equal((await services.getEvent(null, draft.id)).name, 'Lagos Live');
});

test('one organizer cannot edit another organizer\'s event', async () => {
    const { services, olu, kemi, ada } = await world();
    const event = await published(services, olu);
    const updated = await services.updateEvent(olu, event.id, { name: 'Lagos Live 2', city: 'Ikeja' });
    assert.deepEqual([updated.name, updated.city, updated.date], ['Lagos Live 2', 'Ikeja', '2026-12-20']);
    await assert.rejects(
        services.updateEvent(kemi, event.id, { name: 'Hijacked' }),
        failsWith(403, 'FORBIDDEN'),
    );
    await assert.rejects(services.updateEvent(ada, event.id, { name: 'Hijacked' }), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.updateEvent(olu, event.id, { name: '' }), failsWith(400, 'VALIDATION'));
    assert.equal((await services.getEvent(null, event.id)).name, 'Lagos Live 2');
});

test('an organizer lists only their own events, drafts included', async () => {
    const { services, olu, kemi, ada } = await world();
    await services.createEvent(olu, eventInput({ name: 'Olu draft' }));
    await published(services, olu, { name: 'Olu public' });
    await published(services, kemi, { name: 'Kemi public' });
    const mine = await services.listMyEvents(olu);
    assert.deepEqual(mine.map((event) => event.name), ['Olu draft', 'Olu public']);
    await assert.rejects(services.listMyEvents(ada), failsWith(403, 'FORBIDDEN'));
});

test('public listing filters by city and sorts by price', async () => {
    const { services, olu } = await world();
    await published(services, olu, {
        name: 'Lagos Live',
        city: 'Lagos',
        tiers: [{ name: 'General', priceKobo: 500000, capacity: 5 }],
    });
    await published(services, olu, {
        name: 'Akure Summit',
        city: 'Akure',
        tiers: [{ name: 'General', priceKobo: 200000, capacity: 5 }],
    });
    const names = (list) => list.map((event) => event.name);
    assert.deepEqual(names(await services.listEvents({ city: 'akure' })), ['Akure Summit']);
    assert.deepEqual(names(await services.listEvents({ sort: 'price' })), ['Akure Summit', 'Lagos Live']);
    assert.deepEqual(
        names(await services.listEvents({ sort: 'price', direction: 'desc' })),
        ['Lagos Live', 'Akure Summit'],
    );
});

test('a bad number or sort key in the query gives 400', async () => {
    const { services } = await world();
    await assert.rejects(services.listEvents({ minPriceKobo: 'abc' }), failsWith(400, 'VALIDATION'));
    await assert.rejects(services.listEvents({ sort: 'colour' }), failsWith(400, 'VALIDATION'));
});

test('an attendee books a published event and starts pending', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    const booking = await services.createBooking(ada, event.id, seat);
    assert.equal(booking.status, 'pending');
    assert.equal(booking.reference, 'TKT-000001');
    assert.equal(booking.totalPriceKobo, 500000);
    assert.equal(booking.eventName, 'Lagos Live');
    assert.equal(booking.userId, undefined);
});

test('only logged-in attendees can book', async () => {
    const { services, olu } = await world();
    const event = await published(services, olu);
    await assert.rejects(services.createBooking(olu, event.id, seat), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.createBooking(null, event.id, seat), failsWith(401, 'UNAUTHENTICATED'));
});

test('a draft event cannot be booked', async () => {
    const { services, olu, ada } = await world();
    const draft = await services.createEvent(olu, eventInput());
    await assert.rejects(services.createBooking(ada, draft.id, seat), failsWith(404, 'NOT_FOUND'));
});

test('only the buyer can pay, and payment makes the booking paid', async () => {
    const { services, olu, ada, bayo } = await world();
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    await assert.rejects(
        services.payBooking(bayo, event.id, reference, { cardNumber: GOOD_CARD }),
        failsWith(404, 'NOT_FOUND'),
    );
    await assert.rejects(
        services.payBooking(null, event.id, reference, { cardNumber: GOOD_CARD }),
        failsWith(401, 'UNAUTHENTICATED'),
    );
    const paid = await services.payBooking(ada, event.id, reference, { cardNumber: GOOD_CARD });
    assert.equal(paid.status, 'paid');
});

test('a declined card gives 402 and the booking stays pending', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    await assert.rejects(
        services.payBooking(ada, event.id, reference, { cardNumber: DECLINED_CARD }),
        failsWith(402, 'PAYMENT_DECLINED'),
    );
    assert.equal((await services.getBooking(ada, event.id, reference)).status, 'pending');
});

test('a card number that is not 16 digits gives 400', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    await assert.rejects(
        services.payBooking(ada, event.id, reference, { cardNumber: '123' }),
        failsWith(400, 'VALIDATION'),
    );
});

test('only the buyer can cancel, and cancelling releases the seats', async () => {
    const { services, olu, ada, bayo } = await world();
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, { ...seat, quantity: 2 });
    assert.equal((await services.getEvent(null, event.id)).tiers[0].seatsAvailable, 0);
    await assert.rejects(services.cancelBooking(bayo, event.id, reference), failsWith(404, 'NOT_FOUND'));
    const result = await services.cancelBooking(ada, event.id, reference);
    assert.equal(result.seatsReleased, 2);
    assert.equal(result.booking.status, 'cancelled');
    assert.equal((await services.getEvent(null, event.id)).tiers[0].seatsAvailable, 2);
});

test('a cancelled booking cannot be paid and is never charged', async () => {
    let charges = 0;
    const { services, olu, ada } = await world({
        processPayment: async () => {
            charges += 1;
            return { approved: true };
        },
    });
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    await services.cancelBooking(ada, event.id, reference);
    await assert.rejects(
        services.payBooking(ada, event.id, reference, { cardNumber: GOOD_CARD }),
        failsWith(409, 'INVALID_TRANSITION'),
    );
    assert.equal(charges, 0);
});

test('a paid booking can be cancelled for a refund', async () => {
    const { services, olu, ada } = await world({ now: () => Date.parse('2026-12-01') });
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    await services.payBooking(ada, event.id, reference, { cardNumber: GOOD_CARD });
    const result = await services.cancelBooking(ada, event.id, reference);
    assert.equal(result.booking.status, 'cancelled');
    assert.equal(result.refundKobo, 500000);
});

test('booking more seats than remain gives 409 SOLD_OUT', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    await assert.rejects(
        services.createBooking(ada, event.id, { ...seat, quantity: 3 }),
        failsWith(409, 'SOLD_OUT'),
    );
});

test('bad booking details are rejected', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    await assert.rejects(
        services.createBooking(ada, event.id, { ...seat, quantity: 0 }),
        failsWith(400, 'VALIDATION'),
    );
    await assert.rejects(
        services.createBooking(ada, event.id, { ...seat, attendeeName: '  ' }),
        failsWith(400, 'VALIDATION'),
    );
    await assert.rejects(
        services.createBooking(ada, event.id, { ...seat, tierName: 'VIP' }),
        failsWith(404, 'NOT_FOUND'),
    );
});

test('a booking can be read by its buyer and its event organizer only', async () => {
    const { services, olu, kemi, ada, bayo } = await world();
    const event = await published(services, olu);
    const { reference } = await services.createBooking(ada, event.id, seat);
    assert.equal((await services.getBooking(ada, event.id, reference)).attendeeName, 'Ada');
    assert.equal((await services.getBooking(olu, event.id, reference)).reference, reference);
    await assert.rejects(services.getBooking(bayo, event.id, reference), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getBooking(kemi, event.id, reference), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getBooking(null, event.id, reference), failsWith(401, 'UNAUTHENTICATED'));
});

test('an attendee lists only their own bookings', async () => {
    const { services, olu, ada, bayo } = await world();
    const event = await published(services, olu);
    await services.createBooking(ada, event.id, seat);
    await services.createBooking(bayo, event.id, { ...seat, attendeeName: 'Bayo' });
    const mine = await services.listMyBookings(ada);
    assert.deepEqual(mine.map((booking) => booking.attendeeName), ['Ada']);
    assert.equal(mine[0].eventName, 'Lagos Live');
    await assert.rejects(services.listMyBookings(olu), failsWith(403, 'FORBIDDEN'));
});

test('an organizer sees the bookings of their own events only', async () => {
    const { services, olu, kemi, ada, bayo } = await world();
    const event = await published(services, olu);
    await services.createBooking(ada, event.id, seat);
    await services.createBooking(bayo, event.id, { ...seat, attendeeName: 'Bayo' });
    const list = await services.listEventBookings(olu, event.id);
    assert.deepEqual(list.map((booking) => booking.attendeeName), ['Ada', 'Bayo']);
    await assert.rejects(services.listEventBookings(kemi, event.id), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(services.listEventBookings(ada, event.id), failsWith(403, 'FORBIDDEN'));
});

test('unknown events and bookings give 404', async () => {
    const { services, olu, ada } = await world();
    const event = await published(services, olu);
    await assert.rejects(services.getEvent(null, 'evt_99'), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getEvent(null, 'abc'), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getBooking(ada, event.id, 'TKT-999999'), failsWith(404, 'NOT_FOUND'));
});