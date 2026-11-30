'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('./memory-store');
const { createServices } = require('./services');

function newServices(options) {
    return createServices(new MemoryStore(), options);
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

async function publishedEvent(services, overrides) {
    const created = await services.createEvent(eventInput(overrides));
    await services.publishEvent(created.id);
    return created;
}

const failsWith = (status, code) => (error) => error.status === status && error.code === code;
const ada = { attendeeName: 'Ada', tierName: 'General', quantity: 1 };
const GOOD_CARD = '4242424242424242';
const DECLINED_CARD = '4000000000000002';

test('creating an event makes an unpublished draft', async () => {
    const services = newServices();
    const event = await services.createEvent(eventInput());
    assert.equal(event.id, 'evt_1');
    assert.equal(event.published, false);
    assert.equal(event.tiers[0].seatsAvailable, 2);
});

test('invalid event details are rejected with 400', async () => {
    const services = newServices();
    await assert.rejects(services.createEvent(eventInput({ name: '' })), failsWith(400, 'VALIDATION'));
    await assert.rejects(services.createEvent({}), failsWith(400, 'VALIDATION'));
});

test('only published events are listed', async () => {
    const services = newServices();
    await services.createEvent(eventInput({ name: 'Draft party' }));
    await publishedEvent(services, { name: 'Public show' });
    const list = await services.listEvents({});
    assert.deepEqual(list.map((event) => event.name), ['Public show']);
});

test('listing filters by city and sorts by price', async () => {
    const services = newServices();
    await publishedEvent(services, {
        name: 'Lagos Live',
        city: 'Lagos',
        tiers: [{ name: 'General', priceKobo: 500000, capacity: 5 }],
    });
    await publishedEvent(services, {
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
    const services = newServices();
    await assert.rejects(services.listEvents({ minPriceKobo: 'abc' }), failsWith(400, 'VALIDATION'));
    await assert.rejects(services.listEvents({ sort: 'colour' }), failsWith(400, 'VALIDATION'));
});

test('an unpublished event cannot be booked', async () => {
    const services = newServices();
    const draft = await services.createEvent(eventInput());
    await assert.rejects(services.createBooking(draft.id, ada), failsWith(409, 'NOT_PUBLISHED'));
});

test('a booking starts pending and becomes paid after payment', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, ada);
    assert.equal(booking.status, 'pending');
    assert.equal(booking.reference, 'TKT-000001');
    assert.equal(booking.totalPriceKobo, 500000);
    const paid = await services.payBooking(event.id, booking.reference, { cardNumber: GOOD_CARD });
    assert.equal(paid.status, 'paid');
});

test('a declined card gives 402 and the booking stays pending', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, ada);
    await assert.rejects(
        services.payBooking(event.id, booking.reference, { cardNumber: DECLINED_CARD }),
        failsWith(402, 'PAYMENT_DECLINED'),
    );
    assert.equal((await services.getBooking(event.id, booking.reference)).status, 'pending');
});

test('a card number that is not 16 digits gives 400', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, ada);
    await assert.rejects(
        services.payBooking(event.id, booking.reference, { cardNumber: '123' }),
        failsWith(400, 'VALIDATION'),
    );
});

test('cancelling a pending booking releases its seats', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, { ...ada, quantity: 2 });
    assert.equal((await services.getEvent(event.id)).tiers[0].seatsAvailable, 0);
    const result = await services.cancelBooking(event.id, booking.reference);
    assert.equal(result.seatsReleased, 2);
    assert.equal(result.booking.status, 'cancelled');
    assert.equal((await services.getEvent(event.id)).tiers[0].seatsAvailable, 2);
});

test('a cancelled booking cannot be paid and is never charged', async () => {
    let charges = 0;
    const services = newServices({
        processPayment: async () => {
            charges += 1;
            return { approved: true };
        },
    });
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, ada);
    await services.cancelBooking(event.id, booking.reference);
    await assert.rejects(
        services.payBooking(event.id, booking.reference, { cardNumber: GOOD_CARD }),
        failsWith(409, 'INVALID_TRANSITION'),
    );
    assert.equal(charges, 0);
});

test('a paid booking cannot be cancelled yet', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    const booking = await services.createBooking(event.id, ada);
    await services.payBooking(event.id, booking.reference, { cardNumber: GOOD_CARD });
    await assert.rejects(
        services.cancelBooking(event.id, booking.reference),
        failsWith(409, 'REFUND_REQUIRED'),
    );
});

test('booking more seats than remain gives 409 SOLD_OUT', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    await assert.rejects(
        services.createBooking(event.id, { ...ada, quantity: 3 }),
        failsWith(409, 'SOLD_OUT'),
    );
});

test('unknown events and bookings give 404', async () => {
    const services = newServices();
    const event = await publishedEvent(services);
    await assert.rejects(services.getEvent('evt_99'), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(services.getBooking(event.id, 'TKT-999999'), failsWith(404, 'NOT_FOUND'));
});