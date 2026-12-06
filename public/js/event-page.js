import { getEvent, createBooking, currentUser, listMyWaitlist, joinWaitlist } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';
import { rememberReturnTo } from './auth-page.js';

// Empty values are left out, so the page never shows the word "null".
const draw = (main, ...nodes) => main.replaceChildren(...nodes.filter(Boolean));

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

function entryLine(entry) {
    if (entry.status === 'offered') {
        return el(
            'li',
            {},
            `${entry.tierName}: seats are being held for you. `,
            el('a', { href: `#/checkout/${entry.eventId}/${entry.bookingReference}` }, 'Pay now'),
        );
    }
    return el('li', {}, `${entry.tierName}: you are number ${entry.position} in line.`);
}

// Only sold-out ticket types have a waitlist.
function waitlistSection(main, event, user, entries) {
    const soldOut = event.tiers.filter((tier) => tier.seatsAvailable === 0);
    if (soldOut.length === 0) return null;

    const canJoin = Boolean(user) && user.role === 'attendee';
    const active = entries.filter(
        (entry) =>
            entry.eventId === event.id && (entry.status === 'waiting' || entry.status === 'offered'),
    );
    const alreadyIn = new Set(active.map((entry) => entry.tierName));
    const eligible = soldOut.filter((tier) => !alreadyIn.has(tier.name));

    const section = el(
        'section',
        { class: 'waitlist' },
        el('h3', {}, 'Sold out? Join the waitlist'),
        el(
            'p',
            {},
            'If seats become free, the person who has waited longest is offered them for a limited time.',
        ),
        active.length > 0 ? el('ul', {}, active.map(entryLine)) : null,
    );
    if (eligible.length === 0) return section;

    const tier = el(
        'select',
        { id: 'wl-tier' },
        eligible.map((candidate) => el('option', { value: candidate.name }, candidate.name)),
    );
    const quantity = el('input', {
        id: 'wl-quantity',
        type: 'number',
        min: '1',
        max: '10',
        value: '1',
        required: true,
    });
    const message = el('p', { role: 'alert', class: 'error' });
    const submit = el('button', { type: 'submit', disabled: !canJoin }, 'Join waitlist');

    const form = el(
        'form',
        { class: 'booking' },
        el('div', { class: 'field' }, el('label', { for: 'wl-tier' }, 'Sold-out ticket type'), tier),
        el(
            'div',
            { class: 'field' },
            el('label', { for: 'wl-quantity' }, 'Number of tickets you want (1 to 10)'),
            quantity,
        ),
        canJoin ? null : el('p', { class: 'note' }, 'Log in as an attendee to join the waitlist.'),
        message,
        submit,
    );

    form.addEventListener('submit', async (submitEvent) => {
        submitEvent.preventDefault();
        message.textContent = '';
        submit.disabled = true;
        try {
            await joinWaitlist(event.id, { tierName: tier.value, quantity: Number(quantity.value) });
            await showEvent(main, event.id);
        } catch (error) {
            if (error.code === 'NOT_SOLD_OUT' || error.code === 'ALREADY_WAITING') {
                await showEvent(main, event.id, error.message);
                return;
            }
            message.textContent = error.message;
            submit.disabled = false;
        }
    });

    section.append(form);
    return section;
}

export async function showEvent(main, eventId, notice = '') {
    draw(main, el('p', { role: 'status' }, 'Loading event…'));
    const event = await getEvent(eventId);
    const user = currentUser();
    let entries = [];
    if (user && user.role === 'attendee') {
        try {
            entries = await listMyWaitlist();
        } catch {
            entries = [];
        }
    }
    const allSoldOut = event.tiers.every((tier) => tier.seatsAvailable === 0);

    draw(
        main,
        el('p', {}, el('a', { href: '#/' }, '← All events')),
        el('h2', {}, event.name),
        el('p', {}, `${event.city || 'Location to be announced'} · ${formatDate(event.date)}`),
        event.published
            ? null
            : el('p', { role: 'status', class: 'note' }, 'This event is a draft. Only you can see it.'),
        notice ? el('p', { role: 'alert', class: 'error' }, notice) : null,
        allSoldOut ? el('p', { class: 'badge badge-soldout' }, 'This event is sold out') : null,
        bookingForm(main, event),
        waitlistSection(main, event, user, entries),
    );
}