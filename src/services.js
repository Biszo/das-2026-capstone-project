'use strict';

const { createEvent } = require('./event');
const { searchEvents } = require('./search');
const { sortEvents } = require('./sort');
const { nextState, InvalidTransitionError } = require('./booking-state');
const { refundFor } = require('./refund-policy');

class ApiError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
    }
}

function toApiError(error) {
    if (error instanceof ApiError) return error;
    if (error instanceof InvalidTransitionError) {
        return new ApiError(409, error.code, error.message);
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

function validateAttendeeName(name) {
    if (typeof name !== 'string' || name.trim() === '') {
        throw new ApiError(400, 'VALIDATION', 'Attendee name must not be empty.');
    }
}

function validateQuantity(quantity) {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) {
        throw new ApiError(400, 'VALIDATION', 'Quantity must be a whole number from 1 to 10.');
    }
}

function validateTierName(tierName) {
    if (typeof tierName !== 'string' || tierName.trim() === '') {
        throw new ApiError(400, 'VALIDATION', 'Ticket tier name must be a non-empty string.');
    }
}

// AUTHENTICATION: is there a logged-in user at all?
function requireLogin(actor) {
    if (!actor) throw new ApiError(401, 'UNAUTHENTICATED', 'Please log in.');
    return actor;
}

// AUTHORIZATION, part 1: is this the right kind of account?
function requireRole(actor, role) {
    requireLogin(actor);
    if (actor.role !== role) {
        throw new ApiError(403, 'FORBIDDEN', `Only ${role}s can do this.`);
    }
    return actor;
}

// Mock payment: no real money moves. This test card number is always declined.
async function mockPayment({ cardNumber }) {
    if (cardNumber === '4000000000000002') {
        return { approved: false, reason: 'The card was declined.' };
    }
    return { approved: true };
}

// The outside world says "evt_1"; the database uses the plain number 1.
function parseEventId(eventId) {
    const match = /^evt_(\d+)$/.exec(String(eventId));
    if (!match) throw new ApiError(404, 'NOT_FOUND', `Event "${eventId}" was not found.`);
    return Number(match[1]);
}

function presentEvent(event) {
    return {
        id: `evt_${event.id}`,
        name: event.name,
        city: event.city,
        date: event.date,
        published: event.published,
        tiers: event.tiers.map((tier) => ({
            name: tier.name,
            priceKobo: tier.priceKobo,
            capacity: tier.capacity,
            seatsSold: tier.seatsSold,
            seatsAvailable: tier.capacity - tier.seatsSold,
        })),
    };
}

// The buyer's user id stays inside the server.
function presentBooking(booking) {
    const { userId, ...visible } = booking;
    return { ...visible, eventId: `evt_${booking.eventId}` };
}

function presentEntry(entry) {
    const { userId, ...visible } = entry;
    return { ...visible, eventId: `evt_${entry.eventId}` };
}

const DEFAULT_HOLD_MS = 10 * 60 * 1000;
const DEFAULT_OFFER_MS = 15 * 60 * 1000;

function createServices(store, options = {}) {
    const processPayment = options.processPayment || mockPayment;
    // The clock is passed in, so tests can move time by hand instead of waiting.
    const now = options.now || (() => Date.now());
    const holdMs = options.holdMs ?? DEFAULT_HOLD_MS;
    const offerMs = options.offerMs ?? DEFAULT_OFFER_MS;

    // Gives back the seats of unpaid bookings whose time has run out. The freed seats are then
    // offered to the waitlist, so an offer that runs out passes to the next person.
    const sweep = () => store.expireHolds(now(), offerMs);
    // Every request starts by doing that, so nobody ever sees seats that should be free.
    const fresh = (fn) => async (...args) => {
        await sweep();
        return fn(...args);
    };

    async function requireEvent(eventId) {
        const event = await store.getEvent(parseEventId(eventId));
        if (!event) throw new ApiError(404, 'NOT_FOUND', `Event "${eventId}" was not found.`);
        return event;
    }

    // AUTHORIZATION, part 2: does this event belong to this organizer?
    function requireOwner(actor, event) {
        if (event.organizerId !== actor.id) {
            throw new ApiError(403, 'FORBIDDEN', 'This event belongs to another organizer.');
        }
    }

    // Drafts are private: only the organizer who made one can see it.
    async function requireVisibleEvent(actor, eventId) {
        const event = await requireEvent(eventId);
        const isOwner = Boolean(actor) && event.organizerId === actor.id;
        if (!event.published && !isOwner) {
            throw new ApiError(404, 'NOT_FOUND', `Event "${eventId}" was not found.`);
        }
        return event;
    }

    // A booking can be seen by the person who made it. With ownerOnly false, the
    // organizer of the event can see it too. Anyone else is told it does not exist.
    async function findAccessibleBooking(actor, event, reference, { ownerOnly }) {
        const booking = await store.getBooking(event.id, reference);
        const isBuyer = Boolean(booking) && booking.userId === actor.id;
        const isHost =
            Boolean(booking) && !ownerOnly && actor.role === 'organizer' && event.organizerId === actor.id;
        if (!isBuyer && !isHost) {
            throw new ApiError(404, 'NOT_FOUND', `Booking "${reference}" was not found.`);
        }
        return booking;
    }

    async function createEventDraft(actor, input) {
        requireRole(actor, 'organizer');
        const body = input || {};
        const event = asValidation(() =>
            createEvent(body.name, body.tiers, { city: body.city ?? null, date: body.date ?? null }),
        );
        const id = await store.createEvent(event, actor.id);
        return presentEvent(await store.getEvent(id));
    }

    async function updateEvent(actor, eventId, input) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        const body = input || {};
        const pick = (key) => (body[key] === undefined ? event[key] : body[key]);
        // Reuse the same validation as creating an event.
        const checked = asValidation(() =>
            createEvent(pick('name'), event.tiers, { city: pick('city'), date: pick('date') }),
        );
        await store.updateEvent(event.id, {
            name: checked.name,
            city: checked.city,
            date: checked.date,
        });
        return presentEvent(await store.getEvent(event.id));
    }

    async function publishEvent(actor, eventId) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        await store.publishEvent(event.id);
        return presentEvent(await store.getEvent(event.id));
    }

    async function getEvent(actor, eventId) {
        return presentEvent(await requireVisibleEvent(actor, eventId));
    }

    async function listEvents(query = {}) {
        const published = (await store.listEvents()).filter((event) => event.published);
        const filters = {
            text: query.text,
            city: query.city,
            from: query.from,
            to: query.to,
            minPriceKobo: optionalNumber(query.minPriceKobo, 'minPriceKobo'),
            maxPriceKobo: optionalNumber(query.maxPriceKobo, 'maxPriceKobo'),
        };
        const found = asValidation(() => searchEvents(published, filters));
        const ordered = query.sort
            ? asValidation(() => sortEvents(found, query.sort, query.direction || 'asc'))
            : found;
        return ordered.map(presentEvent);
    }

    async function listMyEvents(actor) {
        requireRole(actor, 'organizer');
        return (await store.listEventsByOrganizer(actor.id)).map(presentEvent);
    }

    async function createBooking(actor, eventId, input) {
        requireRole(actor, 'attendee');
        const event = await requireVisibleEvent(actor, eventId);
        const body = input || {};
        validateAttendeeName(body.attendeeName);
        validateQuantity(body.quantity);
        validateTierName(body.tierName);

        const result = await store.createBooking({
            eventId: event.id,
            tierName: body.tierName,
            attendeeName: body.attendeeName.trim(),
            quantity: body.quantity,
            userId: actor.id,
            expiresAt: now() + holdMs,
        });
        if (result.outcome === 'no_tier') {
            throw new ApiError(404, 'NOT_FOUND', `Ticket tier "${body.tierName}" was not found.`);
        }
        if (result.outcome === 'sold_out') {
            throw new ApiError(
                409,
                'SOLD_OUT',
                `Only ${result.seatsAvailable} seat(s) remain in "${body.tierName}"; cannot book ${body.quantity}.`,
            );
        }
        return presentBooking({ ...result.booking, eventName: event.name });
    }

    async function getBooking(actor, eventId, reference) {
        requireLogin(actor);
        const event = await requireEvent(eventId);
        return presentBooking(await findAccessibleBooking(actor, event, reference, { ownerOnly: false }));
    }

    async function listMyBookings(actor) {
        requireRole(actor, 'attendee');
        return (await store.listBookingsForUser(actor.id)).map(presentBooking);
    }

    async function listEventBookings(actor, eventId) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        return (await store.listBookingsForEvent(event.id)).map(presentBooking);
    }

    async function payBooking(actor, eventId, reference, input) {
        requireLogin(actor);
        const event = await requireEvent(eventId);
        const booking = await findAccessibleBooking(actor, event, reference, { ownerOnly: true });
        if (booking.status === 'expired') {
            throw new ApiError(409, 'HOLD_EXPIRED', 'Your reservation ran out of time. Please start again.');
        }
        const cardNumber = (input || {}).cardNumber;
        if (typeof cardNumber !== 'string' || !/^\d{16}$/.test(cardNumber)) {
            throw new ApiError(400, 'VALIDATION', 'cardNumber must be 16 digits.');
        }

        // Refuse before taking any money if the booking cannot be paid.
        const target = nextState(booking.status, 'pay');

        const result = await processPayment({ amountKobo: booking.totalPriceKobo, cardNumber });
        if (!result.approved) throw new ApiError(402, 'PAYMENT_DECLINED', result.reason);

        // Only mark it paid if it is STILL in the state we checked: it may have
        // been cancelled while we waited for the payment.
        const change = await store.changeBookingStatus(reference, booking.status, target);
        if (!change.changed) {
            throw new ApiError(409, 'INVALID_TRANSITION', 'The booking changed while the payment was being processed.');
        }
        return presentBooking(await store.getBooking(event.id, reference));
    }

    // What would cancelling give back? Changes nothing: the website shows this before asking
    // the person to confirm.
    async function quoteCancellation(actor, eventId, reference) {
        requireLogin(actor);
        const event = await requireEvent(eventId);
        const booking = await findAccessibleBooking(actor, event, reference, { ownerOnly: true });
        nextState(booking.status, 'cancel'); // refuses bookings that cannot be cancelled at all
        if (booking.status === 'pending') {
            return { allowed: true, percent: 0, refundKobo: 0, paid: false };
        }
        const quote = refundFor({
            totalPriceKobo: booking.totalPriceKobo,
            eventDate: event.date,
            now: now(),
        });
        return { ...quote, paid: true };
    }

    async function cancelBooking(actor, eventId, reference) {
        requireLogin(actor);
        const event = await requireEvent(eventId);
        const booking = await findAccessibleBooking(actor, event, reference, { ownerOnly: true });
        const target = nextState(booking.status, 'cancel');

        let refundKobo = null;
        if (booking.status === 'paid') {
            const quote = refundFor({
                totalPriceKobo: booking.totalPriceKobo,
                eventDate: event.date,
                now: now(),
            });
            if (!quote.allowed) {
                throw new ApiError(
                    409,
                    'CANCELLATION_CLOSED',
                    'This event has already started, so the booking can no longer be cancelled.',
                );
            }
            refundKobo = quote.refundKobo;
        }

        // The status change, the refund amount, the seats and the offer to the next person on
        // the waitlist all happen in one step, and only if the booking is STILL in the state we
        // checked. A second cancel finds nothing to do.
        const change = await store.changeBookingStatus(reference, booking.status, target, {
            releaseSeats: true,
            refundKobo,
            offer: { now: now(), offerMs },
        });
        if (!change.changed) {
            throw new ApiError(409, 'INVALID_TRANSITION', 'The booking changed before it could be cancelled.');
        }
        return {
            booking: presentBooking(await store.getBooking(event.id, reference)),
            seatsReleased: change.seatsReleased,
            refundKobo: refundKobo ?? 0,
        };
    }

    async function joinWaitlist(actor, eventId, input) {
        requireRole(actor, 'attendee');
        const event = await requireVisibleEvent(actor, eventId);
        const body = input || {};
        validateTierName(body.tierName);
        validateQuantity(body.quantity);
        const attendeeName = body.attendeeName === undefined ? actor.name : body.attendeeName;
        validateAttendeeName(attendeeName);

        const result = await store.joinWaitlist({
            eventId: event.id,
            tierName: body.tierName,
            userId: actor.id,
            attendeeName: attendeeName.trim(),
            quantity: body.quantity,
            now: now(),
        });
        if (result.outcome === 'no_tier') {
            throw new ApiError(404, 'NOT_FOUND', `Ticket tier "${body.tierName}" was not found.`);
        }
        if (result.outcome === 'not_sold_out') {
            throw new ApiError(
                409,
                'NOT_SOLD_OUT',
                `"${body.tierName}" still has ${result.seatsAvailable} seat(s) available, so you can book it directly.`,
            );
        }
        if (result.outcome === 'already_waiting') {
            throw new ApiError(409, 'ALREADY_WAITING', 'You are already on the waitlist for this ticket type.');
        }
        return presentEntry(result.entry);
    }

    async function leaveWaitlist(actor, entryId) {
        requireRole(actor, 'attendee');
        if (!/^\d+$/.test(String(entryId))) {
            throw new ApiError(404, 'NOT_FOUND', 'That waitlist place was not found.');
        }
        const result = await store.leaveWaitlist(actor.id, Number(entryId));
        if (result.outcome === 'not_found') {
            throw new ApiError(404, 'NOT_FOUND', 'That waitlist place was not found.');
        }
        if (result.outcome === 'not_waiting') {
            throw new ApiError(
                409,
                'NOT_WAITING',
                result.status === 'offered'
                    ? 'You have been offered seats. Cancel the reservation to decline them.'
                    : `This waitlist place is already ${result.status}.`,
            );
        }
        return presentEntry(result.entry);
    }

    async function listMyWaitlist(actor) {
        requireRole(actor, 'attendee');
        return (await store.listWaitlistForUser(actor.id)).map(presentEntry);
    }

    return {
        createEvent: guarded(fresh(createEventDraft)),
        updateEvent: guarded(fresh(updateEvent)),
        publishEvent: guarded(fresh(publishEvent)),
        getEvent: guarded(fresh(getEvent)),
        listEvents: guarded(fresh(listEvents)),
        listMyEvents: guarded(fresh(listMyEvents)),
        createBooking: guarded(fresh(createBooking)),
        getBooking: guarded(fresh(getBooking)),
        listMyBookings: guarded(fresh(listMyBookings)),
        listEventBookings: guarded(fresh(listEventBookings)),
        payBooking: guarded(fresh(payBooking)),
        quoteCancellation: guarded(fresh(quoteCancellation)),
        cancelBooking: guarded(fresh(cancelBooking)),
        joinWaitlist: guarded(fresh(joinWaitlist)),
        leaveWaitlist: guarded(fresh(leaveWaitlist)),
        listMyWaitlist: guarded(fresh(listMyWaitlist)),
        // Used by the scheduled job. Returns how many bookings expired.
        expireHolds: guarded(sweep),
    };
}

module.exports = { createServices, ApiError, toApiError, guarded };