'use strict';

const { hashPassword } = require('./auth');
const { createTicketCode, verifyTicketCode } = require('./tickets');
const {
    ApiError,
    guarded,
    requireLogin,
    requireRole,
    parseEventId,
    presentEvent,
    presentBooking,
} = require('./services');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

const NOT_VALID_REASON = {
    pending: 'This booking has not been paid.',
    cancelled: 'This booking was cancelled, so the ticket is no longer valid.',
    expired: 'This reservation expired and was never paid.',
};

function createCheckin(store, options = {}) {
    const { secret } = options;
    if (typeof secret !== 'string' || secret === '') {
        throw new TypeError('createCheckin needs the signing secret.');
    }
    const now = options.now || (() => Date.now());

    async function requireEvent(eventId) {
        const event = await store.getEvent(parseEventId(eventId));
        if (!event) throw new ApiError(404, 'NOT_FOUND', `Event "${eventId}" was not found.`);
        return event;
    }

    function requireOwner(actor, event) {
        if (event.organizerId !== actor.id) {
            throw new ApiError(403, 'FORBIDDEN', 'This event belongs to another organizer.');
        }
    }

    // The ticket for a paid booking. Only the person who bought it can ask for it.
    async function getTicket(actor, eventId, reference) {
        requireLogin(actor);
        const event = await requireEvent(eventId);
        const booking = await store.getBooking(event.id, reference);
        if (!booking || booking.userId !== actor.id) {
            throw new ApiError(404, 'NOT_FOUND', `Booking "${reference}" was not found.`);
        }
        if (booking.status !== 'paid' && booking.status !== 'checked_in') {
            throw new ApiError(409, 'NOT_PAID', 'Only a paid booking has a ticket.');
        }
        return { ...presentBooking(booking), code: createTicketCode(booking.reference, secret) };
    }

    async function addStaff(actor, eventId, input) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        const body = input || {};
        if (typeof body.email !== 'string' || !EMAIL_PATTERN.test(body.email.trim())) {
            throw new ApiError(400, 'VALIDATION', 'Enter a valid email address.');
        }

        // A name and password are only needed when the staff member has no account yet.
        let name = null;
        let passwordHash = null;
        if (body.password !== undefined) {
            if (typeof body.name !== 'string' || body.name.trim() === '') {
                throw new ApiError(400, 'VALIDATION', 'Enter the staff member\'s name.');
            }
            if (
                typeof body.password !== 'string' ||
                body.password.length < MIN_PASSWORD_LENGTH ||
                body.password.length > MAX_PASSWORD_LENGTH
            ) {
                throw new ApiError(
                    400,
                    'VALIDATION',
                    `Password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`,
                );
            }
            name = body.name.trim();
            passwordHash = await hashPassword(body.password);
        }

        const result = await store.addStaff({
            eventId: event.id,
            email: body.email.trim().toLowerCase(),
            name,
            passwordHash,
        });
        if (result.outcome === 'account_needed') {
            throw new ApiError(
                400,
                'VALIDATION',
                'That person has no staff account yet. Give a name and a password to create one.',
            );
        }
        if (result.outcome === 'not_staff') {
            throw new ApiError(409, 'EMAIL_TAKEN', 'That email belongs to an account that is not a staff account.');
        }
        return { ...result.staff, created: result.created };
    }

    async function listStaff(actor, eventId) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        return store.listStaff(event.id);
    }

    async function removeStaff(actor, eventId, staffId) {
        requireRole(actor, 'organizer');
        const event = await requireEvent(eventId);
        requireOwner(actor, event);
        if (!/^\d+$/.test(String(staffId))) {
            throw new ApiError(404, 'NOT_FOUND', 'That staff member was not found.');
        }
        const removed = await store.removeStaff(event.id, Number(staffId));
        if (!removed) throw new ApiError(404, 'NOT_FOUND', 'That staff member was not found.');
        return { removed: true };
    }

    async function listMyAssignments(actor) {
        requireRole(actor, 'staff');
        return (await store.listEventsForStaff(actor.id)).map(presentEvent);
    }

    // The door: a staff member sends the code from a ticket. The signature is checked first,
    // then the staff member's assignment, then the booking is marked as used, atomically.
    async function checkIn(actor, input) {
        requireRole(actor, 'staff');
        const reference = verifyTicketCode((input || {}).code, secret);
        if (!reference) {
            throw new ApiError(400, 'INVALID_TICKET', 'This code is not a genuine ticket.');
        }

        const result = await store.checkIn({ reference, staffId: actor.id, now: now() });
        if (result.outcome === 'not_found') {
            throw new ApiError(404, 'NOT_FOUND', 'No booking matches this ticket.');
        }
        if (result.outcome === 'not_assigned') {
            throw new ApiError(403, 'NOT_ASSIGNED', 'This ticket is for an event you are not assigned to.');
        }
        if (result.outcome === 'already') {
            const when = new Date(result.booking.checkedInAt).toISOString();
            throw new ApiError(409, 'ALREADY_CHECKED_IN', `This ticket was already scanned at ${when}.`);
        }
        if (result.outcome === 'not_valid') {
            throw new ApiError(
                409,
                'TICKET_NOT_VALID',
                NOT_VALID_REASON[result.status] || `This booking is ${result.status}.`,
            );
        }
        return { checkedIn: true, ...presentBooking(result.booking) };
    }

    return {
        getTicket: guarded(getTicket),
        addStaff: guarded(addStaff),
        listStaff: guarded(listStaff),
        removeStaff: guarded(removeStaff),
        listMyAssignments: guarded(listMyAssignments),
        checkIn: guarded(checkIn),
    };
}

module.exports = { createCheckin };