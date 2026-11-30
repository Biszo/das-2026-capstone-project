'use strict';

const { createEvent } = require('./event');
const { TicketingSystem, TicketingError } = require('./booking-system');
const { searchEvents } = require('./search');
const { sortEvents } = require('./sort');
const { nextState, InvalidTransitionError } = require('./booking-state');

class ApiError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
    }
}

const STATUS_BY_CODE = {
    VALIDATION: 400,
    NOT_FOUND: 404,
    SOLD_OUT: 409,
    NOT_SOLD_OUT: 409,
    ALREADY_CANCELLED: 409,
    INVALID_TRANSITION: 409,
};

function toApiError(error) {
    if (error instanceof ApiError) return error;
    if (error instanceof TicketingError || error instanceof InvalidTransitionError) {
        return new ApiError(STATUS_BY_CODE[error.code] || 400, error.code, error.message);
    }
    return new ApiError(500, 'INTERNAL', 'Something went wrong.');
}

// Wraps a service function so every failure leaves as an ApiError.
function guarded(fn) {
    return async (...args) => {
        try {
            return await fn(...args);
        } catch (error) {
            const apiError = toApiError(error);
            if (apiError.status === 500) console.error(error);
            throw apiError;
        }
    };
}

// createEvent and the search/sort helpers report bad input with a TypeError.
function asValidation(fn) {
    try {
        return fn();
    } catch (error) {
        if (error instanceof TypeError) throw new ApiError(400, 'VALIDATION', error.message);
        throw error;
    }
}

function optionalNumber(value, label) {
    if (value === undefined) return undefined;
    const number = Number(value);
    if (value === '' || !Number.isFinite(number)) {
        throw new ApiError(400, 'VALIDATION', `${label} must be a number.`);
    }
    return number;
}

// Mock payment: no real money moves. This test card number is always declined.
async function mockPayment({ cardNumber }) {
    if (cardNumber === '4000000000000002') {
        return { approved: false, reason: 'The card was declined.' };
    }
    return { approved: true };
}

function createServices(store, options = {}) {
    const processPayment = options.processPayment || mockPayment;

    async function requireEvent(eventId) {
        const record = await store.getEventRecord(eventId);
        if (!record) throw new ApiError(404, 'NOT_FOUND', `Event "${eventId}" was not found.`);
        return record;
    }

    function findBooking(record, reference) {
        const booking = record.ticketing.getBooking(reference);
        if (!booking) throw new ApiError(404, 'NOT_FOUND', `Booking "${reference}" was not found.`);
        return booking;
    }

    function presentEvent(record) {
        return {
            id: record.id,
            name: record.event.name,
            city: record.event.city,
            date: record.event.date,
            published: record.published,
            tiers: record.event.tiers.map((tier) => ({
                name: tier.name,
                priceKobo: tier.priceKobo,
                capacity: tier.capacity,
                seatsSold: tier.seatsSold,
                seatsAvailable: tier.capacity - tier.seatsSold,
            })),
        };
    }

    function presentBooking(record, booking) {
        return {
            reference: booking.reference,
            eventId: record.id,
            attendeeName: booking.attendeeName,
            tierName: booking.tierName,
            quantity: booking.quantity,
            totalPriceKobo: booking.totalPriceKobo,
            status: record.bookingStates.get(booking.reference),
        };
    }

    async function createEventDraft(input) {
        const body = input || {};
        const event = asValidation(() =>
            createEvent(body.name, body.tiers, { city: body.city ?? null, date: body.date ?? null }),
        );
        const record = await store.createEventRecord({
            event,
            ticketing: new TicketingSystem(event),
            published: false,
            bookingStates: new Map(),
        });
        return presentEvent(record);
    }

    async function publishEvent(eventId) {
        const record = await requireEvent(eventId);
        record.published = true;
        return presentEvent(record);
    }

    async function getEvent(eventId) {
        return presentEvent(await requireEvent(eventId));
    }

    async function listEvents(query = {}) {
        const records = (await store.listEventRecords()).filter((record) => record.published);
        // search and sort return the same event objects, so a Map finds the record again.
        const recordByEvent = new Map(records.map((record) => [record.event, record]));

        const filters = {
            text: query.text,
            city: query.city,
            from: query.from,
            to: query.to,
            minPriceKobo: optionalNumber(query.minPriceKobo, 'minPriceKobo'),
            maxPriceKobo: optionalNumber(query.maxPriceKobo, 'maxPriceKobo'),
        };
        const found = asValidation(() => searchEvents(records.map((r) => r.event), filters));
        const ordered = query.sort
            ? asValidation(() => sortEvents(found, query.sort, query.direction || 'asc'))
            : found;
        return ordered.map((event) => presentEvent(recordByEvent.get(event)));
    }

    async function createBooking(eventId, input) {
        const record = await requireEvent(eventId);
        if (!record.published) {
            throw new ApiError(409, 'NOT_PUBLISHED', 'This event is not published yet.');
        }
        const body = input || {};
        const booking = record.ticketing.book(body.attendeeName, body.tierName, body.quantity);
        record.bookingStates.set(booking.reference, 'pending');
        return presentBooking(record, booking);
    }

    async function getBooking(eventId, reference) {
        const record = await requireEvent(eventId);
        return presentBooking(record, findBooking(record, reference));
    }

    async function payBooking(eventId, reference, input) {
        const record = await requireEvent(eventId);
        const booking = findBooking(record, reference);
        const cardNumber = (input || {}).cardNumber;
        if (typeof cardNumber !== 'string' || !/^\d{16}$/.test(cardNumber)) {
            throw new ApiError(400, 'VALIDATION', 'cardNumber must be 16 digits.');
        }

        // Refuse before taking any money if the booking cannot be paid.
        nextState(record.bookingStates.get(reference), 'pay');

        const result = await processPayment({ amountKobo: booking.totalPriceKobo, cardNumber });
        if (!result.approved) throw new ApiError(402, 'PAYMENT_DECLINED', result.reason);

        // Check again: the state may have changed while we waited for the payment.
        record.bookingStates.set(reference, nextState(record.bookingStates.get(reference), 'pay'));
        return presentBooking(record, booking);
    }

    async function cancelBooking(eventId, reference) {
        const record = await requireEvent(eventId);
        const booking = findBooking(record, reference);
        const state = record.bookingStates.get(reference);
        if (state === 'paid') {
            throw new ApiError(
                409,
                'REFUND_REQUIRED',
                'Paid bookings can only be cancelled once refunds exist (Build 8).',
            );
        }
        nextState(state, 'cancel');
        const result = record.ticketing.cancel(reference);
        record.bookingStates.set(reference, 'cancelled');
        return { booking: presentBooking(record, booking), seatsReleased: result.seatsReleased };
    }

    return {
        createEvent: guarded(createEventDraft),
        publishEvent: guarded(publishEvent),
        getEvent: guarded(getEvent),
        listEvents: guarded(listEvents),
        createBooking: guarded(createBooking),
        getBooking: guarded(getBooking),
        payBooking: guarded(payBooking),
        cancelBooking: guarded(cancelBooking),
    };
}

module.exports = { createServices, ApiError, toApiError };