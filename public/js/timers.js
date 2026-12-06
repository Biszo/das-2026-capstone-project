// Keeps track of every running clock on the page, so changing page stops them all.
const running = new Set();
let generation = 0;

export function startTicker(fn, ms = 1000) {
    fn();
    const id = setInterval(fn, ms);
    running.add(id);
    return id;
}

export function stopTickers() {
    for (const id of running) clearInterval(id);
    running.clear();
    generation += 1;
}

// Changes every time the page changes. A slow task compares it before it draws anything,
// so it never draws over a page the person has already left.
export const pageGeneration = () => generation;

export function formatClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const minutes = String(Math.floor(total / 60)).padStart(2, '0');
    const seconds = String(total % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
}