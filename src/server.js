'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SqliteStore } = require('./sqlite-store');
const { createServices } = require('./services');
const { createAccounts } = require('./accounts');
const { createCheckin } = require('./checkin');
const { loadSecret } = require('./auth');
const { handleApi, isApiPath, sendJson } = require('./router');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
};

function serveStatic(pathname, res) {
    let requested;
    try {
        requested = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    } catch {
        return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'Bad URL.' } });
    }

    const filePath = path.join(PUBLIC_DIR, requested);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
        return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
    }

    return fs.readFile(filePath, (err, data) => {
        if (err) {
            return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
        }
        const type = TYPES[path.extname(filePath)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type });
        return res.end(data);
    });
}

// Joins the booking services, the accounts and the check-in into one object the router can
// call. One secret signs the login tokens and, with its own key, the tickets.
function createApp(store, options = {}) {
    const secret = options.secret || crypto.randomBytes(32).toString('base64url');
    const services = createServices(store, {
        processPayment: options.processPayment,
        now: options.now,
        holdMs: options.holdMs,
        offerMs: options.offerMs,
    });
    const accounts = createAccounts(store, { secret, now: options.now });
    const checkin = createCheckin(store, { secret, now: options.now });
    return { ...services, ...accounts, ...checkin };
}

function createHandler(api) {
    return function handleRequest(req, res) {
        let url;
        try {
            url = new URL(req.url, 'http://localhost');
        } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'Bad URL.' } });
        }

        if (isApiPath(url.pathname)) {
            return handleApi(api, req, res, url);
        }
        if (req.method !== 'GET') {
            return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET.' } });
        }
        if (url.pathname === '/health') {
            return sendJson(res, 200, { status: 'ok' });
        }
        return serveStatic(url.pathname, res);
    };
}

// The app is passed in (dependency injection), so tests can use a fresh store each time.
function createServer(api = createApp(new SqliteStore())) {
    return http.createServer(createHandler(api));
}

// The scheduled job: every few seconds, give back the seats of reservations that ran out of
// time (and pass them to the waitlist). Every request also does this first, so the job only
// keeps things tidy.
function startExpiryJob(api, everyMs = 15_000) {
    const timer = setInterval(() => {
        api.expireHolds().catch((error) => console.error('Expiry job failed:', error));
    }, everyMs);
    timer.unref(); // the job never keeps the program alive on its own
    return timer;
}

function secondsToMs(value) {
    return Number(value) > 0 ? Number(value) * 1000 : undefined;
}

if (require.main === module) {
    const port = Number(process.env.PORT) || 3000;
    const dataDir = path.join(__dirname, '..', 'data');
    const file = process.env.DATABASE_FILE || path.join(dataDir, 'ticketing.db');
    const secret = loadSecret(path.join(dataDir, 'token-secret'));
    // HOLD_SECONDS and OFFER_SECONDS are only for trying things by hand. Normally a hold lasts
    // 10 minutes and a waitlist offer lasts 15 minutes.
    const api = createApp(new SqliteStore(file), {
        secret,
        holdMs: secondsToMs(process.env.HOLD_SECONDS),
        offerMs: secondsToMs(process.env.OFFER_SECONDS),
    });
    createServer(api).listen(port, () => {
        console.log(`Server running at http://localhost:${port}`);
        console.log(`Data is stored in ${file}`);
        startExpiryJob(api);
    });
}

module.exports = { createServer, createApp, startExpiryJob };