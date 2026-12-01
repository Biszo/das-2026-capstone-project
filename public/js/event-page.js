import { getEvent, createBooking } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';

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

function bookingForm(main, event) {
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
    });
    const message = el('p', { role: 'alert', class: 'error' });
    const submit = el('button', { type: 'submit', disabled: nothingLeft }, 'Reserve tickets');

    const form = el(
        'form',
        { class: 'booking' },
        el(
            'fieldset',
            {},
            el('legend', {}, 'Choose a ticket type'),
            event.tiers.map((tier, index) => tierChoice(tier, index, tier === firstOpen)),
        ),
        el('div', { class: 'field' }, el('label', { for: 'quantity' }, 'Number of tickets (1 to 10)'), quantity),
        el('div', { class: 'field' }, el('label', { for: 'attendee' }, 'Your name'), attendee),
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
            location.hash = `#/checkout/${booking.reference}`;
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
        el('p', {}, `${event.city} · ${formatDate(event.date)}`),
        notice ? el('p', { role: 'alert', class: 'error' }, notice) : null,
        allSoldOut ? el('p', { class: 'badge badge-soldout' }, 'This event is sold out') : null,
        bookingForm(main, event),
    );
}