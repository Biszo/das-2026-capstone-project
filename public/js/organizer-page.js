import { listMyEvents, createEvent, publishEvent, listEventBookings } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';

function field(label, control) {
    return el('div', { class: 'field' }, el('label', { for: control.id }, label), control);
}

// One ticket type. The price is typed in naira and kept in kobo (whole numbers).
function tierRow(index) {
    const name = el('input', {
        id: `tier-name-${index}`,
        type: 'text',
        required: true,
        placeholder: 'General',
    });
    const price = el('input', {
        id: `tier-price-${index}`,
        type: 'number',
        min: '0',
        step: '0.01',
        required: true,
    });
    const capacity = el('input', {
        id: `tier-capacity-${index}`,
        type: 'number',
        min: '1',
        step: '1',
        required: true,
    });
    const node = el(
        'fieldset',
        { class: 'tier-row' },
        el('legend', {}, `Ticket type ${index + 1}`),
        field('Name', name),
        field('Price (₦)', price),
        field('How many tickets', capacity),
    );
    return {
        node,
        read: () => ({
            name: name.value,
            priceKobo: Math.round(Number(price.value) * 100),
            capacity: Number(capacity.value),
        }),
    };
}

function createForm(reload) {
    const name = el('input', { id: 'ev-name', type: 'text', required: true });
    const city = el('input', { id: 'ev-city', type: 'text' });
    const date = el('input', { id: 'ev-date', type: 'date' });
    const rows = [tierRow(0)];
    const rowsBox = el('div', {}, rows[0].node);
    const message = el('p', { role: 'alert', class: 'error' });
    const submit = el('button', { type: 'submit' }, 'Create event (as a draft)');
    const addTier = el(
        'button',
        {
            type: 'button',
            class: 'secondary',
            onclick: () => {
                const row = tierRow(rows.length);
                rows.push(row);
                rowsBox.append(row.node);
            },
        },
        'Add another ticket type',
    );

    const form = el(
        'form',
        { class: 'booking' },
        field('Event name', name),
        field('City (optional)', city),
        field('Date (optional)', date),
        rowsBox,
        addTier,
        message,
        submit,
    );

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        message.textContent = '';
        submit.disabled = true;
        try {
            await createEvent({
                name: name.value,
                city: city.value.trim() || null,
                date: date.value || null,
                tiers: rows.map((row) => row.read()),
            });
            await reload();
        } catch (error) {
            message.textContent = error.message;
            submit.disabled = false;
        }
    });
    return form;
}

function bookingLine(booking) {
    return el(
        'li',
        {},
        `${booking.attendeeName} · ${booking.quantity} × ${booking.tierName} · ${formatMoney(booking.totalPriceKobo)} · ${booking.status} · ${booking.reference}`,
    );
}

function eventRow(event, reload) {
    const message = el('p', { role: 'alert', class: 'error' });
    const bookingsBox = el('div', { 'aria-live': 'polite' });
    let open = false;

    const bookingsButton = el(
        'button',
        {
            type: 'button',
            class: 'secondary',
            onclick: async () => {
                open = !open;
                bookingsButton.textContent = open ? 'Hide bookings' : 'Show bookings';
                if (!open) {
                    bookingsBox.replaceChildren();
                    return;
                }
                message.textContent = '';
                try {
                    const bookings = await listEventBookings(event.id);
                    bookingsBox.replaceChildren(
                        bookings.length === 0
                            ? el('p', {}, 'No bookings yet.')
                            : el('ul', {}, bookings.map(bookingLine)),
                    );
                } catch (error) {
                    message.textContent = error.message;
                }
            },
        },
        'Show bookings',
    );

    const publishButton = event.published
        ? null
        : el(
            'button',
            {
                type: 'button',
                onclick: async () => {
                    publishButton.disabled = true;
                    try {
                        await publishEvent(event.id);
                        await reload();
                    } catch (error) {
                        message.textContent = error.message;
                        publishButton.disabled = false;
                    }
                },
            },
            'Publish',
        );

    const sold = event.tiers.reduce((total, tier) => total + tier.seatsSold, 0);
    const capacity = event.tiers.reduce((total, tier) => total + tier.capacity, 0);

    return el(
        'li',
        { class: 'card' },
        el('h3', {}, event.name),
        el('p', {}, `${event.city || 'Location to be announced'} · ${formatDate(event.date)}`),
        el('p', {}, `${sold} of ${capacity} tickets sold · `, el('strong', {}, event.published ? 'Published' : 'Draft')),
        el('div', { class: 'actions' }, publishButton, bookingsButton),
        message,
        bookingsBox,
    );
}

export async function showOrganizer(main) {
    main.replaceChildren(el('p', { role: 'status' }, 'Loading your events…'));
    const events = await listMyEvents();
    const reload = () => showOrganizer(main);

    main.replaceChildren(
        el('h2', {}, 'My events'),
        events.length === 0
            ? el('p', {}, 'You have not created any events yet.')
            : el('ul', { class: 'event-list' }, [...events].reverse().map((event) => eventRow(event, reload))),
        el('h2', {}, 'Create an event'),
        createForm(reload),
    );
}