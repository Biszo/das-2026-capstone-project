import { listEvents } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';

const main = document.getElementById('main');

const lowestPrice = (event) => Math.min(...event.tiers.map((tier) => tier.priceKobo));
const isSoldOut = (event) => event.tiers.every((tier) => tier.seatsAvailable === 0);

function eventCard(event) {
    return el(
        'li',
        { class: 'card' },
        el('h3', {}, el('a', { href: `#/events/${event.id}` }, event.name)),
        el('p', {}, `${event.city} · ${formatDate(event.date)}`),
        el('p', {}, `From ${formatMoney(lowestPrice(event))}`),
        isSoldOut(event) ? el('p', { class: 'badge badge-soldout' }, 'Sold out') : null,
    );
}

// Every control gets a visible label, so screen readers and keyboards work too.
function field(label, control) {
    return el('div', { class: 'field' }, el('label', { for: control.id }, label), control);
}

function filterForm(cities, onChange) {
    const text = el('input', { id: 'f-text', type: 'search', placeholder: 'Name or city' });
    const city = el(
        'select',
        { id: 'f-city' },
        el('option', { value: '' }, 'All cities'),
        cities.map((name) => el('option', { value: name }, name)),
    );
    const price = el(
        'select',
        { id: 'f-price' },
        el('option', { value: '' }, 'Any price'),
        el('option', { value: '200000' }, 'Up to ₦2,000'),
        el('option', { value: '500000' }, 'Up to ₦5,000'),
        el('option', { value: '1000000' }, 'Up to ₦10,000'),
    );
    const sort = el(
        'select',
        { id: 'f-sort' },
        el('option', { value: '' }, 'Default order'),
        el('option', { value: 'date' }, 'Date'),
        el('option', { value: 'price' }, 'Price'),
        el('option', { value: 'availability' }, 'Seats left'),
    );
    const direction = el(
        'select',
        { id: 'f-direction' },
        el('option', { value: 'asc' }, 'Lowest first'),
        el('option', { value: 'desc' }, 'Highest first'),
    );

    const form = el(
        'form',
        { class: 'filters', role: 'search', 'aria-label': 'Filter events' },
        field('Search', text),
        field('City', city),
        field('Price', price),
        field('Sort by', sort),
        field('Order', direction),
    );

    const read = () => ({
        text: text.value,
        city: city.value,
        maxPriceKobo: price.value,
        sort: sort.value,
        direction: direction.value,
    });
    form.addEventListener('input', () => onChange(read()));
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        onChange(read());
    });
    return form;
}

async function showEvents() {
    main.replaceChildren(el('p', { role: 'status' }, 'Loading events…'));
    const everything = await listEvents();
    const cities = [...new Set(everything.map((event) => event.city))].sort();

    const results = el('ul', { class: 'event-list' });
    const status = el('p', { role: 'status', class: 'status' });
    let latest = 0;

    async function refresh(query) {
        latest += 1;
        const ticket = latest;
        try {
            const events = await listEvents(query);
            if (ticket !== latest) return; // a newer search has already started
            results.replaceChildren(...events.map(eventCard));
            status.textContent =
                events.length === 0 ? 'No events match your search.' : `${events.length} event(s) found.`;
        } catch (error) {
            status.textContent = error.message;
        }
    }

    main.replaceChildren(
        el('h2', {}, 'Upcoming events'),
        filterForm(cities, refresh),
        status,
        results,
    );
    await refresh({});
}

async function route() {
    try {
        await showEvents();
    } catch (error) {
        main.replaceChildren(el('p', { role: 'alert', class: 'error' }, error.message));
    }
    main.focus();
}

window.addEventListener('hashchange', route);
route();