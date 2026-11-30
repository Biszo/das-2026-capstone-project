'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('./server');
const { createServices } = require('./services');
const { MemoryStore } = require('./memory-store');

function start(t) {
    return new Promise((resolve) => {
        const server = createServer(createServices(new MemoryStore()));
        server.listen(0, '127.0.0.1', () => {
            t.after(() => {
                server.closeAllConnections();
                server.close();
            });
            resolve(`http://127.0.0.1:${server.address().port}`);
        });
    });
}

async function call(base, method, path, body) {
    const options = { method, headers: {} };
    if (body !== undefined) {
        options.headers['Content-Type'] = 'application/json';
        options.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, options);
    return { status: res.status, body: await res.json() };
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

const ada = { attendeeName: 'Ada', tierName: 'General', quantity: 1 };
const GOOD_CARD = '4242424242424242';
const DECLINED_CARD = '4000000000000002';

async function bookedEvent(base, booking = ada) {
    await call(base, 'POST', '/events', eventInput());
    await call(base, 'POST', '/events/evt_1/publish');
    const res = await call(base, 'POST', '/events/evt_1/bookings', booking);
    return res.body.reference;
}

test('POST /events creates a draft and returns 201', async (t) => {
    const base = await start(t);
    const res = await call(base, 'POST', '/events', eventInput());
    assert.equal(res.status, 201);
    assert.equal(res.body.id, 'evt_1');
    assert.equal(res.body.published, false);
});

test('the whole booking flow works over HTTP', async (t) => {
    const base = await start(t);
    await call(base, 'POST', '/events', eventInput());
    assert.deepEqual((await call(base, 'GET', '/events')).body, []);

    const published = await call(base, 'POST', '/events/evt_1/publish');
    assert.equal(published.status, 200);
    assert.equal(published.body.published, true);
    assert.equal((await call(base, 'GET', '/events')).body.length, 1);

    const booking = await call(base, 'POST', '/events/evt_1/bookings', ada);
    assert.equal(booking.status, 201);
    assert.equal(booking.body.status, 'pending');
    const ref = booking.body.reference;

    const paid = await call(base, 'POST', `/events/evt_1/bookings/${ref}/pay`, { cardNumber: GOOD_CARD });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.status, 'paid');

    const fetched = await call(base, 'GET', `/events/evt_1/bookings/${ref}`);
    assert.equal(fetched.body.status, 'paid');
});

test('search and sort work through the query string', async (t) => {
    const base = await start(t);
    await call(base, 'POST', '/events', eventInput({ name: 'Lagos Live' }));
    await call(base, 'POST', '/events', eventInput({
        name: 'Akure Summit',
        city: 'Akure',
        tiers: [{ name: 'General', priceKobo: 200000, capacity: 5 }],
    }));
    await call(base, 'POST', '/events/evt_1/publish');
    await call(base, 'POST', '/events/evt_2/publish');

    const akure = await call(base, 'GET', '/events?city=akure');
    assert.deepEqual(akure.body.map((event) => event.name), ['Akure Summit']);

    const byPrice = await call(base, 'GET', '/events?sort=price&direction=desc');
    assert.deepEqual(byPrice.body.map((event) => event.name), ['Lagos Live', 'Akure Summit']);
});

test('errors always have the same shape', async (t) => {
    const base = await start(t);
    const cases = [
        ['POST', '/events', {}, 400],
        ['GET', '/events/evt_99', undefined, 404],
        ['GET', '/events/evt_1/unknown', undefined, 404],
        ['DELETE', '/events', undefined, 405],
    ];
    for (const [method, path, body, status] of cases) {
        const res = await call(base, method, path, body);
        assert.equal(res.status, status, `${method} ${path}`);
        assert.deepEqual(Object.keys(res.body), ['error']);
        assert.deepEqual(Object.keys(res.body.error).sort(), ['code', 'message']);
    }
});

test('invalid JSON gives 400 BAD_JSON', async (t) => {
    const base = await start(t);
    const res = await call(base, 'POST', '/events', '{"name": ');
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'BAD_JSON');
});

test('a very large body gives 413', async (t) => {
    const base = await start(t);
    const huge = `{"name":"${'x'.repeat(200 * 1024)}"}`;
    const res = await call(base, 'POST', '/events', huge);
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
});

test('a wrong method on a real address gives 405', async (t) => {
    const base = await start(t);
    const res = await call(base, 'DELETE', '/events/evt_1');
    assert.equal(res.status, 405);
    assert.equal(res.body.error.code, 'METHOD_NOT_ALLOWED');
});

test('a declined card gives 402', async (t) => {
    const base = await start(t);
    const ref = await bookedEvent(base);
    const res = await call(base, 'POST', `/events/evt_1/bookings/${ref}/pay`, { cardNumber: DECLINED_CARD });
    assert.equal(res.status, 402);
    assert.equal(res.body.error.code, 'PAYMENT_DECLINED');
});

test('cancelling an unpaid booking frees its seats', async (t) => {
    const base = await start(t);
    const ref = await bookedEvent(base, { ...ada, quantity: 2 });
    const res = await call(base, 'POST', `/events/evt_1/bookings/${ref}/cancel`);
    assert.equal(res.status, 200);
    assert.equal(res.body.seatsReleased, 2);
    const event = await call(base, 'GET', '/events/evt_1');
    assert.equal(event.body.tiers[0].seatsAvailable, 2);
});

test('paying a cancelled booking gives 409', async (t) => {
    const base = await start(t);
    const ref = await bookedEvent(base);
    await call(base, 'POST', `/events/evt_1/bookings/${ref}/cancel`);
    const res = await call(base, 'POST', `/events/evt_1/bookings/${ref}/pay`, { cardNumber: GOOD_CARD });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_TRANSITION');
});

test('booking more seats than remain gives 409 SOLD_OUT', async (t) => {
    const base = await start(t);
    await bookedEvent(base, { ...ada, quantity: 2 });
    const res = await call(base, 'POST', '/events/evt_1/bookings', ada);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'SOLD_OUT');
});