'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SqliteStore, SCHEMA_VERSION } = require('./sqlite-store');
const { createServices } = require('./services');
const { createCheckin } = require('./checkin');
const { createTicketCode, verifyTicketCode } = require('./tickets');

const SECRET = 'checkin-test-secret';
const T0 = 1_700_000_000_000;
const MINUTE = 60 * 1000;
const GOOD_CARD = '4242424242424242';
const failsWith = (status, code) => (error) => error.status === status && error.code === code;

// Two organizers with one event each, two attendees, and two door staff who are assigned to
// the first event. The clock is a fake one that the test can move.
async function setup() {
    const clock = { now: T0 };
    const store = new SqliteStore();
    const services = createServices(store, { now: () => clock.now });
    const checkin = createCheckin(store, { secret: SECRET, now: () => clock.now });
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
    const kemi = await person('organizer', 'Kemi');
    const ada = await person('attendee', 'Ada');
    const bayo = await person('attendee', 'Bayo');
    const gate1 = await person('staff', 'Gate1');
    const gate2 = await person('staff', 'Gate2');

    const make = async (organizer, name) => {
        const created = await services.createEvent(organizer, {
            name,
            city: 'Lagos',
            date: '2030-01-01',
            tiers: [{ name: 'General', priceKobo: 500000, capacity: 5 }],
        });
        await services.publishEvent(organizer, created.id);
        return created.id;
    };
    const first = await make(olu, 'Lagos Live');
    const second = await make(kemi, 'Akure Gala');
    await checkin.addStaff(olu, first, { email: 'gate1@example.com' });
    await checkin.addStaff(olu, first, { email: 'gate2@example.com' });

    const reserve = (user, eventId = first) =>
        services.createBooking(user, eventId, {
            tierName: 'General',
            attendeeName: user.name,
            quantity: 1,
        });
    const paidTicket = async (user = ada, eventId = first) => {
        const booking = await reserve(user, eventId);
        await services.payBooking(user, eventId, booking.reference, { cardNumber: GOOD_CARD });
        return checkin.getTicket(user, eventId, booking.reference);
    };
    return {
        clock, store, services, checkin, olu, kemi, ada, bayo, gate1, gate2, first, second, reserve, paidTicket,
    };
}

test('a paid booking has a genuinely signed ticket code', async () => {
    const { ada, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    assert.equal(verifyTicketCode(ticket.code, SECRET), ticket.reference);
    assert.equal(ticket.eventName, 'Lagos Live');
    assert.equal(ticket.attendeeName, 'Ada');
    assert.equal(ticket.status, 'paid');
    assert.equal(ticket.userId, undefined);
});

test('only the buyer gets a ticket, and only once the booking is paid', async () => {
    const { services, checkin, olu, ada, bayo, first, reserve, paidTicket } = await setup();
    const unpaid = await reserve(ada);
    await assert.rejects(checkin.getTicket(ada, first, unpaid.reference), failsWith(409, 'NOT_PAID'));

    const ticket = await paidTicket(bayo);
    await assert.rejects(checkin.getTicket(ada, first, ticket.reference), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(checkin.getTicket(olu, first, ticket.reference), failsWith(404, 'NOT_FOUND'));
    await assert.rejects(checkin.getTicket(null, first, ticket.reference), failsWith(401, 'UNAUTHENTICATED'));

    await services.cancelBooking(bayo, first, ticket.reference);
    await assert.rejects(checkin.getTicket(bayo, first, ticket.reference), failsWith(409, 'NOT_PAID'));
});

test('an organizer adds staff: a new account first, then an existing one', async () => {
    const { store, checkin, olu, kemi, first, second } = await setup();
    const made = await checkin.addStaff(olu, first, {
        email: 'New.Gate@Example.com',
        name: 'New Gate',
        password: 'a long password',
    });
    assert.equal(made.created, true);
    assert.equal(made.email, 'new.gate@example.com');
    assert.equal(typeof made.id, 'number');
    assert.equal(made.password, undefined);
    assert.equal(made.passwordHash, undefined);

    const row = store.db.prepare('SELECT role, password_hash FROM users WHERE id = ?').get(made.id);
    assert.equal(row.role, 'staff');
    assert.ok(row.password_hash.startsWith('scrypt$'));

    // The same person, given to a second event by its organizer, needs no password.
    const again = await checkin.addStaff(kemi, second, { email: 'new.gate@example.com' });
    assert.equal(again.created, false);
    assert.equal(again.id, made.id);

    // Adding the same person to the same event twice changes nothing.
    await checkin.addStaff(olu, first, { email: 'new.gate@example.com' });
    const staff = await checkin.listStaff(olu, first);
    assert.equal(staff.filter((member) => member.id === made.id).length, 1);
});

test('adding staff checks the details, the role and the owner', async () => {
    const { checkin, olu, kemi, ada, gate1, first } = await setup();
    const add = (actor, body, eventId = first) => checkin.addStaff(actor, eventId, body);

    await assert.rejects(add(olu, { email: 'ada@example.com' }), failsWith(409, 'EMAIL_TAKEN'));
    await assert.rejects(add(olu, { email: 'olu@example.com' }), failsWith(409, 'EMAIL_TAKEN'));
    await assert.rejects(add(olu, { email: 'nobody@example.com' }), failsWith(400, 'VALIDATION'));
    await assert.rejects(add(olu, { email: 'not-an-email' }), failsWith(400, 'VALIDATION'));
    await assert.rejects(add(olu, {}), failsWith(400, 'VALIDATION'));
    await assert.rejects(
        add(olu, { email: 'x@example.com', name: 'X', password: 'short' }),
        failsWith(400, 'VALIDATION'),
    );
    await assert.rejects(
        add(olu, { email: 'x@example.com', password: 'a long password' }),
        failsWith(400, 'VALIDATION'),
    );

    const body = { email: 'gate1@example.com' };
    await assert.rejects(add(ada, body), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(add(gate1, body), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(add(kemi, body), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(add(null, body), failsWith(401, 'UNAUTHENTICATED'));
    await assert.rejects(add(olu, body, 'evt_99'), failsWith(404, 'NOT_FOUND'));
});

test('staff can be listed and removed by their own organizer only', async () => {
    const { checkin, olu, kemi, gate1, first } = await setup();
    const names = async () => (await checkin.listStaff(olu, first)).map((member) => member.name);
    assert.deepEqual(await names(), ['Gate1', 'Gate2']);

    await assert.rejects(checkin.listStaff(kemi, first), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(checkin.removeStaff(kemi, first, gate1.id), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(checkin.removeStaff(olu, first, 'abc'), failsWith(404, 'NOT_FOUND'));

    assert.deepEqual(await checkin.removeStaff(olu, first, gate1.id), { removed: true });
    assert.deepEqual(await names(), ['Gate2']);
    await assert.rejects(checkin.removeStaff(olu, first, gate1.id), failsWith(404, 'NOT_FOUND'));
});

test('a staff member sees only the events they are assigned to', async () => {
    const { checkin, kemi, ada, gate1, gate2, first, second } = await setup();
    assert.deepEqual((await checkin.listMyAssignments(gate1)).map((event) => event.id), [first]);
    await checkin.addStaff(kemi, second, { email: 'gate1@example.com' });
    assert.deepEqual((await checkin.listMyAssignments(gate1)).map((event) => event.id), [first, second]);
    assert.deepEqual((await checkin.listMyAssignments(gate2)).map((event) => event.id), [first]);
    await assert.rejects(checkin.listMyAssignments(ada), failsWith(403, 'FORBIDDEN'));
});

test('a genuine ticket is checked in', async () => {
    const { services, checkin, ada, gate1, first, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    const result = await checkin.checkIn(gate1, { code: ticket.code });
    assert.equal(result.checkedIn, true);
    assert.equal(result.status, 'checked_in');
    assert.equal(result.attendeeName, 'Ada');
    assert.equal(result.eventName, 'Lagos Live');
    assert.equal(result.checkedInAt, T0);
    assert.equal(result.userId, undefined);
    assert.equal((await services.getBooking(ada, first, ticket.reference)).status, 'checked_in');
    // The buyer's ticket page still works, and now shows the ticket as used.
    assert.equal((await checkin.getTicket(ada, first, ticket.reference)).status, 'checked_in');
});

test('scanning the same ticket again is refused and changes nothing', async () => {
    const { clock, services, checkin, ada, gate1, gate2, first, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    await checkin.checkIn(gate1, { code: ticket.code });

    clock.now = T0 + 5 * MINUTE;
    for (const gate of [gate1, gate2]) {
        await assert.rejects(checkin.checkIn(gate, { code: ticket.code }), (error) => {
            assert.equal(error.status, 409);
            assert.equal(error.code, 'ALREADY_CHECKED_IN');
            assert.match(error.message, new RegExp(new Date(T0).toISOString()));
            return true;
        });
    }
    const booking = await services.getBooking(ada, first, ticket.reference);
    assert.equal(booking.status, 'checked_in');
    assert.equal(booking.checkedInAt, T0); // still the first scan
});

test('forged and damaged codes are refused', async () => {
    const { services, checkin, ada, gate1, first, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    const [reference, signature] = ticket.code.split('.');
    const flipped = signature.slice(0, -1) + (signature.endsWith('A') ? 'B' : 'A');
    const forged = [
        `${reference}.${flipped}`,
        'TKT-000999.AAAAAAAAAAAAAAAAAAAAAA',
        `${reference}.`,
        reference,
        'hello',
        '',
        '   ',
        undefined,
        null,
        42,
        { code: ticket.code },
    ];
    for (const code of forged) {
        await assert.rejects(checkin.checkIn(gate1, { code }), failsWith(400, 'INVALID_TICKET'));
    }
    await assert.rejects(checkin.checkIn(gate1, undefined), failsWith(400, 'INVALID_TICKET'));
    await assert.rejects(checkin.checkIn(gate1, {}), failsWith(400, 'INVALID_TICKET'));
    assert.equal((await services.getBooking(ada, first, ticket.reference)).status, 'paid');
});

test('a code made with another secret is refused', async () => {
    const { checkin, gate1, paidTicket } = await setup();
    const ticket = await paidTicket();
    const foreign = createTicketCode(ticket.reference, 'some-other-secret');
    await assert.rejects(checkin.checkIn(gate1, { code: foreign }), failsWith(400, 'INVALID_TICKET'));
});

test('a code with spaces around it still works, as pasted codes often have them', async () => {
    const { checkin, gate1, paidTicket } = await setup();
    const ticket = await paidTicket();
    const result = await checkin.checkIn(gate1, { code: `  ${ticket.code}\n` });
    assert.equal(result.checkedIn, true);
});

test('staff cannot check in a ticket for an event they are not assigned to', async () => {
    const { services, checkin, kemi, ada, gate1, second, paidTicket } = await setup();
    const ticket = await paidTicket(ada, second); // a ticket for Kemi's event
    await assert.rejects(checkin.checkIn(gate1, { code: ticket.code }), failsWith(403, 'NOT_ASSIGNED'));
    assert.equal((await services.getBooking(ada, second, ticket.reference)).status, 'paid');

    await checkin.addStaff(kemi, second, { email: 'gate1@example.com' });
    assert.equal((await checkin.checkIn(gate1, { code: ticket.code })).checkedIn, true);
});

test('a staff member who was removed can no longer check people in', async () => {
    const { checkin, olu, gate1, first, paidTicket } = await setup();
    const ticket = await paidTicket();
    await checkin.removeStaff(olu, first, gate1.id);
    await assert.rejects(checkin.checkIn(gate1, { code: ticket.code }), failsWith(403, 'NOT_ASSIGNED'));
});

test('only staff can check people in', async () => {
    const { checkin, olu, ada, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    await assert.rejects(checkin.checkIn(ada, { code: ticket.code }), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(checkin.checkIn(olu, { code: ticket.code }), failsWith(403, 'FORBIDDEN'));
    await assert.rejects(checkin.checkIn(null, { code: ticket.code }), failsWith(401, 'UNAUTHENTICATED'));
});

test('unpaid and expired bookings are refused at the door', async () => {
    const { clock, services, checkin, ada, bayo, gate1, reserve } = await setup();
    const unpaid = await reserve(ada);
    const codeFor = (booking) => createTicketCode(booking.reference, SECRET);
    await assert.rejects(
        checkin.checkIn(gate1, { code: codeFor(unpaid) }),
        failsWith(409, 'TICKET_NOT_VALID'),
    );

    const timedOut = await reserve(bayo);
    clock.now = T0 + 11 * MINUTE;
    await services.expireHolds();
    await assert.rejects(
        checkin.checkIn(gate1, { code: codeFor(timedOut) }),
        failsWith(409, 'TICKET_NOT_VALID'),
    );
});

test('a refunded ticket stops working', async () => {
    const { services, checkin, ada, gate1, first, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    const cancelled = await services.cancelBooking(ada, first, ticket.reference);
    assert.equal(cancelled.refundKobo, 500000);
    await assert.rejects(
        checkin.checkIn(gate1, { code: ticket.code }),
        failsWith(409, 'TICKET_NOT_VALID'),
    );
});

test('two staff scanning the same ticket at the same moment: exactly one gets in', async () => {
    const { checkin, ada, gate1, gate2, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    const results = await Promise.allSettled([
        checkin.checkIn(gate1, { code: ticket.code }),
        checkin.checkIn(gate2, { code: ticket.code }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const refused = results.filter((result) => result.status === 'rejected');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.code, 'ALREADY_CHECKED_IN');
});

test('thirty scans of one ticket at the same moment: exactly one gets in', async () => {
    const { checkin, ada, gate1, gate2, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    const scans = Array.from({ length: 30 }, (_, index) =>
        checkin.checkIn(index % 2 === 0 ? gate1 : gate2, { code: ticket.code }),
    );
    const results = await Promise.allSettled(scans);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    for (const result of results.filter((item) => item.status === 'rejected')) {
        assert.equal(result.reason.code, 'ALREADY_CHECKED_IN');
    }
});

test('a checked-in booking cannot be paid, cancelled or refunded', async () => {
    const { services, ada, gate1, first, checkin, paidTicket } = await setup();
    const ticket = await paidTicket(ada);
    await checkin.checkIn(gate1, { code: ticket.code });
    const invalid = failsWith(409, 'INVALID_TRANSITION');
    await assert.rejects(services.cancelBooking(ada, first, ticket.reference), invalid);
    await assert.rejects(services.quoteCancellation(ada, first, ticket.reference), invalid);
    await assert.rejects(
        services.payBooking(ada, first, ticket.reference, { cardNumber: GOOD_CARD }),
        invalid,
    );
});

test('an older database gains the staff table and the check-in column when it is opened', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'old.db');

    const first = new SqliteStore(file);
    // Pretend this file was made before version 6.
    first.db.exec('DROP TABLE event_staff');
    first.db.exec('ALTER TABLE bookings DROP COLUMN checked_in_at');
    first.db.exec('PRAGMA user_version = 5');
    first.close();

    const upgraded = new SqliteStore(file);
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const columns = upgraded.db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
    assert.ok(columns.includes('checked_in_at'));
    assert.ok(columns.includes('checked_in_by'));
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS n FROM event_staff').get().n, 0);
    upgraded.close();
});