'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Bump this whenever migrate() gets a new step. Tests read it from here.
const SCHEMA_VERSION = 4;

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
         b.expires_at, b.refund_kobo
    FROM bookings b
    JOIN tiers t ON t.id = b.tier_id
    JOIN events e ON e.id = b.event_id
`;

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

    // Reserve the seats AND record the booking as one unit.
    async createBooking({ eventId, tierName, attendeeName, quantity, userId = null, expiresAt = null }) {
        return this.transaction(() => {
            const tier = this.db
                .prepare('SELECT id, price_kobo FROM tiers WHERE event_id = ? AND name = ?')
                .get(eventId, tierName);
            if (!tier) return { outcome: 'no_tier' };

            // THE FIX FOR OVERSELLING: check and reserve in ONE statement.
            const reserved = this.db
                .prepare(
                    'UPDATE tiers SET seats_sold = seats_sold + ? WHERE id = ? AND seats_sold + ? <= capacity',
                )
                .run(quantity, tier.id, quantity);
            if (reserved.changes !== 1) {
                const row = this.db
                    .prepare('SELECT capacity - seats_sold AS remaining FROM tiers WHERE id = ?')
                    .get(tier.id);
                return { outcome: 'sold_out', seatsAvailable: row.remaining };
            }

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
                outcome: 'ok',
                booking: {
                    reference,
                    eventId,
                    tierName,
                    attendeeName,
                    quantity,
                    totalPriceKobo,
                    status: 'pending',
                    userId,
                    expiresAt,
                    refundKobo: null,
                },
            };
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

    // Compare-and-swap: the change only happens if the booking is STILL in `from`, so a
    // second attempt finds nothing to do and the seats can never be released twice.
    // refundKobo, when given, is recorded in the same step.
    async changeBookingStatus(reference, from, to, { releaseSeats = false, refundKobo = null } = {}) {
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
            if (releaseSeats) {
                this.db
                    .prepare('UPDATE tiers SET seats_sold = seats_sold - ? WHERE id = ?')
                    .run(booking.quantity, booking.tier_id);
            }
            return { changed: true, seatsReleased: releaseSeats ? booking.quantity : 0 };
        });
    }

    // Gives back the seats of every unpaid booking whose time has run out (at or before `now`).
    // A booking is only expired if it is STILL pending, and its seats are released in the same
    // transaction, so the seats of one booking can never be released twice.
    async expireHolds(now) {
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
            let expired = 0;
            for (const booking of due) {
                if (markExpired.run(booking.reference).changes === 1) {
                    release.run(booking.quantity, booking.tier_id);
                    expired += 1;
                }
            }
            return expired;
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