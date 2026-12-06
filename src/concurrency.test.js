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

// One organizer, some attendees, and a published event with one ticket type. The fake
// clock is moved by hand, and the event is years away, so refunds are always in full.
async function setup({ capacity = 1, people = 4, ...options } = {}) {
    const clock = { now: T0 };
    const store = new SqliteStore();
    const services = createServices(store, {
        now: () => clock.now,
        holdMs: HOLD,
        offerMs: OFFER,
        ...options,
    });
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
    const attendees = [];
    for (let i = 1; i <= people; i += 1) attendees.push(await make('attendee', `Person${i}`));
    const created = await services.createEvent(olu, {
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2030-01-01',
        tiers: [{ name: 'General', priceKobo: 500000, capacity }],
    });
    await services.publishEvent(olu, created.id);

    const eventId = created.id;
    const reserve = (user, quantity = 1) =>
        services.createBooking(user, eventId, { tierName: 'General', attendeeName: user.name, quantity });
    const wait = (user, quantity = 1) =>
        services.joinWaitlist(user, eventId, { tierName: 'General', quantity });
    const seatsLeft = async () => (await services.getEvent(null, eventId)).tiers[0].seatsAvailable;
    return { clock, store, services, eventId, attendees, reserve, wait, seatsLeft };
}

test('paying and cancelling the same booking at once leaves the books balanced', async () => {
    const { services, eventId, attendees, reserve, seatsLeft } = await setup();
    const [ada] = attendees;
    const booking = await reserve(ada);

    const results = await Promise.allSettled([
        services.payBooking(ada, eventId, booking.reference, { cardNumber: GOOD_CARD }),
        services.cancelBooking(ada, eventId, booking.reference),
    ]);

    assert.ok(results.some((result) => result.status === 'fulfilled'));
    for (const result of results.filter((item) => item.status === 'rejected')) {
        assert.equal(result.reason.code, 'INVALID_TRANSITION'); // a clean refusal, never a crash
    }
    const status = (await services.getBooking(ada, eventId, booking.reference)).status;
    assert.ok(status === 'paid' || status === 'cancelled');
    assert.equal(await seatsLeft(), status === 'paid' ? 0 : 1);
});

test('a hold that runs out while the payment is still in flight leaves the books consistent', async () => {
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    let charges = 0;
    const { clock, services, eventId, attendees, reserve, seatsLeft } = await setup({
        processPayment: async () => {
            charges += 1;
            await gate;
            return { approved: true };
        },
    });
    const [ada] = attendees;
    const booking = await reserve(ada);

    clock.now = T0 + HOLD - 1;
    const paying = services.payBooking(ada, eventId, booking.reference, { cardNumber: GOOD_CARD });
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the payment start
    assert.equal(charges, 1);

    clock.now = T0 + HOLD; // time runs out while the payment is still in flight
    assert.equal(await seatsLeft(), 1); // another request notices and frees the seats
    release();

    // KNOWN GAP (see the AI log): the payment was approved, but the booking can no longer be
    // paid. The books stay consistent. A real payment gateway would also need a refund here.
    await assert.rejects(paying, failsWith(409, 'INVALID_TRANSITION'));
    assert.equal((await services.getBooking(ada, eventId, booking.reference)).status, 'expired');
    assert.equal(await seatsLeft(), 1);
});

test('50 people join the waitlist at once and each gets a different place', async () => {
    const { services, attendees, reserve, wait } = await setup({ people: 51 });
    const [holder, ...crowd] = attendees;
    await reserve(holder);

    const entries = await Promise.all(crowd.map((user) => wait(user)));
    const expected = Array.from({ length: 50 }, (_, index) => index + 1);
    assert.deepEqual(entries.map((entry) => entry.position).sort((a, b) => a - b), expected);

    const later = await Promise.all(crowd.map((user) => services.listMyWaitlist(user)));
    assert.deepEqual(later.map((list) => list[0].position).sort((a, b) => a - b), expected);
});

test('a seat that is being offered cannot be taken by someone else', async () => {
    const { services, eventId, attendees, reserve, wait } = await setup({ people: 22 });
    const [zed, ada, ...crowd] = attendees;
    const held = await reserve(zed);
    await wait(ada);
    await services.cancelBooking(zed, eventId, held.reference);
    const offer = (await services.listMyWaitlist(ada))[0];
    assert.equal(offer.status, 'offered');

    const grabs = crowd.map((user) => reserve(user));
    const paying = services.payBooking(ada, eventId, offer.bookingReference, { cardNumber: GOOD_CARD });
    const results = await Promise.allSettled([...grabs, paying]);

    for (const result of results.slice(0, crowd.length)) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason.code, 'SOLD_OUT');
    }
    const last = results.at(-1);
    assert.equal(last.status, 'fulfilled');
    assert.equal(last.value.status, 'paid');
});

test('a seat freed while someone joins the waitlist is never left stranded', async () => {
    const { services, eventId, attendees, reserve, wait, seatsLeft } = await setup();
    const [zed, ada] = attendees;
    const held = await reserve(zed);

    const [cancelled, joined] = await Promise.allSettled([
        services.cancelBooking(zed, eventId, held.reference),
        wait(ada),
    ]);

    assert.equal(cancelled.status, 'fulfilled');
    const entries = await services.listMyWaitlist(ada);
    if (joined.status === 'fulfilled') {
        // Ada was in line when the seat came free, so she was offered it.
        assert.equal(entries[0].status, 'offered');
        assert.equal(await seatsLeft(), 0);
    } else {
        // The seat came free first, so there was nothing to wait for: she can book directly.
        assert.equal(joined.reason.code, 'NOT_SOLD_OUT');
        assert.equal(entries.length, 0);
        assert.equal(await seatsLeft(), 1);
    }
});

// A small random number generator, so the "random" test is the same every run.
function mulberry32(seed) {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// The rules that must hold after EVERY action, whatever happened before.
function checkBooks(store, label) {
    const tier = store.db.prepare('SELECT capacity, seats_sold FROM tiers WHERE id = 1').get();
    const live = store.db
        .prepare("SELECT COALESCE(SUM(quantity), 0) AS n FROM bookings WHERE status IN ('pending', 'paid')")
        .get().n;
    assert.equal(tier.seats_sold, live, `${label}: seats sold must equal the seats in live bookings`);

    const free = tier.capacity - tier.seats_sold;
    const waiting = store.db
        .prepare("SELECT quantity FROM waitlist_entries WHERE status = 'waiting'")
        .all();
    for (const entry of waiting) {
        assert.ok(entry.quantity > free, `${label}: someone is waiting although their seats are free`);
    }

    const offered = store.db
        .prepare(
            `SELECT b.status AS booking_status FROM waitlist_entries w
         JOIN bookings b ON b.reference = w.booking_reference
        WHERE w.status = 'offered'`,
        )
        .all();
    for (const row of offered) {
        assert.equal(row.booking_status, 'pending', `${label}: an offer must be a held booking`);
    }
}

async function randomDay(seed, steps) {
    const rand = mulberry32(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const { clock, store, services, eventId, attendees, reserve, wait } = await setup({
        capacity: 3,
        people: 6,
    });

    // Refusals (400s) are normal. Anything else is a bug and fails the test.
    const attempt = async (action) => {
        try {
            await action();
        } catch (error) {
            if (!(error.status >= 400 && error.status < 500)) throw error;
        }
    };

    for (let step = 0; step < steps; step += 1) {
        const user = pick(attendees);
        const roll = rand();
        let label;

        if (roll < 0.3) {
            label = 'book';
            await attempt(() => reserve(user, 1 + Math.floor(rand() * 2)));
        } else if (roll < 0.5) {
            label = 'pay';
            const pending = (await services.listMyBookings(user)).filter((b) => b.status === 'pending');
            if (pending.length > 0) {
                const target = pick(pending);
                await attempt(() =>
                    services.payBooking(user, eventId, target.reference, { cardNumber: GOOD_CARD }),
                );
            }
        } else if (roll < 0.65) {
            label = 'cancel';
            const live = (await services.listMyBookings(user)).filter(
                (b) => b.status === 'pending' || b.status === 'paid',
            );
            if (live.length > 0) {
                const target = pick(live);
                await attempt(() => services.cancelBooking(user, eventId, target.reference));
            }
        } else if (roll < 0.8) {
            label = 'join';
            await attempt(() => wait(user, 1 + Math.floor(rand() * 2)));
        } else if (roll < 0.85) {
            label = 'leave';
            const waiting = (await services.listMyWaitlist(user)).filter((e) => e.status === 'waiting');
            if (waiting.length > 0) {
                const target = pick(waiting);
                await attempt(() => services.leaveWaitlist(user, target.id));
            }
        } else {
            label = 'time passes';
            clock.now += Math.floor(rand() * 12 * MINUTE);
            await services.listEvents({}); // any request gives expired seats back
        }

        checkBooks(store, `seed ${seed}, step ${step} (${label})`);
    }
}

test('hundreds of random actions never break the seat count or the queue', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
        await randomDay(seed, 120);
    }
});