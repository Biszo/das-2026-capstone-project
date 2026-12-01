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

async function showEvents() {
    main.replaceChildren(el('p', { role: 'status' }, 'Loading events…'));
    const events = await listEvents();
    main.replaceChildren(
        el('h2', {}, 'Upcoming events'),
        el('ul', { class: 'event-list' }, events.map(eventCard)),
    );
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