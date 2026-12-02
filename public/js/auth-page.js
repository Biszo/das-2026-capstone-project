import { login, signup } from './api.js';
import { el } from './dom.js';

// Where to go after logging in (for example back to the event page the person came from).
let returnTo = '#/';

export function rememberReturnTo(hash) {
    returnTo = hash;
}

function finish() {
    const target = returnTo;
    returnTo = '#/';
    location.hash = target;
}

function textField(id, label, attrs = {}) {
    const input = el('input', { id, required: true, ...attrs });
    return { input, node: el('div', { class: 'field' }, el('label', { for: id }, label), input) };
}

function build(main, { heading, submitLabel, nodes, action, footer }) {
    const message = el('p', { role: 'alert', class: 'error' });
    const submit = el('button', { type: 'submit' }, submitLabel);
    const form = el('form', { class: 'booking form-narrow' }, nodes, message, submit);

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        message.textContent = '';
        submit.disabled = true;
        submit.textContent = 'Please wait…';
        try {
            await action();
            finish();
        } catch (error) {
            message.textContent = error.message;
            submit.disabled = false;
            submit.textContent = submitLabel;
        }
    });

    main.replaceChildren(el('h2', {}, heading), form, footer);
}

export function showLogin(main) {
    const email = textField('email', 'Email', { type: 'email', autocomplete: 'email' });
    const password = textField('password', 'Password', {
        type: 'password',
        autocomplete: 'current-password',
    });
    build(main, {
        heading: 'Log in',
        submitLabel: 'Log in',
        nodes: [email.node, password.node],
        action: () => login({ email: email.input.value, password: password.input.value }),
        footer: el('p', {}, 'New here? ', el('a', { href: '#/signup' }, 'Create an account')),
    });
}

export function showSignup(main) {
    const name = textField('name', 'Your name', { type: 'text', autocomplete: 'name' });
    const email = textField('email', 'Email', { type: 'email', autocomplete: 'email' });
    const password = textField('password', 'Password (at least 8 characters)', {
        type: 'password',
        autocomplete: 'new-password',
        minlength: '8',
    });
    const roles = el(
        'fieldset',
        {},
        el('legend', {}, 'I want to'),
        el(
            'div',
            { class: 'tier' },
            el('input', { type: 'radio', name: 'role', id: 'role-attendee', value: 'attendee', checked: true }),
            el('label', { for: 'role-attendee' }, 'Buy tickets'),
        ),
        el(
            'div',
            { class: 'tier' },
            el('input', { type: 'radio', name: 'role', id: 'role-organizer', value: 'organizer' }),
            el('label', { for: 'role-organizer' }, 'Organize events'),
        ),
    );

    build(main, {
        heading: 'Create an account',
        submitLabel: 'Sign up',
        nodes: [name.node, email.node, password.node, roles],
        action: () =>
            signup({
                name: name.input.value,
                email: email.input.value,
                password: password.input.value,
                role: roles.querySelector('input[name="role"]:checked').value,
            }),
        footer: el('p', {}, 'Already have an account? ', el('a', { href: '#/login' }, 'Log in')),
    });
}