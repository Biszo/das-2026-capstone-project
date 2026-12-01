'use strict';

const { DatabaseSync } = require('node:sqlite');

const BUYERS = 50;

// One tier with capacity 1: exactly one ticket is left.
function freshDatabase() {
    const db = new DatabaseSync(':memory:');
    db.exec(
        'CREATE TABLE tiers (id INTEGER PRIMARY KEY, capacity INTEGER NOT NULL, seats_sold INTEGER NOT NULL)',
    );
    db.prepare('INSERT INTO tiers (id, capacity, seats_sold) VALUES (1, 1, 0)').run();
    return db;
}

// THE BUG: look first, write later. The "await" stands for any real pause between
// the two steps (a network call, a payment check). While one buyer waits, the
// others run, so they all look before anybody writes.
async function buyNaive(db, tierId, quantity) {
    const tier = db.prepare('SELECT capacity, seats_sold FROM tiers WHERE id = ?').get(tierId);
    await Promise.resolve();
    if (tier.capacity - tier.seats_sold < quantity) return false;
    db.prepare('UPDATE tiers SET seats_sold = ? WHERE id = ?').run(tier.seats_sold + quantity, tierId);
    return true;
}

// THE FIX: check and write in ONE statement. The database only adds the seats
// if there is still room, so two buyers can never both get the last one.
async function buyAtomic(db, tierId, quantity) {
    await Promise.resolve(); // the same pause as above: it no longer matters
    const result = db
        .prepare(
            'UPDATE tiers SET seats_sold = seats_sold + ? WHERE id = ? AND seats_sold + ? <= capacity',
        )
        .run(quantity, tierId, quantity);
    return result.changes === 1;
}

async function run(label, buyer) {
    const db = freshDatabase();
    const results = await Promise.all(Array.from({ length: BUYERS }, () => buyer(db, 1, 1)));
    const succeeded = results.filter(Boolean).length;
    const row = db.prepare('SELECT capacity, seats_sold FROM tiers WHERE id = 1').get();
    console.log(
        `${label}: ${succeeded} of ${BUYERS} buyers got the last ticket ` +
        `(capacity ${row.capacity}, seats_sold in the database ${row.seats_sold})`,
    );
    return succeeded;
}

async function main() {
    console.log(`${BUYERS} people press Buy at the same moment. One ticket is left.\n`);
    await run('Naive  (look, then write)', buyNaive);
    await run('Atomic (one UPDATE)      ', buyAtomic);
}

main();