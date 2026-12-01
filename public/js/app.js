import { listEvents } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';
import { showEvent } from './event-page.js';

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

function showCheckoutPlaceholder(reference) {
    main.replaceChildren(
        el('h2', {}, 'Reserved'),
        el('p', {}, `Your reservation ${reference} is held. Checkout arrives in the next step.`),
        el('p', {}, el('a', { href: '#/' }, 'Back to events')),
    );
}

async function route() {
    const hash = location.hash;
    try {
        const eventMatch = /^#\/events\/([\w-]+)$/.exec(hash);
        const checkoutMatch = /^#\/checkout\/([\w-]+)$/.exec(hash);
        if (eventMatch) await showEvent(main, eventMatch[1]);
        else if (checkoutMatch) showCheckoutPlaceholder(checkoutMatch[1]);
        else await showEvents();
    } catch (error) {
        main.replaceChildren(
            el('p', { role: 'alert', class: 'error' }, error.message),
            el('p', {}, el('a', { href: '#/' }, '← All events')),
        );
    }
    main.focus();
}

window.addEventListener('hashchange', route);
route();