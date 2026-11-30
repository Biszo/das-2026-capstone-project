'use strict';

const { ApiError, toApiError } = require('./services');

const MAX_BODY_BYTES = 100 * 1024;

function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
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

// A route is: method + path pattern + the service call to make + the success status.
function route(method, pattern, handler, status = 200) {
    const regex = new RegExp(`^${pattern.replace(/:[A-Za-z]+/g, '([^/]+)')}$`);
    return { method, regex, handler, status };
}

const ROUTES = [
    route('GET', '/events', (s, p, c) => s.listEvents(c.query)),
    route('POST', '/events', (s, p, c) => s.createEvent(c.body), 201),
    route('GET', '/events/:eventId', (s, [eventId]) => s.getEvent(eventId)),
    route('POST', '/events/:eventId/publish', (s, [eventId]) => s.publishEvent(eventId)),
    route('POST', '/events/:eventId/bookings', (s, [eventId], c) => s.createBooking(eventId, c.body), 201),
    route('GET', '/events/:eventId/bookings/:reference', (s, [eventId, reference]) =>
        s.getBooking(eventId, reference)),
    route('POST', '/events/:eventId/bookings/:reference/pay', (s, [eventId, reference], c) =>
        s.payBooking(eventId, reference, c.body)),
    route('POST', '/events/:eventId/bookings/:reference/cancel', (s, [eventId, reference]) =>
        s.cancelBooking(eventId, reference)),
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
    return pathname === '/events' || pathname.startsWith('/events/');
}

async function handleApi(services, req, res, url) {
    try {
        const found = findRoute(req.method, url.pathname);
        if (!found.route) {
            if (found.pathMatched) {
                throw new ApiError(405, 'METHOD_NOT_ALLOWED', `${req.method} is not allowed here.`);
            }
            throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
        }
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const query = Object.fromEntries(url.searchParams);
        const result = await found.route.handler(services, found.params, { body, query });
        sendJson(res, found.route.status, result);
    } catch (error) {
        const apiError = toApiError(error);
        if (apiError.status === 500) console.error(error);
        sendJson(res, apiError.status, { error: { code: apiError.code, message: apiError.message } });
    }
}

module.exports = { handleApi, isApiPath, sendJson };