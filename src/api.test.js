'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteStore } = require('./sqlite-store');
const { createServer, createApp } = require('./server');

const SECRET = 'api-test-secret';

function start(t, options = {}) {
    return new Promise((resolve) => {
        const server = createServer(createApp(new SqliteStore(), { secret: SECRET, ...options }));
        server.listen(0, '127.0.0.1', () => {
            t.after(() => {
                server.closeAllConnections();
                server.close();
            });
            resolve(`http://127.0.0.1:${server.address().port}`);
        });
    });
}

// token: sends a normal login. auth: sends the Authorization header exactly as written.
async function call(base, method, path, { body, token, auth } = {}) {
    const headers = {};
    if (auth) headers.Authorization = auth;
    else if (token) headers.Authorization = `Bearer ${token}`;
    const options = { method, headers };
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        options.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, options);
    return { status: res.status, body: await res.json() };
}

async function signup(base, role, name) {
    const res = await call(base, 'POST', '/signup', {
        body: { email: `${name.toLowerCase()}@example.com`, name, password: 'a long password', role },
    });
    assert.equal(res.status, 201);
    return res.body.token;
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

const seat = { tierName: 'General', attendeeName: 'Ada', quantity: 1 };
const GOOD_CARD = '4242424242424242';
const DECLINED_CARD = '4000000000000002';

// Two organizers, two attendees, and one published event (evt_1) with Ada's booking on it.
async function bookedWorld(t) {
    const base = await start(t);
    const olu = await signup(base, 'organizer', 'Olu');
    const kemi = await signup(base, 'organizer', 'Kemi');
    const ada = await signup(base, 'attendee', 'Ada');
    const bayo = await signup(base, 'attendee', 'Bayo');
    await call(base, 'POST', '/events', { token: olu, body: eventInput() });
    await call(base, 'POST', '/events/evt_1/publish', { token: olu });
    const booking = await call(base, 'POST', '/events/evt_1/bookings', { token: ada, body: seat });
    return { base, olu, kemi, ada, bayo, ref: booking.body.reference };
}

test('signing up returns a token that /me accepts', async (t) => {
    const base = await start(t);
    const res = await call(base, 'POST', '/signup', {
        body: { email: 'ada@example.com', name: 'Ada', password: 'a long password', role: 'attendee' },
    });
    assert.equal(res.status, 201);
    assert.equal(typeof res.body.token, 'string');
    const me = await call(base, 'GET', '/me', { token: res.body.token });
    assert.equal(me.status, 200);
    assert.deepEqual(Object.keys(me.body).sort(), ['email', 'id', 'name', 'role']);
});

test('logging in works, and a wrong password or unknown email gives 401', async (t) => {
    const base = await start(t);
    await signup(base, 'attendee', 'Ada');
    const good = await call(base, 'POST', '/login', {
        body: { email: 'ada@example.com', password: 'a long password' },
    });
    assert.equal(good.status, 200);
    assert.equal((await call(base, 'GET', '/me', { token: good.body.token })).status, 200);

    for (const body of [
        { email: 'ada@example.com', password: 'the wrong password' },
        { email: 'nobody@example.com', password: 'a long password' },
    ]) {
        const bad = await call(base, 'POST', '/login', { body });
        assert.equal(bad.status, 401);
        assert.equal(bad.body.error.code, 'INVALID_CREDENTIALS');
    }
});

test('the same email cannot sign up twice', async (t) => {
    const base = await start(t);
    await signup(base, 'attendee', 'Ada');
    const again = await call(base, 'POST', '/signup', {
        body: { email: 'ada@example.com', name: 'Ada', password: 'a long password', role: 'organizer' },
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'EMAIL_TAKEN');
});

test('the whole flow works over HTTP with real logins', async (t) => {
    const base = await start(t);
    const olu = await signup(base, 'organizer', 'Olu');
    const ada = await signup(base, 'attendee', 'Ada');

    const created = await call(base, 'POST', '/events', { token: olu, body: eventInput() });
    assert.equal(created.status, 201);
    assert.equal(created.body.published, false);
    assert.deepEqual((await call(base, 'GET', '/events')).body, []);

    const published = await call(base, 'POST', '/events/evt_1/publish', { token: olu });
    assert.equal(published.body.published, true);
    assert.equal((await call(base, 'GET', '/events')).body.length, 1);

    const booking = await call(base, 'POST', '/events/evt_1/bookings', { token: ada, body: seat });
    assert.equal(booking.status, 201);
    assert.equal(booking.body.status, 'pending');
    assert.equal(booking.body.userId, undefined);
    const ref = booking.body.reference;

    const paid = await call(base, 'POST', `/events/evt_1/bookings/${ref}/pay`, {
        token: ada,
        body: { cardNumber: GOOD_CARD },
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.status, 'paid');
    const fetched = await call(base, 'GET', `/events/evt_1/bookings/${ref}`, { token: ada });
    assert.equal(fetched.body.status, 'paid');
});

test('a request with no token is refused with 401', async (t) => {
    const base = await start(t);
    assert.equal((await call(base, 'GET', '/me')).status, 401);
    assert.equal((await call(base, 'GET', '/me/bookings')).status, 401);
    const res = await call(base, 'POST', '/events', { body: eventInput() });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
});

test('a bad token is refused, even on a public page', async (t) => {
    const base = await start(t);
    for (const auth of ['Bearer garbage', 'Bearer a.b', 'Basic abc123', 'Bearer']) {
        const res = await call(base, 'GET', '/events', { auth });
        assert.equal(res.status, 401, auth);
        assert.equal(res.body.error.code, 'UNAUTHENTICATED');
    }
});

test('a token stops working after it expires', async (t) => {
    let clock = 1_700_000_000_000;
    const base = await start(t, { now: () => clock });
    const token = await signup(base, 'attendee', 'Ada');
    assert.equal((await call(base, 'GET', '/me', { token })).status, 200);
    clock += 9 * 60 * 60 * 1000;
    const res = await call(base, 'GET', '/me', { token });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
});

test('the wrong role gets 403', async (t) => {
    const { base, olu, ada } = await bookedWorld(t);
    const cases = [
        ['POST', '/events', ada, eventInput()],
        ['POST', '/events/evt_1/bookings', olu, seat],
        ['GET', '/me/events', ada, undefined],
        ['GET', '/me/bookings', olu, undefined],
    ];
    for (const [method, path, token, body] of cases) {
        const res = await call(base, method, path, { token, body });
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.error.code, 'FORBIDDEN');
    }
});

test('one organizer cannot edit another organizer\'s event', async (t) => {
    const { base, olu, kemi, ada } = await bookedWorld(t);
    const mine = await call(base, 'PATCH', '/events/evt_1', { token: olu, body: { name: 'Renamed' } });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.name, 'Renamed');
    for (const token of [kemi, ada]) {
        const res = await call(base, 'PATCH', '/events/evt_1', { token, body: { name: 'Hijacked' } });
        assert.equal(res.status, 403);
    }
    assert.equal((await call(base, 'GET', '/events/evt_1')).body.name, 'Renamed');
});

test('one attendee cannot read, pay for or cancel another attendee\'s booking', async (t) => {
    const { base, olu, kemi, ada, bayo, ref } = await bookedWorld(t);
    const path = `/events/evt_1/bookings/${ref}`;
    assert.equal((await call(base, 'GET', path, { token: bayo })).status, 404);
    assert.equal((await call(base, 'GET', path, { token: kemi })).status, 404);
    assert.equal(
        (await call(base, 'POST', `${path}/pay`, { token: bayo, body: { cardNumber: GOOD_CARD } })).status,
        404,
    );
    assert.equal(
        (await call(base, 'POST', `${path}/pay`, { token: olu, body: { cardNumber: GOOD_CARD } })).status,
        404,
    );
    assert.equal((await call(base, 'POST', `${path}/cancel`, { token: bayo })).status, 404);
    assert.equal((await call(base, 'GET', path, { token: ada })).status, 200);
    assert.equal((await call(base, 'GET', path, { token: olu })).status, 200);
});

test('a draft event is hidden from everyone except its organizer', async (t) => {
    const { base, olu, kemi, ada } = await bookedWorld(t);
    const draft = await call(base, 'POST', '/events', {
        token: olu,
        body: eventInput({ name: 'Secret draft' }),
    });
    assert.equal(draft.body.id, 'evt_2');
    for (const token of [undefined, ada, kemi]) {
        assert.equal((await call(base, 'GET', '/events/evt_2', { token })).status, 404);
    }
    assert.equal((await call(base, 'GET', '/events/evt_2', { token: olu })).status, 200);
    const names = (await call(base, 'GET', '/events')).body.map((event) => event.name);
    assert.deepEqual(names, ['Lagos Live']);
});

test('/me/bookings and /me/events show only your own', async (t) => {
    const { base, olu, kemi, ada, bayo } = await bookedWorld(t);
    await call(base, 'POST', '/events/evt_1/bookings', {
        token: bayo,
        body: { ...seat, attendeeName: 'Bayo' },
    });
    const adas = await call(base, 'GET', '/me/bookings', { token: ada });
    assert.deepEqual(adas.body.map((booking) => booking.attendeeName), ['Ada']);
    assert.equal(adas.body[0].eventName, 'Lagos Live');
    assert.equal((await call(base, 'GET', '/me/events', { token: olu })).body.length, 1);
    assert.deepEqual((await call(base, 'GET', '/me/events', { token: kemi })).body, []);
});

test('an organizer lists the bookings of their own event only', async (t) => {
    const { base, olu, kemi, ada } = await bookedWorld(t);
    const mine = await call(base, 'GET', '/events/evt_1/bookings', { token: olu });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.map((booking) => booking.attendeeName), ['Ada']);
    assert.equal((await call(base, 'GET', '/events/evt_1/bookings', { token: kemi })).status, 403);
    assert.equal((await call(base, 'GET', '/events/evt_1/bookings', { token: ada })).status, 403);
});

test('errors always have the same shape', async (t) => {
    const { base, olu, ada } = await bookedWorld(t);
    const cases = [
        ['POST', '/events', { body: eventInput() }, 401],
        ['POST', '/events', { token: ada, body: eventInput() }, 403],
        ['POST', '/events', { token: olu, body: {} }, 400],
        ['GET', '/events/evt_99', {}, 404],
        ['GET', '/events/evt_1/unknown', {}, 404],
        ['DELETE', '/events', {}, 405],
    ];
    for (const [method, path, options, status] of cases) {
        const res = await call(base, method, path, options);
        assert.equal(res.status, status, `${method} ${path}`);
        assert.deepEqual(Object.keys(res.body), ['error']);
        assert.deepEqual(Object.keys(res.body.error).sort(), ['code', 'message']);
    }
});

test('invalid JSON gives 400 and a very large body gives 413', async (t) => {
    const { base, olu } = await bookedWorld(t);
    const broken = await call(base, 'POST', '/events', { token: olu, body: '{"name": ' });
    assert.equal(broken.status, 400);
    assert.equal(broken.body.error.code, 'BAD_JSON');

    const huge = `{"name":"${'x'.repeat(200 * 1024)}"}`;
    const tooBig = await call(base, 'POST', '/events', { token: olu, body: huge });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error.code, 'PAYLOAD_TOO_LARGE');
});

test('a declined card gives 402 and the booking stays pending', async (t) => {
    const { base, ada, ref } = await bookedWorld(t);
    const path = `/events/evt_1/bookings/${ref}`;
    const res = await call(base, 'POST', `${path}/pay`, { token: ada, body: { cardNumber: DECLINED_CARD } });
    assert.equal(res.status, 402);
    assert.equal(res.body.error.code, 'PAYMENT_DECLINED');
    assert.equal((await call(base, 'GET', path, { token: ada })).body.status, 'pending');
});

test('cancelling an unpaid booking frees its seats, and it can no longer be paid', async (t) => {
    const { base, ada, ref } = await bookedWorld(t);
    const path = `/events/evt_1/bookings/${ref}`;
    assert.equal((await call(base, 'GET', '/events/evt_1')).body.tiers[0].seatsAvailable, 1);

    const cancelled = await call(base, 'POST', `${path}/cancel`, { token: ada });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.seatsReleased, 1);
    assert.equal((await call(base, 'GET', '/events/evt_1')).body.tiers[0].seatsAvailable, 2);

    const pay = await call(base, 'POST', `${path}/pay`, { token: ada, body: { cardNumber: GOOD_CARD } });
    assert.equal(pay.status, 409);
    assert.equal(pay.body.error.code, 'INVALID_TRANSITION');
});

test('booking more seats than remain gives 409 SOLD_OUT', async (t) => {
    const { base, bayo } = await bookedWorld(t);
    const res = await call(base, 'POST', '/events/evt_1/bookings', {
        token: bayo,
        body: { ...seat, attendeeName: 'Bayo', quantity: 2 },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'SOLD_OUT');
});


test('a paid booking can be cancelled for a refund, and the refund is shown first', async (t) => {
    const base = await start(t, { now: () => Date.parse('2026-12-01') });
    const olu = await signup(base, 'organizer', 'Olu');
    const ada = await signup(base, 'attendee', 'Ada');
    const bayo = await signup(base, 'attendee', 'Bayo');
    await call(base, 'POST', '/events', { token: olu, body: eventInput() });
    await call(base, 'POST', '/events/evt_1/publish', { token: olu });
    const booked = await call(base, 'POST', '/events/evt_1/bookings', { token: ada, body: seat });
    const path = `/events/evt_1/bookings/${booked.body.reference}`;
    await call(base, 'POST', `${path}/pay`, { token: ada, body: { cardNumber: GOOD_CARD } });

    const quote = await call(base, 'GET', `${path}/cancellation`, { token: ada });
    assert.equal(quote.status, 200);
    assert.deepEqual(quote.body, { allowed: true, percent: 100, refundKobo: 500000, paid: true });
    assert.equal((await call(base, 'GET', `${path}/cancellation`, { token: bayo })).status, 404);
    assert.equal((await call(base, 'GET', `${path}/cancellation`)).status, 401);

    const cancelled = await call(base, 'POST', `${path}/cancel`, { token: ada });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.refundKobo, 500000);
    assert.equal(cancelled.body.booking.status, 'cancelled');
    assert.equal((await call(base, 'GET', '/events/evt_1')).body.tiers[0].seatsAvailable, 2);

    const again = await call(base, 'POST', `${path}/cancel`, { token: ada });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'INVALID_TRANSITION');
});


test('the waitlist works over HTTP: join, get offered, leave, and the offer passes on', async (t) => {
    const clock = { now: 1_700_000_000_000 };
    const base = await start(t, { now: () => clock.now });
    const olu = await signup(base, 'organizer', 'Olu');
    const zed = await signup(base, 'attendee', 'Zed');
    const ada = await signup(base, 'attendee', 'Ada');
    const bayo = await signup(base, 'attendee', 'Bayo');
    const chika = await signup(base, 'attendee', 'Chika');
    await call(base, 'POST', '/events', {
        token: olu,
        body: eventInput({ tiers: [{ name: 'General', priceKobo: 500000, capacity: 1 }] }),
    });
    await call(base, 'POST', '/events/evt_1/publish', { token: olu });
    const held = await call(base, 'POST', '/events/evt_1/bookings', {
        token: zed,
        body: { tierName: 'General', attendeeName: 'Zed', quantity: 1 },
    });
    assert.equal(held.status, 201);

    const join = (token) =>
        call(base, 'POST', '/events/evt_1/waitlist', { token, body: { tierName: 'General', quantity: 1 } });
    assert.equal((await join(undefined)).status, 401);
    const adaJoin = await join(ada);
    assert.equal(adaJoin.status, 201);
    assert.equal(adaJoin.body.status, 'waiting');
    assert.equal(adaJoin.body.position, 1);
    assert.equal((await join(bayo)).body.position, 2);
    const chikaJoin = await join(chika);
    assert.equal(chikaJoin.body.position, 3);
    assert.equal((await join(ada)).status, 409);

    // Chika gives up her place. Bayo cannot touch it.
    assert.equal((await call(base, 'POST', `/waitlist/${chikaJoin.body.id}/leave`, { token: bayo })).status, 404);
    const left = await call(base, 'POST', `/waitlist/${chikaJoin.body.id}/leave`, { token: chika });
    assert.equal(left.status, 200);
    assert.equal(left.body.status, 'left');

    // Zed cancels, and Ada is offered the seat.
    await call(base, 'POST', `/events/evt_1/bookings/${held.body.reference}/cancel`, { token: zed });
    const offer = (await call(base, 'GET', '/me/waitlist', { token: ada })).body[0];
    assert.equal(offer.status, 'offered');
    assert.ok(offer.bookingReference);

    // Ada does not pay in time, so the offer passes to Bayo.
    clock.now += 16 * 60 * 1000;
    assert.equal((await call(base, 'GET', '/me/waitlist', { token: ada })).body[0].status, 'lapsed');
    const bayoEntry = (await call(base, 'GET', '/me/waitlist', { token: bayo })).body[0];
    assert.equal(bayoEntry.status, 'offered');
    const paid = await call(base, 'POST', `/events/evt_1/bookings/${bayoEntry.bookingReference}/pay`, {
        token: bayo,
        body: { cardNumber: GOOD_CARD },
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.status, 'paid');
    assert.equal((await call(base, 'GET', '/me/waitlist', { token: bayo })).body[0].status, 'fulfilled');
});


test('tickets and check-in work over HTTP: ticket, staff, scan, forged code, second scan', async (t) => {
    const base = await start(t);
    const olu = await signup(base, 'organizer', 'Olu');
    const kemi = await signup(base, 'organizer', 'Kemi');
    const ada = await signup(base, 'attendee', 'Ada');
    const bayo = await signup(base, 'attendee', 'Bayo');
    await call(base, 'POST', '/events', { token: olu, body: eventInput() });
    await call(base, 'POST', '/events/evt_1/publish', { token: olu });
    const booked = await call(base, 'POST', '/events/evt_1/bookings', { token: ada, body: seat });
    const path = `/events/evt_1/bookings/${booked.body.reference}`;

    // No ticket until the booking is paid, and only for the buyer.
    assert.equal((await call(base, 'GET', `${path}/ticket`, { token: ada })).status, 409);
    await call(base, 'POST', `${path}/pay`, { token: ada, body: { cardNumber: GOOD_CARD } });
    const ticket = await call(base, 'GET', `${path}/ticket`, { token: ada });
    assert.equal(ticket.status, 200);
    assert.match(ticket.body.code, /^TKT-\d{6}\.[A-Za-z0-9_-]{22}$/);
    assert.equal((await call(base, 'GET', `${path}/ticket`, { token: bayo })).status, 404);
    assert.equal((await call(base, 'GET', `${path}/ticket`)).status, 401);

    // The organizer creates a staff login for the event. Another organizer cannot.
    const staffBody = { email: 'gate@example.com', name: 'Gate', password: 'a long password' };
    assert.equal((await call(base, 'POST', '/events/evt_1/staff', { token: kemi, body: staffBody })).status, 403);
    const added = await call(base, 'POST', '/events/evt_1/staff', { token: olu, body: staffBody });
    assert.equal(added.status, 201);
    assert.equal(added.body.created, true);
    const listed = await call(base, 'GET', '/events/evt_1/staff', { token: olu });
    assert.deepEqual(listed.body.map((member) => member.email), ['gate@example.com']);

    const login = await call(base, 'POST', '/login', {
        body: { email: 'gate@example.com', password: 'a long password' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.role, 'staff');
    const gate = login.body.token;
    const mine = await call(base, 'GET', '/me/assignments', { token: gate });
    assert.deepEqual(mine.body.map((event) => event.id), ['evt_1']);

    // The door.
    const scan = (token, code) => call(base, 'POST', '/checkin', { token, body: { code } });
    assert.equal((await scan(undefined, ticket.body.code)).status, 401);
    assert.equal((await scan(ada, ticket.body.code)).status, 403);
    assert.equal((await scan(olu, ticket.body.code)).status, 403);

    const forged = ticket.body.code.slice(0, -1) + (ticket.body.code.endsWith('A') ? 'B' : 'A');
    const refusedForged = await scan(gate, forged);
    assert.equal(refusedForged.status, 400);
    assert.equal(refusedForged.body.error.code, 'INVALID_TICKET');
    assert.equal((await scan(gate, 'hello')).status, 400);

    const welcome = await scan(gate, ticket.body.code);
    assert.equal(welcome.status, 200);
    assert.equal(welcome.body.checkedIn, true);
    assert.equal(welcome.body.attendeeName, 'Ada');

    const second = await scan(gate, ticket.body.code);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'ALREADY_CHECKED_IN');
    assert.deepEqual(Object.keys(second.body), ['error']);

    // The staff member can be removed again, and then loses the door.
    const removed = await call(base, 'DELETE', `/events/evt_1/staff/${added.body.id}`, { token: olu });
    assert.equal(removed.status, 200);
    assert.equal((await call(base, 'DELETE', `/events/evt_1/staff/${added.body.id}`, { token: olu })).status, 404);
    const another = await call(base, 'POST', '/events/evt_1/bookings', {
        token: bayo,
        body: { ...seat, attendeeName: 'Bayo' },
    });
    const anotherPath = `/events/evt_1/bookings/${another.body.reference}`;
    await call(base, 'POST', `${anotherPath}/pay`, { token: bayo, body: { cardNumber: GOOD_CARD } });
    const bayoTicket = await call(base, 'GET', `${anotherPath}/ticket`, { token: bayo });
    assert.equal((await scan(gate, bayoTicket.body.code)).status, 403);
});