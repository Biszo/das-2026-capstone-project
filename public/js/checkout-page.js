import { getBooking, payBooking, cancelBooking, holdDeadline } from './api.js';
import { el, formatMoney } from './dom.js';

let timer = null;

// Called whenever the page changes, so a clock never keeps running in the background.
export function stopCheckoutTimer() {
    if (timer !== null) {
        clearInterval(timer);
        timer = null;
    }
}

function formatClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const minutes = String(Math.floor(total / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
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
    main.replaceChildren(
        el('h2', {}, 'Payment received'),
        el('p', {}, 'Your tickets are booked. Keep your reference.'),
        summary(booking),
        el('p', {}, el('a', { href: '#/tickets' }, 'See all my tickets')),
    );
}

function showEnded(main, reason) {
    main.replaceChildren(
        el('h2', {}, 'Reservation ended'),
        el('p', { role: 'alert' }, `Your reservation ${reason}. No payment was taken.`),
        el('p', {}, el('a', { href: '#/' }, 'Back to events')),
    );
}

const TIMED_OUT = 'ran out of time and the tickets were released';

export async function showCheckout(main, eventId, reference) {
    stopCheckoutTimer();
    main.replaceChildren(el('p', { role: 'status' }, 'Loading your reservation…'));
    const booking = await getBooking(eventId, reference);

    if (booking.status === 'paid') return showConfirmation(main, booking);
    if (booking.status !== 'pending') return showEnded(main, `is ${booking.status}`);

    async function releaseAndEnd() {
        try {
            await cancelBooking(eventId, reference);
        } catch {
            // It may already have been cancelled.
        }
        showEnded(main, TIMED_OUT);
    }

    const deadline = holdDeadline(reference);
    if (deadline !== null && Date.now() > deadline) {
        await releaseAndEnd();
        return undefined;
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

    if (deadline !== null) {
        const tick = () => {
            const left = deadline - Date.now();
            clock.textContent = formatClock(left);
            if (left <= 60000 && !liveNote.textContent) {
                liveNote.textContent = 'One minute left to pay.';
                clock.classList.add('urgent');
            }
            if (left <= 0) {
                stopCheckoutTimer();
                releaseAndEnd();
            }
        };
        tick();
        timer = setInterval(tick, 1000);
    }

    form.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        message.textContent = '';
        pay.disabled = true;
        pay.textContent = 'Processing…';
        try {
            const paid = await payBooking(eventId, reference, { cardNumber: card.value.replace(/\s/g, '') });
            stopCheckoutTimer();
            showConfirmation(main, paid);
        } catch (error) {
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
            stopCheckoutTimer();
            showEnded(main, 'was cancelled');
        } catch (error) {
            message.textContent = error.message;
            cancel.disabled = false;
        }
    });

    main.replaceChildren(
        el('h2', {}, 'Checkout'),
        summary(booking),
        deadline !== null ? el('p', { class: 'countdown' }, 'Time left to pay: ', clock) : null,
        liveNote,
        form,
    );
    return undefined;
}