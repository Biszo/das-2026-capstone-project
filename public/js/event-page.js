import { getEvent, createBooking, currentUser } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';
import { rememberReturnTo } from './auth-page.js';

function tierChoice(tier, index, preselected) {
    const soldOut = tier.seatsAvailable === 0;
    const id = `tier-${index}`;
    return el(
        'div',
        { class: 'tier' },
        el('input', {
            type: 'radio',
            name: 'tier',
            id,
            value: tier.name,
            disabled: soldOut,
            checked: preselected,
        }),
        el(
            'label',
            { for: id },
            `${tier.name} · ${formatMoney(tier.priceKobo)} · `,
            soldOut
                ? el('strong', { class: 'badge badge-soldout' }, 'Sold out')
                : `${tier.seatsAvailable} left`,
        ),
    );
}

// Tells the visitor why they cannot book yet, and how to fix it.
function accountNote(user) {
    if (!user) {
        const remember = () => rememberReturnTo(location.hash);
        return el(
            'p',
            { role: 'status', class: 'note' },
            el('a', { href: '#/login', onclick: remember }, 'Log in'),
            ' or ',
            el('a', { href: '#/signup', onclick: remember }, 'sign up'),
            ' as an attendee to book tickets.',
        );
    }
    if (user.role !== 'attendee') {
        return el(
            'p',
            { role: 'status', class: 'note' },
            'Organizer accounts cannot buy tickets. Log in as an attendee to book.',
        );
    }
    return null;
}

function bookingForm(main, event) {
    const user = currentUser();
    const canBook = Boolean(user) && user.role === 'attendee';
    const firstOpen = event.tiers.find((tier) => tier.seatsAvailable > 0);
    const nothingLeft = firstOpen === undefined;

    const quantity = el('input', {
        id: 'quantity',
        type: 'number',
        min: '1',
        max: '10',
        value: '1',
        required: true,
    });
    const attendee = el('input', {
        id: 'attendee',
        type: 'text',
        autocomplete: 'name',
        required: true,
        value: user ? user.name : '',
    });
    const message = el('p', { role: 'alert', class: 'error' });
    const submit = el(
        'button',
        { type: 'submit', disabled: nothingLeft || !canBook },
        'Reserve tickets',
    );

    const form = el(
        'form',
        { class: 'booking' },
        accountNote(user),
        el(
            'fieldset',
            {},
            el('legend', {}, 'Choose a ticket type'),
            event.tiers.map((tier, index) => tierChoice(tier, index, tier === firstOpen)),
        ),
        el('div', { class: 'field' }, el('label', { for: 'quantity' }, 'Number of tickets (1 to 10)'), quantity),
        el('div', { class: 'field' }, el('label', { for: 'attendee' }, 'Name on the tickets'), attendee),
        message,
        submit,
    );

    form.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        message.textContent = '';
        const chosen = form.querySelector('input[name="tier"]:checked');
        if (!chosen) {
            message.textContent = 'Please choose a ticket type.';
            return;
        }

        submit.disabled = true;
        submit.textContent = 'Reserving…';
        try {
            const booking = await createBooking(event.id, {
                tierName: chosen.value,
                attendeeName: attendee.value,
                quantity: Number(quantity.value),
            });
            location.hash = `#/checkout/${booking.eventId}/${booking.reference}`;
        } catch (error) {
            if (error.code === 'SOLD_OUT') {
                // The seats changed while you were choosing: reload the page with fresh numbers.
                await showEvent(main, event.id, error.message);
                return;
            }
            message.textContent = error.message;
            submit.disabled = false;
            submit.textContent = 'Reserve tickets';
        }
    });
    return form;
}

export async function showEvent(main, eventId, notice = '') {
    main.replaceChildren(el('p', { role: 'status' }, 'Loading event…'));
    const event = await getEvent(eventId);
    const allSoldOut = event.tiers.every((tier) => tier.seatsAvailable === 0);

    main.replaceChildren(
        el('p', {}, el('a', { href: '#/' }, '← All events')),
        el('h2', {}, event.name),
        el('p', {}, `${event.city || 'Location to be announced'} · ${formatDate(event.date)}`),
        event.published
            ? null
            : el('p', { role: 'status', class: 'note' }, 'This event is a draft. Only you can see it.'),
        notice ? el('p', { role: 'alert', class: 'error' }, notice) : null,
        allSoldOut ? el('p', { class: 'badge badge-soldout' }, 'This event is sold out') : null,
        bookingForm(main, event),
    );
}