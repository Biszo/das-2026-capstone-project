import { currentUser, logout, restoreSession, listEvents } from './api.js';
import { el, formatMoney, formatDate } from './dom.js';
import { showEvent } from './event-page.js';
import { showCheckout, stopCheckoutTimer } from './checkout-page.js';
import { showLogin, showSignup, rememberReturnTo } from './auth-page.js';
import { showTickets } from './tickets-page.js';
import { showOrganizer } from './organizer-page.js';

const main = document.getElementById('main');
const nav = document.getElementById('nav');

const lowestPrice = (event) => Math.min(...event.tiers.map((tier) => tier.priceKobo));
const isSoldOut = (event) => event.tiers.every((tier) => tier.seatsAvailable === 0);

function renderNav() {
    const user = currentUser();
    const items = [el('a', { href: '#/' }, 'Events')];
    if (!user) {
        items.push(el('a', { href: '#/login' }, 'Log in'), el('a', { href: '#/signup' }, 'Sign up'));
    } else {
        if (user.role === 'attendee') items.push(el('a', { href: '#/tickets' }, 'My tickets'));
        if (user.role === 'organizer') items.push(el('a', { href: '#/organizer' }, 'My events'));
        items.push(
            el('span', { class: 'who' }, `Signed in as ${user.name} (${user.role})`),
            el(
                'button',
                {
                    type: 'button',
                    class: 'secondary',
                    onclick: () => {
                        logout();
                        location.hash = '#/';
                    },
                },
                'Log out',
            ),
        );
    }
    nav.replaceChildren(...items);
}

function eventCard(event) {
    return el(
        'li',
        { class: 'card' },
        el('h3', {}, el('a', { href: `#/events/${event.id}` }, event.name)),
        el('p', {}, `${event.city || 'Location to be announced'} · ${formatDate(event.date)}`),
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
    const cities = [...new Set(everything.map((event) => event.city).filter(Boolean))].sort();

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
    stopCheckoutTimer();
    const hash = location.hash;
    try {
        const eventMatch = /^#\/events\/([\w-]+)$/.exec(hash);
        const checkoutMatch = /^#\/checkout\/([\w-]+)\/([\w-]+)$/.exec(hash);
        if (eventMatch) await showEvent(main, eventMatch[1]);
        else if (checkoutMatch) await showCheckout(main, checkoutMatch[1], checkoutMatch[2]);
        else if (hash === '#/tickets') await showTickets(main);
        else if (hash === '#/organizer') await showOrganizer(main);
        else if (hash === '#/login') showLogin(main);
        else if (hash === '#/signup') showSignup(main);
        else await showEvents();
    } catch (error) {
        // A private page without a login sends you to log in, then brings you back.
        if (error.status === 401 && /^#\/(checkout|tickets|organizer)/.test(hash)) {
            rememberReturnTo(hash);
            location.hash = '#/login';
            return;
        }
        main.replaceChildren(
            el('p', { role: 'alert', class: 'error' }, error.message),
            el('p', {}, el('a', { href: '#/' }, '← All events')),
        );
    }
    main.focus();
}

window.addEventListener('session-changed', renderNav);
window.addEventListener('hashchange', route);
restoreSession().finally(() => {
    renderNav();
    route();
});