'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Bump this whenever migrate() gets a new step. Tests read it from here.
const SCHEMA_VERSION = 6;

// CHECK rules make the database itself refuse bad data, even if our code has a bug.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT,
    date TEXT,
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1))
  );
  CREATE TABLE IF NOT EXISTS tiers (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events (id),
    name TEXT NOT NULL,
    price_kobo INTEGER NOT NULL CHECK (price_kobo >= 0),
    capacity INTEGER NOT NULL CHECK (capacity >= 1),
    seats_sold INTEGER NOT NULL DEFAULT 0 CHECK (seats_sold >= 0 AND seats_sold <= capacity),
    UNIQUE (event_id, name)
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    event_id INTEGER NOT NULL REFERENCES events (id),
    tier_id INTEGER NOT NULL REFERENCES tiers (id),
    attendee_name TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity >= 1),
    total_price_kobo INTEGER NOT NULL CHECK (total_price_kobo >= 0),
    status TEXT NOT NULL
  );
`;

const EVENT_SELECT = 'SELECT id, name, city, date, published, organizer_id FROM events';

const BOOKING_SELECT = `
  SELECT b.reference, b.event_id, e.name AS event_name, t.name AS tier_name,
         b.attendee_name, b.quantity, b.total_price_kobo, b.status, b.user_id,
         b.expires_at, b.refund_kobo, b.checked_in_at
    FROM bookings b
    JOIN tiers t ON t.id = b.tier_id
    JOIN events e ON e.id = b.event_id
`;

// A waiting entry's place in line is the number of earlier waiting entries for the same
// ticket type, plus one. Entries are ordered by id, which grows as people join.
const ENTRY_SELECT = `
  SELECT w.id, w.event_id, e.name AS event_name, t.name AS tier_name, w.quantity, w.status,
         w.booking_reference, w.offer_expires_at, w.user_id,
         CASE WHEN w.status = 'waiting'
              THEN (SELECT COUNT(*) FROM waitlist_entries p
                     WHERE p.tier_id = w.tier_id AND p.status = 'waiting' AND p.id < w.id) + 1
              ELSE NULL END AS position
    FROM waitlist_entries w
    JOIN tiers t ON t.id = w.tier_id
    JOIN events e ON e.id = w.event_id
`;

// When a booking that came from a waitlist offer changes, its waitlist entry follows.
const ENTRY_STATUS_AFTER_BOOKING = { paid: 'fulfilled', cancelled: 'lapsed', expired: 'lapsed' };

class SqliteStore {
    constructor(filename = ':memory:') {
        if (filename !== ':memory:') {
            fs.mkdirSync(path.dirname(filename), { recursive: true });
        }
        this.db = new DatabaseSync(filename);
        this.db.exec('PRAGMA foreign_keys = ON');
        this.db.exec(SCHEMA);
        this.migrate();
    }

    close() {
        this.db.close();
    }

    // Adds a column only if it is not there yet, so a step can safely run twice.
    addColumnIfMissing(table, column, definition) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
        if (!columns.some((info) => info.name === column)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
    }

    // Schema changes are numbered. PRAGMA user_version remembers which ones this file has.
    migrate() {
        const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
        if (version >= SCHEMA_VERSION) return;
        this.transaction(() => {
            if (version < 2) {
                this.db.exec(`
          CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('organizer', 'attendee', 'staff'))
          );
          ALTER TABLE events ADD COLUMN organizer_id INTEGER REFERENCES users (id);
          ALTER TABLE bookings ADD COLUMN user_id INTEGER REFERENCES users (id);
        `);
            }
            if (version < 3) {
                // Bookings that are already waiting for payment get 10 minutes from now.
                this.db.exec(`
          ALTER TABLE bookings ADD COLUMN expires_at INTEGER;
          UPDATE bookings
             SET expires_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 600000
           WHERE status = 'pending';
        `);
            }
            if (version < 4) {
                // How much money went back to the buyer when the booking was cancelled.
                this.db.exec('ALTER TABLE bookings ADD COLUMN refund_kobo INTEGER');
            }
            if (version < 5) {
                this.db.exec(`
          CREATE TABLE IF NOT EXISTS waitlist_entries (
            id INTEGER PRIMARY KEY,
            event_id INTEGER NOT NULL REFERENCES events (id),
            tier_id INTEGER NOT NULL REFERENCES tiers (id),
            user_id INTEGER NOT NULL REFERENCES users (id),
            attendee_name TEXT NOT NULL,
            quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 10),
            status TEXT NOT NULL
              CHECK (status IN ('waiting', 'offered', 'fulfilled', 'lapsed', 'left')),
            joined_at INTEGER NOT NULL,
            booking_reference TEXT,
            offer_expires_at INTEGER
          );
          CREATE UNIQUE INDEX IF NOT EXISTS waitlist_one_active
            ON waitlist_entries (user_id, tier_id) WHERE status IN ('waiting', 'offered');
        `);
            }
            if (version < 6) {
                // Which staff members may check people in at which event, and when a ticket was used.
                this.db.exec(`
          CREATE TABLE IF NOT EXISTS event_staff (
            event_id INTEGER NOT NULL REFERENCES events (id),
            user_id INTEGER NOT NULL REFERENCES users (id),
            PRIMARY KEY (event_id, user_id)
          );
        `);
                this.addColumnIfMissing('bookings', 'checked_in_at', 'INTEGER');
                this.addColumnIfMissing('bookings', 'checked_in_by', 'INTEGER REFERENCES users (id)');
            }
            this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        });
    }

    // Runs fn as one unit: all of its changes happen, or none of them do.
    transaction(fn) {
        this.db.exec('BEGIN');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    readEvent(row) {
        const tiers = this.db
            .prepare(
                'SELECT name, price_kobo, capacity, seats_sold FROM tiers WHERE event_id = ? ORDER BY id',
            )
            .all(row.id);
        return {
            id: row.id,
            name: row.name,
            city: row.city,
            date: row.date,
            published: row.published === 1,
            organizerId: row.organizer_id,
            tiers: tiers.map((tier) => ({
                name: tier.name,
                priceKobo: tier.price_kobo,
                capacity: tier.capacity,
                seatsSold: tier.seats_sold,
            })),
        };
    }

    readBooking(row) {
        return {
            reference: row.reference,
            eventId: row.event_id,
            eventName: row.event_name,
            tierName: row.tier_name,
            attendeeName: row.attendee_name,
            quantity: row.quantity,
            totalPriceKobo: row.total_price_kobo,
            status: row.status,
            userId: row.user_id,
            expiresAt: row.expires_at,
            refundKobo: row.refund_kobo,
            checkedInAt: row.checked_in_at,
        };
    }

    mapEntry(row) {
        return {
            id: row.id,
            eventId: row.event_id,
            eventName: row.event_name,
            tierName: row.tier_name,
            quantity: row.quantity,
            status: row.status,
            position: row.position,
            bookingReference: row.booking_reference,
            offerExpiresAt: row.offer_expires_at,
            userId: row.user_id,
        };
    }

    async createEvent(event, organizerId = null) {
        return this.transaction(() => {
            const result = this.db
                .prepare('INSERT INTO events (name, city, date, organizer_id) VALUES (?, ?, ?, ?)')
                .run(event.name, event.city, event.date, organizerId);
            const eventId = Number(result.lastInsertRowid);
            const insertTier = this.db.prepare(
                'INSERT INTO tiers (event_id, name, price_kobo, capacity) VALUES (?, ?, ?, ?)',
            );
            for (const tier of event.tiers) {
                insertTier.run(eventId, tier.name, tier.priceKobo, tier.capacity);
            }
            return eventId;
        });
    }

    async getEvent(eventId) {
        const row = this.db.prepare(`${EVENT_SELECT} WHERE id = ?`).get(eventId);
        return row ? this.readEvent(row) : null;
    }

    async listEvents() {
        const rows = this.db.prepare(`${EVENT_SELECT} ORDER BY id`).all();
        return rows.map((row) => this.readEvent(row));
    }

    async listEventsByOrganizer(organizerId) {
        const rows = this.db.prepare(`${EVENT_SELECT} WHERE organizer_id = ? ORDER BY id`).all(organizerId);
        return rows.map((row) => this.readEvent(row));
    }

    async updateEvent(eventId, { name, city, date }) {
        const result = this.db
            .prepare('UPDATE events SET name = ?, city = ?, date = ? WHERE id = ?')
            .run(name, city, date, eventId);
        return result.changes === 1;
    }

    async publishEvent(eventId) {
        const result = this.db.prepare('UPDATE events SET published = 1 WHERE id = ?').run(eventId);
        return result.changes === 1;
    }

    // Takes the seats and records a pending booking. Must run inside a transaction.
    // Returns null when there is not enough room.
    reserveSeats({ tier, eventId, attendeeName, quantity, userId, expiresAt }) {
        // THE FIX FOR OVERSELLING: check and reserve in ONE statement.
        const reserved = this.db
            .prepare(
                'UPDATE tiers SET seats_sold = seats_sold + ? WHERE id = ? AND seats_sold + ? <= capacity',
            )
            .run(quantity, tier.id, quantity);
        if (reserved.changes !== 1) return null;

        const next = this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM bookings').get().n;
        const reference = `TKT-${String(next).padStart(6, '0')}`;
        const totalPriceKobo = tier.price_kobo * quantity;
        this.db
            .prepare(
                `INSERT INTO bookings
           (id, reference, event_id, tier_id, attendee_name, quantity, total_price_kobo,
            status, user_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
            )
            .run(next, reference, eventId, tier.id, attendeeName, quantity, totalPriceKobo, userId, expiresAt);

        return {
            reference,
            eventId,
            tierName: tier.name,
            attendeeName,
            quantity,
            totalPriceKobo,
            status: 'pending',
            userId,
            expiresAt,
            refundKobo: null,
            checkedInAt: null,
        };
    }

    // Reserve the seats AND record the booking as one unit.
    async createBooking({ eventId, tierName, attendeeName, quantity, userId = null, expiresAt = null }) {
        return this.transaction(() => {
            const tier = this.db
                .prepare('SELECT id, name, price_kobo FROM tiers WHERE event_id = ? AND name = ?')
                .get(eventId, tierName);
            if (!tier) return { outcome: 'no_tier' };

            const booking = this.reserveSeats({ tier, eventId, attendeeName, quantity, userId, expiresAt });
            if (!booking) {
                const row = this.db
                    .prepare('SELECT capacity - seats_sold AS remaining FROM tiers WHERE id = ?')
                    .get(tier.id);
                return { outcome: 'sold_out', seatsAvailable: row.remaining };
            }
            return { outcome: 'ok', booking };
        });
    }

    async getBooking(eventId, reference) {
        const row = this.db
            .prepare(`${BOOKING_SELECT} WHERE b.event_id = ? AND b.reference = ?`)
            .get(eventId, reference);
        return row ? this.readBooking(row) : null;
    }

    async listBookingsForUser(userId) {
        const rows = this.db.prepare(`${BOOKING_SELECT} WHERE b.user_id = ? ORDER BY b.id`).all(userId);
        return rows.map((row) => this.readBooking(row));
    }

    async listBookingsForEvent(eventId) {
        const rows = this.db.prepare(`${BOOKING_SELECT} WHERE b.event_id = ? ORDER BY b.id`).all(eventId);
        return rows.map((row) => this.readBooking(row));
    }

    // When a booking that came from a waitlist offer changes, its waitlist entry follows.
    syncWaitlistEntry(reference, bookingStatus) {
        if (!Object.hasOwn(ENTRY_STATUS_AFTER_BOOKING, bookingStatus)) return;
        this.db
            .prepare(
                "UPDATE waitlist_entries SET status = ? WHERE booking_reference = ? AND status = 'offered'",
            )
            .run(ENTRY_STATUS_AFTER_BOOKING[bookingStatus], reference);
    }

    // Offers free seats to the people waiting for this ticket type. Must run inside a
    // transaction. The earliest waiting entry whose request FITS gets the seats, as a held
    // booking that lasts offerMs. Someone whose request is too big for the seats that are free
    // is skipped for now and keeps their place. Returns how many offers were made.
    offerSeats(tierId, now, offerMs) {
        const tier = this.db
            .prepare('SELECT id, name, event_id, price_kobo FROM tiers WHERE id = ?')
            .get(tierId);
        const free = this.db.prepare('SELECT capacity - seats_sold AS available FROM tiers WHERE id = ?');
        const nextInLine = this.db.prepare(
            `SELECT id, user_id, attendee_name, quantity FROM waitlist_entries
        WHERE tier_id = ? AND status = 'waiting' AND quantity <= ?
        ORDER BY id LIMIT 1`,
        );
        const markOffered = this.db.prepare(
            `UPDATE waitlist_entries
          SET status = 'offered', booking_reference = ?, offer_expires_at = ?
        WHERE id = ?`,
        );

        let offers = 0;
        while (true) {
            const { available } = free.get(tierId);
            if (available <= 0) break;
            const entry = nextInLine.get(tierId, available);
            if (!entry) break;
            const booking = this.reserveSeats({
                tier,
                eventId: tier.event_id,
                attendeeName: entry.attendee_name,
                quantity: entry.quantity,
                userId: entry.user_id,
                expiresAt: now + offerMs,
            });
            if (!booking) break;
            markOffered.run(booking.reference, now + offerMs, entry.id);
            offers += 1;
        }
        return offers;
    }

    // Compare-and-swap: the change only happens if the booking is STILL in `from`, so a
    // second attempt finds nothing to do and the seats can never be released twice.
    // refundKobo, when given, is recorded in the same step. When seats are released and an
    // offer setting is given, the freed seats go to the waitlist in the SAME step, so nobody
    // can jump the queue in between.
    async changeBookingStatus(
        reference,
        from,
        to,
        { releaseSeats = false, refundKobo = null, offer = null } = {},
    ) {
        return this.transaction(() => {
            const booking = this.db
                .prepare('SELECT tier_id, quantity FROM bookings WHERE reference = ? AND status = ?')
                .get(reference, from);
            if (!booking) return { changed: false, seatsReleased: 0 };

            this.db
                .prepare(
                    `UPDATE bookings SET status = ?, refund_kobo = COALESCE(?, refund_kobo)
            WHERE reference = ? AND status = ?`,
                )
                .run(to, refundKobo, reference, from);
            this.syncWaitlistEntry(reference, to);
            if (releaseSeats) {
                this.db
                    .prepare('UPDATE tiers SET seats_sold = seats_sold - ? WHERE id = ?')
                    .run(booking.quantity, booking.tier_id);
                if (offer) this.offerSeats(booking.tier_id, offer.now, offer.offerMs);
            }
            return { changed: true, seatsReleased: releaseSeats ? booking.quantity : 0 };
        });
    }

    // Gives back the seats of every unpaid booking whose time has run out (at or before `now`).
    // A booking is only expired if it is STILL pending, and its seats are released in the same
    // transaction, so the seats of one booking can never be released twice. With offerMs, the
    // freed seats are then offered to the waitlist, so an offer that runs out passes to the
    // next person.
    async expireHolds(now, offerMs = null) {
        return this.transaction(() => {
            const due = this.db
                .prepare(
                    `SELECT reference, tier_id, quantity FROM bookings
            WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
                )
                .all(now);
            const markExpired = this.db.prepare(
                "UPDATE bookings SET status = 'expired' WHERE reference = ? AND status = 'pending'",
            );
            const release = this.db.prepare('UPDATE tiers SET seats_sold = seats_sold - ? WHERE id = ?');
            const freedTiers = new Set();
            let expired = 0;
            for (const booking of due) {
                if (markExpired.run(booking.reference).changes === 1) {
                    release.run(booking.quantity, booking.tier_id);
                    this.syncWaitlistEntry(booking.reference, 'expired');
                    freedTiers.add(booking.tier_id);
                    expired += 1;
                }
            }
            if (offerMs !== null) {
                for (const tierId of freedTiers) this.offerSeats(tierId, now, offerMs);
            }
            return expired;
        });
    }

    // Joins the waitlist. Only a sold-out ticket type has one, and each person can hold only
    // one active place per ticket type.
    async joinWaitlist({ eventId, tierName, userId, attendeeName, quantity, now }) {
        return this.transaction(() => {
            const tier = this.db
                .prepare('SELECT id, capacity, seats_sold FROM tiers WHERE event_id = ? AND name = ?')
                .get(eventId, tierName);
            if (!tier) return { outcome: 'no_tier' };
            if (tier.seats_sold < tier.capacity) {
                return { outcome: 'not_sold_out', seatsAvailable: tier.capacity - tier.seats_sold };
            }
            const active = this.db
                .prepare(
                    `SELECT id FROM waitlist_entries
            WHERE user_id = ? AND tier_id = ? AND status IN ('waiting', 'offered')`,
                )
                .get(userId, tier.id);
            if (active) return { outcome: 'already_waiting' };

            const result = this.db
                .prepare(
                    `INSERT INTO waitlist_entries
             (event_id, tier_id, user_id, attendee_name, quantity, status, joined_at)
           VALUES (?, ?, ?, ?, ?, 'waiting', ?)`,
                )
                .run(eventId, tier.id, userId, attendeeName, quantity, now);
            const row = this.db
                .prepare(`${ENTRY_SELECT} WHERE w.id = ?`)
                .get(Number(result.lastInsertRowid));
            return { outcome: 'ok', entry: this.mapEntry(row) };
        });
    }

    // Leaving only works while you are still waiting. A person who has been offered seats
    // declines by cancelling the held booking instead.
    async leaveWaitlist(userId, entryId) {
        return this.transaction(() => {
            const entry = this.db
                .prepare('SELECT id, status FROM waitlist_entries WHERE id = ? AND user_id = ?')
                .get(entryId, userId);
            if (!entry) return { outcome: 'not_found' };
            const changed = this.db
                .prepare("UPDATE waitlist_entries SET status = 'left' WHERE id = ? AND status = 'waiting'")
                .run(entryId);
            if (changed.changes !== 1) return { outcome: 'not_waiting', status: entry.status };
            const row = this.db.prepare(`${ENTRY_SELECT} WHERE w.id = ?`).get(entryId);
            return { outcome: 'ok', entry: this.mapEntry(row) };
        });
    }

    async listWaitlistForUser(userId) {
        const rows = this.db.prepare(`${ENTRY_SELECT} WHERE w.user_id = ? ORDER BY w.id`).all(userId);
        return rows.map((row) => this.mapEntry(row));
    }

    // Gives a staff member the right to check people in at one event. A new account is made
    // only when a password hash is given. An email that belongs to a non-staff account is
    // never touched.
    async addStaff({ eventId, email, name = null, passwordHash = null }) {
        return this.transaction(() => {
            let user = this.db
                .prepare('SELECT id, email, name, role FROM users WHERE email = ?')
                .get(email);
            let created = false;
            if (!user) {
                if (!passwordHash || !name) return { outcome: 'account_needed' };
                const result = this.db
                    .prepare(
                        "INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'staff')",
                    )
                    .run(email, name, passwordHash);
                user = { id: Number(result.lastInsertRowid), email, name, role: 'staff' };
                created = true;
            } else if (user.role !== 'staff') {
                return { outcome: 'not_staff' };
            }
            this.db
                .prepare('INSERT OR IGNORE INTO event_staff (event_id, user_id) VALUES (?, ?)')
                .run(eventId, user.id);
            return {
                outcome: 'ok',
                created,
                staff: { id: user.id, email: user.email, name: user.name },
            };
        });
    }

    async listStaff(eventId) {
        return this.db
            .prepare(
                `SELECT u.id, u.name, u.email FROM event_staff s
           JOIN users u ON u.id = s.user_id
          WHERE s.event_id = ? ORDER BY u.name, u.id`,
            )
            .all(eventId)
            .map((row) => ({ id: row.id, name: row.name, email: row.email }));
    }

    async removeStaff(eventId, userId) {
        const result = this.db
            .prepare('DELETE FROM event_staff WHERE event_id = ? AND user_id = ?')
            .run(eventId, userId);
        return result.changes === 1;
    }

    async listEventsForStaff(userId) {
        const rows = this.db
            .prepare(
                `SELECT e.id, e.name, e.city, e.date, e.published, e.organizer_id
           FROM events e JOIN event_staff s ON s.event_id = e.id
          WHERE s.user_id = ? ORDER BY e.id`,
            )
            .all(userId);
        return rows.map((row) => this.readEvent(row));
    }

    // Marks a paid booking as used. The status only changes if it is STILL paid, in the same
    // step, so two scans at the same moment cannot both get in.
    async checkIn({ reference, staffId, now }) {
        return this.transaction(() => {
            const find = this.db.prepare(`${BOOKING_SELECT} WHERE b.reference = ?`);
            const row = find.get(reference);
            if (!row) return { outcome: 'not_found' };

            const assigned = this.db
                .prepare('SELECT 1 AS ok FROM event_staff WHERE event_id = ? AND user_id = ?')
                .get(row.event_id, staffId);
            if (!assigned) return { outcome: 'not_assigned' };

            if (row.status === 'checked_in') return { outcome: 'already', booking: this.readBooking(row) };
            if (row.status !== 'paid') return { outcome: 'not_valid', status: row.status };

            const changed = this.db
                .prepare(
                    `UPDATE bookings SET status = 'checked_in', checked_in_at = ?, checked_in_by = ?
            WHERE reference = ? AND status = 'paid'`,
                )
                .run(now, staffId, reference);
            const latest = find.get(reference);
            if (changed.changes !== 1) {
                return latest.status === 'checked_in'
                    ? { outcome: 'already', booking: this.readBooking(latest) }
                    : { outcome: 'not_valid', status: latest.status };
            }
            return { outcome: 'ok', booking: this.readBooking(latest) };
        });
    }

    async createUser({ email, name, passwordHash, role }) {
        try {
            const result = this.db
                .prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
                .run(email, name, passwordHash, role);
            return { outcome: 'ok', user: { id: Number(result.lastInsertRowid), email, name, role } };
        } catch (error) {
            if (/UNIQUE constraint failed: users\.email/.test(error.message)) {
                return { outcome: 'email_taken' };
            }
            throw error;
        }
    }

    async findUserByEmail(email) {
        const row = this.db
            .prepare('SELECT id, email, name, role, password_hash FROM users WHERE email = ?')
            .get(email);
        if (!row) return null;
        return {
            id: row.id,
            email: row.email,
            name: row.name,
            role: row.role,
            passwordHash: row.password_hash,
        };
    }

    async getUser(id) {
        const row = this.db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(id);
        return row ? { id: row.id, email: row.email, name: row.name, role: row.role } : null;
    }
}

module.exports = { SqliteStore, SCHEMA_VERSION };