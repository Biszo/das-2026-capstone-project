// All data access for the website lives in this one file.
// For now it uses fake data kept in the browser. In Build 7 only the inside of
// these functions changes: they will call the real API with fetch.

export class ApiError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ApiError';
        this.code = code;
    }
}

// A reservation is held for 10 minutes. For testing, open the site with ?hold=15
// to make the hold 15 seconds long.
const holdSeconds =
    typeof location === 'undefined'
        ? 600
        : Number(new URLSearchParams(location.search).get('hold')) || 600;
const HOLD_MS = holdSeconds * 1000;
const DECLINED_CARD = '4000000000000002';

const events = [
    {
        id: 'evt_1',
        name: 'Lagos Live',
        city: 'Lagos',
        date: '2026-12-20',
        tiers: [
            { name: 'General', priceKobo: 500000, capacity: 100, seatsSold: 40 },
            { name: 'VIP', priceKobo: 1500000, capacity: 10, seatsSold: 10 },
        ],
    },
    {
        id: 'evt_2',
        name: 'Akure Tech Summit',
        city: 'Akure',
        date: '2026-12-05',
        tiers: [
            { name: 'General', priceKobo: 200000, capacity: 50, seatsSold: 12 },
            { name: 'Workshop pass', priceKobo: 900000, capacity: 10, seatsSold: 3 },
        ],
    },
    {
        id: 'evt_3',
        name: 'Abuja Food Fair',
        city: 'Abuja',
        date: '2027-01-15',
        tiers: [{ name: 'Entry', priceKobo: 100000, capacity: 200, seatsSold: 150 }],
    },
    {
        id: 'evt_4',
        name: 'Ibadan Jazz Night',
        city: 'Ibadan',
        date: '2026-12-12',
        tiers: [{ name: 'Standard', priceKobo: 300000, capacity: 30, seatsSold: 30 }],
    },
];

const bookings = new Map();
let nextBookingNumber = 1;

const wait = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
const copy = (value) => structuredClone(value);

const lowestPrice = (event) => Math.min(...event.tiers.map((tier) => tier.priceKobo));
const seatsLeft = (event) =>
    event.tiers.reduce((total, tier) => total + (tier.capacity - tier.seatsSold), 0);

function present(event) {
    return {
        ...event,
        tiers: event.tiers.map((tier) => ({
            ...tier,
            seatsAvailable: tier.capacity - tier.seatsSold,
        })),
    };
}

function findEvent(eventId) {
    const event = events.find((candidate) => candidate.id === eventId);
    if (!event) throw new ApiError('NOT_FOUND', 'That event was not found.');
    return event;
}

function findBooking(reference) {
    const booking = bookings.get(reference);
    if (!booking) throw new ApiError('NOT_FOUND', 'That booking was not found.');
    return booking;
}

function releaseSeats(booking) {
    const tier = findEvent(booking.eventId).tiers.find((t) => t.name === booking.tierName);
    tier.seatsSold -= booking.quantity;
}

// Unpaid reservations whose time has run out give their seats back.
function expireOldHolds() {
    for (const booking of bookings.values()) {
        if (booking.status === 'pending' && Date.now() > booking.expiresAt) {
            booking.status = 'expired';
            releaseSeats(booking);
        }
    }
}

const SORT_KEYS = {
    date: (event) => Date.parse(event.date),
    price: lowestPrice,
    availability: seatsLeft,
};

function sortEvents(list, key, direction) {
    if (!Object.hasOwn(SORT_KEYS, key)) return list;
    const sign = direction === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => sign * (SORT_KEYS[key](a) - SORT_KEYS[key](b)));
}

export async function listEvents(query = {}) {
    await wait();
    expireOldHolds();
    const text = (query.text || '').trim().toLowerCase();
    const city = (query.city || '').trim().toLowerCase();
    const maxPriceKobo = Number(query.maxPriceKobo) || Infinity;

    const found = events.filter((event) => {
        if (text && !`${event.name} ${event.city}`.toLowerCase().includes(text)) return false;
        if (city && event.city.toLowerCase() !== city) return false;
        return lowestPrice(event) <= maxPriceKobo;
    });
    return copy(sortEvents(found, query.sort, query.direction).map(present));
}

export async function getEvent(eventId) {
    await wait();
    expireOldHolds();
    return copy(present(findEvent(eventId)));
}

export async function createBooking(eventId, { tierName, attendeeName, quantity }) {
    await wait();
    expireOldHolds();
    const event = findEvent(eventId);
    const tier = event.tiers.find((candidate) => candidate.name === tierName);
    if (!tier) throw new ApiError('NOT_FOUND', 'That ticket type was not found.');
    if (typeof attendeeName !== 'string' || attendeeName.trim() === '') {
        throw new ApiError('VALIDATION', 'Please enter your name.');
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
        throw new ApiError('VALIDATION', 'Choose between 1 and 10 tickets.');
    }
    const left = tier.capacity - tier.seatsSold;
    if (quantity > left) {
        throw new ApiError(
            'SOLD_OUT',
            left === 0 ? `${tier.name} is sold out.` : `Only ${left} ticket(s) left in ${tier.name}.`,
        );
    }

    tier.seatsSold += quantity;
    const reference = `TKT-${String(nextBookingNumber).padStart(6, '0')}`;
    nextBookingNumber += 1;
    const booking = {
        reference,
        eventId,
        tierName,
        attendeeName: attendeeName.trim(),
        quantity,
        totalPriceKobo: tier.priceKobo * quantity,
        status: 'pending',
        expiresAt: Date.now() + HOLD_MS,
    };
    bookings.set(reference, booking);
    return copy(booking);
}

export async function getBooking(reference) {
    await wait();
    expireOldHolds();
    const booking = findBooking(reference);
    return copy({ ...booking, eventName: findEvent(booking.eventId).name });
}

export async function payBooking(reference, { cardNumber } = {}) {
    await wait(600);
    expireOldHolds();
    const booking = findBooking(reference);
    if (booking.status === 'expired') {
        throw new ApiError('HOLD_EXPIRED', 'Your reservation ran out of time. Please start again.');
    }
    if (booking.status !== 'pending') {
        throw new ApiError('INVALID_STATE', `This booking is already ${booking.status}.`);
    }
    if (typeof cardNumber !== 'string' || !/^\d{16}$/.test(cardNumber)) {
        throw new ApiError('VALIDATION', 'The card number must be 16 digits.');
    }
    if (cardNumber === DECLINED_CARD) {
        throw new ApiError('PAYMENT_DECLINED', 'The card was declined. Try another card.');
    }
    booking.status = 'paid';
    return copy(booking);
}

export async function cancelBooking(reference) {
    await wait();
    expireOldHolds();
    const booking = findBooking(reference);
    if (booking.status !== 'pending') {
        throw new ApiError('INVALID_STATE', `A ${booking.status} booking cannot be cancelled.`);
    }
    booking.status = 'cancelled';
    releaseSeats(booking);
    return copy(booking);
}