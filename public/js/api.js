// All data access for the website lives in this one file.
// It talks to the real API with fetch. Nothing else in the website knows about URLs or tokens.

export class ApiError extends Error {
    constructor(code, message, status = 0) {
        super(message);
        this.name = 'ApiError';
        this.code = code;
        this.status = status;
    }
}

// The login token is kept in sessionStorage: it is forgotten when the tab is closed.
// Storage can be blocked by browser settings, so every use is wrapped in try/catch.
const SESSION_KEY = 'ticketing-session';

function readSession() {
    try {
        return JSON.parse(sessionStorage.getItem(SESSION_KEY)) || null;
    } catch {
        return null;
    }
}

function announceSessionChange() {
    window.dispatchEvent(new Event('session-changed'));
}

function saveSession(session) {
    try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {
        // Without storage the person simply stays logged out after a reload.
    }
    announceSessionChange();
}

function clearSession() {
    try {
        sessionStorage.removeItem(SESSION_KEY);
    } catch {
        // Nothing to do.
    }
    announceSessionChange();
}

export function currentUser() {
    const session = readSession();
    return session ? session.user : null;
}

export function logout() {
    clearSession();
}

async function request(method, path, { body, query } = {}) {
    const session = readSession();
    const headers = {};
    if (session) headers.Authorization = `Bearer ${session.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
        if (value !== undefined && value !== '') params.set(key, value);
    }
    const queryText = params.toString();

    let response;
    try {
        response = await fetch(queryText ? `${path}?${queryText}` : path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch {
        throw new ApiError('NETWORK', 'Could not reach the server. Check your connection and try again.');
    }

    let data = null;
    try {
        data = await response.json();
    } catch {
        // The reply had no JSON body.
    }

    if (!response.ok) {
        const problem = data && data.error ? data.error : {};
        // A token that the server no longer accepts means the login has ended.
        if (response.status === 401 && session) clearSession();
        throw new ApiError(
            problem.code || 'ERROR',
            problem.message || 'Something went wrong. Please try again.',
            response.status,
        );
    }
    return data;
}

// If a token was saved earlier, ask the server whether it is still good.
export async function restoreSession() {
    const session = readSession();
    if (!session) return;
    try {
        const user = await request('GET', '/me');
        saveSession({ token: session.token, user });
    } catch {
        // A 401 has already cleared the session. A network error leaves it for later.
    }
}

export async function signup({ email, name, password, role }) {
    const session = await request('POST', '/signup', { body: { email, name, password, role } });
    saveSession(session);
    return session.user;
}

export async function login({ email, password }) {
    const session = await request('POST', '/login', { body: { email, password } });
    saveSession(session);
    return session.user;
}

export const listEvents = (query = {}) => request('GET', '/events', { query });
export const getEvent = (eventId) => request('GET', `/events/${eventId}`);

// The server does not expire unpaid reservations yet (that arrives in Build 8), so for
// now the 10 minute countdown is kept by the browser. Open the site with ?hold=15 to test.
const holdSeconds = Number(new URLSearchParams(location.search).get('hold')) || 600;
const holdKey = (reference) => `hold-${reference}`;

export async function createBooking(eventId, details) {
    const booking = await request('POST', `/events/${eventId}/bookings`, { body: details });
    try {
        sessionStorage.setItem(holdKey(booking.reference), String(Date.now() + holdSeconds * 1000));
    } catch {
        // Without storage the checkout page simply shows no clock.
    }
    return booking;
}

export function holdDeadline(reference) {
    try {
        const value = Number(sessionStorage.getItem(holdKey(reference)));
        return value > 0 ? value : null;
    } catch {
        return null;
    }
}

export const getBooking = (eventId, reference) =>
    request('GET', `/events/${eventId}/bookings/${reference}`);
export const payBooking = (eventId, reference, card) =>
    request('POST', `/events/${eventId}/bookings/${reference}/pay`, { body: card });
export const cancelBooking = (eventId, reference) =>
    request('POST', `/events/${eventId}/bookings/${reference}/cancel`);
export const listMyBookings = () => request('GET', '/me/bookings');
export const listMyEvents = () => request('GET', '/me/events');
export const createEvent = (details) => request('POST', '/events', { body: details });
export const updateEvent = (eventId, changes) =>
    request('PATCH', `/events/${eventId}`, { body: changes });
export const publishEvent = (eventId) => request('POST', `/events/${eventId}/publish`);
export const listEventBookings = (eventId) => request('GET', `/events/${eventId}/bookings`);