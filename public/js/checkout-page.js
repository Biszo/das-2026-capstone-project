import { getBooking, payBooking, cancelBooking } from './api.js';
import { el, formatMoney } from './dom.js';
import { startTicker, stopTickers, pageGeneration, formatClock } from './timers.js';

// Empty values are left out, so the page never shows the word "null".
const draw = (main, ...nodes) => main.replaceChildren(...nodes.filter(Boolean));

// app.js calls this whenever the page changes.
export function stopCheckoutTimer() {
    stopTickers();
}

function summary(booking) {
    return el(
        'dl',
        { class: 'summary' },
        el('dt', {}, 'Event'),
        el('dd', {}, booking.eventName),
        el('dt', {}, 'Tickets'),
        el('dd', {}, `${booking.quantity} × ${booking.tierName}`),
        el('dt', {}, 'Name'),
        el('dd', {}, booking.attendeeName),
        el('dt', {}, 'Total'),
        el('dd', {}, formatMoney(booking.totalPriceKobo)),
        el('dt', {}, 'Reference'),
        el('dd', {}, booking.reference),
    );
}

function showConfirmation(main, booking) {
    draw(
        main,
        el('h2', {}, 'Payment received'),
        el('p', {}, 'Your tickets are booked. Keep your reference.'),
        summary(booking),
        el('p', {}, el('a', { href: '#/tickets' }, 'See all my tickets')),
    );
}

function showEnded(main, reason) {
    draw(
        main,
        el('h2', {}, 'Reservation ended'),
        el('p', { role: 'alert' }, `Your reservation ${reason}. No payment was taken.`),
        el('p', {}, el('a', { href: '#/' }, 'Back to events')),
    );
}

const TIMED_OUT = 'ran out of time and the tickets were released';

function endedReason(status) {
    if (status === 'expired') return TIMED_OUT;
    if (status === 'cancelled') return 'was cancelled';
    return `is ${status}`;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function showCheckout(main, eventId, reference) {
    stopTickers();
    const page = pageGeneration();
    const stillHere = () => page === pageGeneration();

    draw(main, el('p', { role: 'status' }, 'Loading your reservation…'));
    const booking = await getBooking(eventId, reference);
    if (!stillHere()) return;

    if (booking.status === 'paid') {
        showConfirmation(main, booking);
        return;
    }
    if (booking.status !== 'pending') {
        showEnded(main, endedReason(booking.status));
        return;
    }

    const clock = el('span', { class: 'clock', role: 'timer' });
    const liveNote = el('p', { role: 'status', class: 'status' });
    const message = el('p', { role: 'alert', class: 'error' });
    const card = el('input', {
        id: 'card',
        type: 'text',
        inputmode: 'numeric',
        autocomplete: 'cc-number',
        placeholder: '4242 4242 4242 4242',
        required: true,
    });
    const pay = el('button', { type: 'submit' }, `Pay ${formatMoney(booking.totalPriceKobo)}`);
    const cancel = el('button', { type: 'button', class: 'secondary' }, 'Cancel reservation');

    const form = el(
        'form',
        { class: 'booking' },
        el('div', { class: 'field' }, el('label', { for: 'card' }, 'Card number'), card),
        el(
            'p',
            { class: 'hint' },
            'Practice payment: no real money moves. 4242 4242 4242 4242 works. 4000 0000 0000 0002 is always declined.',
        ),
        message,
        pay,
        ' ',
        cancel,
    );

    // The server gives expired seats back when it is asked, so ask it. Try a few times in case
    // this browser's clock is a little ahead of the server's.
    async function whenTimeIsUp() {
        try {
            for (let attempt = 0; attempt < 5; attempt += 1) {
                const latest = await getBooking(eventId, reference);
                if (!stillHere()) return;
                if (latest.status === 'paid') {
                    showConfirmation(main, latest);
                    return;
                }
                if (latest.status !== 'pending') {
                    showEnded(main, endedReason(latest.status));
                    return;
                }
                await pause(2000);
                if (!stillHere()) return;
            }
            showEnded(main, TIMED_OUT);
        } catch (error) {
            if (stillHere()) message.textContent = error.message;
        }
    }

    // The deadline comes from the server, so this clock and the server agree.
    const deadline = typeof booking.expiresAt === 'number' ? booking.expiresAt : null;
    if (deadline !== null) {
        let finished = false;
        startTicker(() => {
            if (finished) return;
            const left = deadline - Date.now();
            clock.textContent = formatClock(left);
            if (left <= 60000 && !liveNote.textContent) {
                liveNote.textContent = 'One minute left to pay.';
                clock.classList.add('urgent');
            }
            if (left <= 0) {
                finished = true;
                whenTimeIsUp();
            }
        }, 1000);
    }

    form.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        message.textContent = '';
        pay.disabled = true;
        pay.textContent = 'Processing…';
        try {
            const paid = await payBooking(eventId, reference, { cardNumber: card.value.replace(/\s/g, '') });
            if (!stillHere()) return;
            stopTickers();
            showConfirmation(main, paid);
        } catch (error) {
            if (!stillHere()) return;
            if (error.code === 'HOLD_EXPIRED') {
                stopTickers();
                showEnded(main, TIMED_OUT);
                return;
            }
            // A declined card lands here: show the reason and let the person try again.
            message.textContent = error.message;
            pay.disabled = false;
            pay.textContent = `Pay ${formatMoney(booking.totalPriceKobo)}`;
            card.focus();
        }
    });

    cancel.addEventListener('click', async () => {
        cancel.disabled = true;
        try {
            await cancelBooking(eventId, reference);
            if (!stillHere()) return;
            stopTickers();
            showEnded(main, 'was cancelled');
        } catch (error) {
            if (!stillHere()) return;
            message.textContent = error.message;
            cancel.disabled = false;
        }
    });

    draw(
        main,
        el('h2', {}, 'Checkout'),
        summary(booking),
        deadline !== null ? el('p', { class: 'countdown' }, 'Time left to pay: ', clock) : null,
        liveNote,
        form,
    );
}