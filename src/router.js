'use strict';

const { ApiError, toApiError } = require('./services');

const MAX_BODY_BYTES = 100 * 1024;
const BODY_METHODS = new Set(['POST', 'PATCH']);

function sendJson(res, status, body) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;

        req.on('data', (chunk) => {
            if (tooLarge) return;
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                return reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.'));
            }
            if (size === 0) return resolve({});
            try {
                return resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                return reject(new ApiError(400, 'BAD_JSON', 'The request body must be valid JSON.'));
            }
        });
        req.on('error', reject);
    });
}

// A route is: method + path pattern + what to call + the success status.
// With { auth: true } the route needs a logged-in user before anything else happens.
function route(method, pattern, handler, status = 200, { auth = false } = {}) {
    const regex = new RegExp(`^${pattern.replace(/:[A-Za-z]+/g, '([^/]+)')}$`);
    return { method, regex, handler, status, auth };
}

const ROUTES = [
    route('POST', '/signup', (api, p, c) => api.signup(c.body), 201),
    route('POST', '/login', (api, p, c) => api.login(c.body)),
    route('GET', '/me', (api, p, c) => c.actor, 200, { auth: true }),
    route('GET', '/me/bookings', (api, p, c) => api.listMyBookings(c.actor)),
    route('GET', '/me/events', (api, p, c) => api.listMyEvents(c.actor)),
    route('GET', '/me/waitlist', (api, p, c) => api.listMyWaitlist(c.actor)),
    route('GET', '/me/assignments', (api, p, c) => api.listMyAssignments(c.actor)),
    route('POST', '/checkin', (api, p, c) => api.checkIn(c.actor, c.body)),
    route('GET', '/events', (api, p, c) => api.listEvents(c.query)),
    route('POST', '/events', (api, p, c) => api.createEvent(c.actor, c.body), 201),
    route('GET', '/events/:eventId', (api, [eventId], c) => api.getEvent(c.actor, eventId)),
    route('PATCH', '/events/:eventId', (api, [eventId], c) =>
        api.updateEvent(c.actor, eventId, c.body)),
    route('POST', '/events/:eventId/publish', (api, [eventId], c) =>
        api.publishEvent(c.actor, eventId)),
    route('GET', '/events/:eventId/staff', (api, [eventId], c) => api.listStaff(c.actor, eventId)),
    route('POST', '/events/:eventId/staff', (api, [eventId], c) =>
        api.addStaff(c.actor, eventId, c.body), 201),
    route('DELETE', '/events/:eventId/staff/:staffId', (api, [eventId, staffId], c) =>
        api.removeStaff(c.actor, eventId, staffId)),
    route('GET', '/events/:eventId/bookings', (api, [eventId], c) =>
        api.listEventBookings(c.actor, eventId)),
    route('POST', '/events/:eventId/bookings', (api, [eventId], c) =>
        api.createBooking(c.actor, eventId, c.body), 201),
    route('GET', '/events/:eventId/bookings/:reference', (api, [eventId, reference], c) =>
        api.getBooking(c.actor, eventId, reference)),
    route('GET', '/events/:eventId/bookings/:reference/ticket', (api, [eventId, reference], c) =>
        api.getTicket(c.actor, eventId, reference)),
    route('POST', '/events/:eventId/bookings/:reference/pay', (api, [eventId, reference], c) =>
        api.payBooking(c.actor, eventId, reference, c.body)),
    route('POST', '/events/:eventId/bookings/:reference/cancel', (api, [eventId, reference], c) =>
        api.cancelBooking(c.actor, eventId, reference)),
    route('GET', '/events/:eventId/bookings/:reference/cancellation', (api, [eventId, reference], c) =>
        api.quoteCancellation(c.actor, eventId, reference)),
    route('POST', '/events/:eventId/waitlist', (api, [eventId], c) =>
        api.joinWaitlist(c.actor, eventId, c.body), 201),
    route('POST', '/waitlist/:entryId/leave', (api, [entryId], c) =>
        api.leaveWaitlist(c.actor, entryId)),
];

function findRoute(method, pathname) {
    let pathMatched = false;
    for (const candidate of ROUTES) {
        const match = candidate.regex.exec(pathname);
        if (!match) continue;
        pathMatched = true;
        if (candidate.method === method) return { route: candidate, params: match.slice(1) };
    }
    return { route: null, pathMatched };
}

function isApiPath(pathname) {
    return (
        pathname === '/events' ||
        pathname.startsWith('/events/') ||
        pathname === '/signup' ||
        pathname === '/login' ||
        pathname === '/checkin' ||
        pathname === '/me' ||
        pathname.startsWith('/me/') ||
        pathname.startsWith('/waitlist/')
    );
}

// No header means a visitor who is not logged in. A header that is wrong is an error.
function tokenFrom(req) {
    const header = req.headers.authorization;
    if (header === undefined) return null;
    const match = /^Bearer (\S+)$/i.exec(header);
    if (!match) {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Send your token as "Authorization: Bearer <token>".');
    }
    return match[1];
}

async function handleApi(api, req, res, url) {
    try {
        const found = findRoute(req.method, url.pathname);
        if (!found.route) {
            if (found.pathMatched) {
                throw new ApiError(405, 'METHOD_NOT_ALLOWED', `${req.method} is not allowed here.`);
            }
            throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
        }

        const token = tokenFrom(req);
        const actor = token ? await api.authenticate(token) : null;
        if (found.route.auth && !actor) {
            throw new ApiError(401, 'UNAUTHENTICATED', 'Please log in.');
        }

        const body = BODY_METHODS.has(req.method) ? await readJsonBody(req) : {};
        const query = Object.fromEntries(url.searchParams);
        const result = await found.route.handler(api, found.params, { actor, body, query });
        sendJson(res, found.route.status, result);
    } catch (error) {
        const apiError = toApiError(error);
        if (apiError.status === 500) console.error(error);
        sendJson(res, apiError.status, { error: { code: apiError.code, message: apiError.message } });
    }
}

module.exports = { handleApi, isApiPath, sendJson };