import { listMyBookings } from './api.js';
import { el, formatMoney } from './dom.js';

const STATUS_TEXT = {
    pending: 'Waiting for payment',
    paid: 'Paid',
    cancelled: 'Cancelled',
    expired: 'Expired',
    checked_in: 'Checked in',
};

function ticketCard(booking) {
    return el(
        'li',
        { class: 'card' },
        el('h3', {}, booking.eventName),
        el('p', {}, `${booking.quantity} × ${booking.tierName} · ${formatMoney(booking.totalPriceKobo)}`),
        el(
            'p',
            {},
            `Reference ${booking.reference} · `,
            el('strong', {}, STATUS_TEXT[booking.status] || booking.status),
        ),
        booking.status === 'pending'
            ? el('p', {}, el('a', { href: `#/checkout/${booking.eventId}/${booking.reference}` }, 'Pay now'))
            : null,
    );
}

export async function showTickets(main) {
    main.replaceChildren(el('p', { role: 'status' }, 'Loading your tickets…'));
    const bookings = await listMyBookings();
    main.replaceChildren(
        el('h2', {}, 'My tickets'),
        bookings.length === 0
            ? el('p', {}, 'You have no bookings yet. ', el('a', { href: '#/' }, 'Browse events'))
            : el('ul', { class: 'event-list' }, [...bookings].reverse().map(ticketCard)),
    );
}