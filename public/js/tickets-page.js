import {
    listMyBookings,
    listMyWaitlist,
    quoteCancellation,
    cancelBooking,
    leaveWaitlist,
} from './api.js';
import { el, formatMoney } from './dom.js';
import { startTicker, stopTickers, pageGeneration, formatClock } from './timers.js';

// Empty values are left out, so the page never shows the word "null".
const draw = (main, ...nodes) => main.replaceChildren(...nodes.filter(Boolean));

const BOOKING_STATUS = {
    pending: 'Waiting for payment',
    paid: 'Paid',
    cancelled: 'Cancelled',
    expired: 'Expired',
    checked_in: 'Checked in',
};

const ENTRY_STATUS = {
    fulfilled: 'You booked the seats you were offered.',
    lapsed: 'The offer ran out or was declined.',
    left: 'You left the waitlist.',
};

function bookingCard(booking, refresh) {
    const message = el('p', { role: 'alert', class: 'error' });
    const panel = el('div', { 'aria-live': 'polite' });

    async function cancelNow(button, notice) {
        button.disabled = true;
        try {
            const result = await cancelBooking(booking.eventId, booking.reference);
            refresh(
                result.refundKobo > 0
                    ? `Booking ${booking.reference} cancelled. Refund: ${formatMoney(result.refundKobo)}.`
                    : `Booking ${booking.reference} cancelled. ${notice}`,
            );
        } catch (error) {
            message.textContent = error.message;
            button.disabled = false;
        }
    }

    // Ask the server what cancelling would give back, and show it BEFORE the person confirms.
    async function askBeforeCancelling(button) {
        message.textContent = '';
        button.disabled = true;
        try {
            const quote = await quoteCancellation(booking.eventId, booking.reference);
            const keep = el(
                'button',
                { type: 'button', class: 'secondary', onclick: () => panel.replaceChildren() },
                quote.allowed ? 'Keep my tickets' : 'Close',
            );
            if (!quote.allowed) {
                panel.replaceChildren(
                    el(
                        'div',
                        { class: 'confirm-panel' },
                        el('p', {}, 'This event has already started, so this booking can no longer be cancelled.'),
                        keep,
                    ),
                );
                return;
            }
            const text =
                quote.refundKobo > 0
                    ? `If you cancel now you will get ${formatMoney(quote.refundKobo)} back (${quote.percent}% of ${formatMoney(booking.totalPriceKobo)}).`
                    : 'If you cancel now you will not get any money back, because the event is very close. Your tickets would be released for other people.';
            const yes = el(
                'button',
                { type: 'button', onclick: () => cancelNow(yes, 'No refund was due.') },
                quote.refundKobo > 0
                    ? `Yes, cancel and refund ${formatMoney(quote.refundKobo)}`
                    : 'Yes, cancel without a refund',
            );
            panel.replaceChildren(el('div', { class: 'confirm-panel' }, el('p', {}, text), yes, ' ', keep));
        } catch (error) {
            message.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    }

    let actions = null;
    if (booking.status === 'pending') {
        const cancel = el(
            'button',
            { type: 'button', class: 'secondary', onclick: () => cancelNow(cancel, 'Nothing was charged.') },
            'Cancel reservation',
        );
        actions = el(
            'p',
            { class: 'actions' },
            el('a', { href: `#/checkout/${booking.eventId}/${booking.reference}` }, 'Pay now'),
            cancel,
        );
    } else if (booking.status === 'paid') {
        const cancel = el(
            'button',
            { type: 'button', class: 'secondary', onclick: () => askBeforeCancelling(cancel) },
            'Cancel booking',
        );
        actions = el('p', { class: 'actions' }, cancel);
    }

    const hasRefund = booking.refundKobo !== null && booking.refundKobo !== undefined;
    return el(
        'li',
        { class: 'card' },
        el('h3', {}, booking.eventName),
        el('p', {}, `${booking.quantity} × ${booking.tierName} · ${formatMoney(booking.totalPriceKobo)}`),
        el(
            'p',
            {},
            `Reference ${booking.reference} · `,
            el('strong', {}, BOOKING_STATUS[booking.status] || booking.status),
        ),
        booking.status === 'cancelled' && hasRefund
            ? el('p', {}, booking.refundKobo > 0 ? `Refund: ${formatMoney(booking.refundKobo)}` : 'No refund was due.')
            : null,
        actions,
        message,
        panel,
    );
}

function entryCard(entry, refresh) {
    const message = el('p', { role: 'alert', class: 'error' });
    const heading = [
        el('h3', {}, entry.eventName),
        el('p', {}, `${entry.quantity} × ${entry.tierName}`),
    ];

    if (entry.status === 'waiting') {
        const leave = el(
            'button',
            {
                type: 'button',
                class: 'secondary',
                onclick: async () => {
                    leave.disabled = true;
                    try {
                        await leaveWaitlist(entry.id);
                        refresh('You left the waitlist.');
                    } catch (error) {
                        message.textContent = error.message;
                        leave.disabled = false;
                    }
                },
            },
            'Leave waitlist',
        );
        return el(
            'li',
            { class: 'card' },
            heading,
            el('p', {}, el('strong', {}, `Number ${entry.position} in line`)),
            el('p', { class: 'actions' }, leave),
            message,
        );
    }

    if (entry.status === 'offered') {
        const clock = el('span', { class: 'clock', role: 'timer' });
        let checking = false;
        // When the time is up, ask the server again. If this browser's clock is ahead, try later.
        startTicker(() => {
            const left = entry.offerExpiresAt - Date.now();
            clock.textContent = formatClock(left);
            if (left <= 0 && !checking) {
                checking = true;
                setTimeout(() => refresh(), 3000);
            }
        }, 1000);

        const decline = el(
            'button',
            {
                type: 'button',
                class: 'secondary',
                onclick: async () => {
                    decline.disabled = true;
                    try {
                        await cancelBooking(entry.eventId, entry.bookingReference);
                        refresh('You declined the offer. It goes to the next person in line.');
                    } catch (error) {
                        message.textContent = error.message;
                        decline.disabled = false;
                    }
                },
            },
            'Decline',
        );
        return el(
            'li',
            { class: 'card' },
            heading,
            el('p', {}, el('strong', {}, 'Seats are being held for you. '), 'Time left to pay: ', clock),
            el(
                'p',
                { class: 'actions' },
                el('a', { href: `#/checkout/${entry.eventId}/${entry.bookingReference}` }, 'Pay now'),
                decline,
            ),
            message,
        );
    }

    return el(
        'li',
        { class: 'card muted' },
        heading,
        el('p', {}, ENTRY_STATUS[entry.status] || entry.status),
    );
}

export async function showTickets(main, notice = '') {
    stopTickers();
    const page = pageGeneration();
    draw(main, el('p', { role: 'status' }, 'Loading your tickets…'));
    const [bookings, entries] = await Promise.all([listMyBookings(), listMyWaitlist()]);
    if (page !== pageGeneration()) return;

    const refresh = (nextNotice = '') => {
        if (page !== pageGeneration()) return undefined;
        return showTickets(main, nextNotice).catch((error) => {
            draw(main, el('p', { role: 'alert', class: 'error' }, error.message));
        });
    };

    const isActive = (entry) => entry.status === 'waiting' || entry.status === 'offered';
    const ordered = [
        ...entries.filter(isActive),
        ...entries.filter((entry) => !isActive(entry)).reverse(),
    ];

    draw(
        main,
        el('h2', {}, 'My tickets'),
        notice ? el('p', { role: 'status', class: 'note' }, notice) : null,
        entries.length > 0 ? el('h3', {}, 'My waitlist') : null,
        entries.length > 0
            ? el('ul', { class: 'event-list' }, ordered.map((entry) => entryCard(entry, refresh)))
            : null,
        el('h3', {}, 'My bookings'),
        bookings.length === 0
            ? el('p', {}, 'You have no bookings yet. ', el('a', { href: '#/' }, 'Browse events'))
            : el(
                'ul',
                { class: 'event-list' },
                [...bookings].reverse().map((booking) => bookingCard(booking, refresh)),
            ),
    );
}