import { getBooking, payBooking, cancelBooking } from './api.js';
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
        el('p', {}, el('a', { href: '#/' }, 'Back to events')),
    );
}

function showEnded(main, reason) {
    main.replaceChildren(
        el('h2', {}, 'Reservation ended'),
        el('p', { role: 'alert' }, `Your reservation ${reason}. No payment was taken.`),
        el('p', {}, el('a', { href: '#/' }, 'Back to events')),
    );
}

export async function showCheckout(main, reference) {
    stopCheckoutTimer();
    main.replaceChildren(el('p', { role: 'status' }, 'Loading your reservation…'));
    const booking = await getBooking(reference);

    if (booking.status === 'paid') return showConfirmation(main, booking);
    if (booking.status === 'expired') {
        return showEnded(main, 'ran out of time and the tickets were released');
    }
    if (booking.status !== 'pending') return showEnded(main, `was ${booking.status}`);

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

    async function finishExpired() {
        try {
            await getBooking(reference); // lets the expired reservation give its seats back
        } finally {
            showEnded(main, 'ran out of time and the tickets were released');
        }
    }

    const tick = () => {
        const left = booking.expiresAt - Date.now();
        clock.textContent = formatClock(left);
        if (left <= 60000 && !liveNote.textContent) {
            liveNote.textContent = 'One minute left to pay.';
            clock.classList.add('urgent');
        }
        if (left <= 0) {
            stopCheckoutTimer();
            finishExpired();
        }
    };
    tick();
    timer = setInterval(tick, 1000);

    form.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        message.textContent = '';
        pay.disabled = true;
        pay.textContent = 'Processing…';
        try {
            const paid = await payBooking(reference, { cardNumber: card.value.replace(/\s/g, '') });
            stopCheckoutTimer();
            showConfirmation(main, { ...booking, ...paid });
        } catch (error) {
            if (error.code === 'HOLD_EXPIRED') {
                stopCheckoutTimer();
                showEnded(main, 'ran out of time and the tickets were released');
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
            await cancelBooking(reference);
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
        el('p', { class: 'countdown' }, 'Time left to pay: ', clock),
        liveNote,
        form,
    );
    return undefined;
}