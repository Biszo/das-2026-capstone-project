# Architecture

## Layers
Each layer only talks to the one below it.

```mermaid
flowchart TD
  Browser --> Routes["Routes: read the request, send the response"]
  Routes --> Services["Services: one function per user action"]
  Services --> Rules["Rules: capacity, search, sort, booking states"]
  Services --> Data["Data: where events and bookings are stored"]
```

Where things are today:
- Routes: `src/server.js` (only `/health` and static files so far)
- Services: arrive in Build 4 with the REST API
- Rules: `src/booking-system.js`, `src/event.js`, `src/search.js`, `src/sort.js`, `src/booking-state.js`- Data: SQLite (`src/sqlite-store.js`), saved in `data/ticketing.db`


## Booking life cycle

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> paid: pay
  pending --> cancelled: cancel
  pending --> expired: expire
  paid --> cancelled: cancel
  paid --> checked_in: checkIn
  cancelled --> [*]
  expired --> [*]
  checked_in --> [*]
```

Any action not drawn here is refused with `INVALID_TRANSITION`.


## Waitlist entries

```mermaid
stateDiagram-v2
  [*] --> waiting: join (only when sold out)
  waiting --> left: leave
  waiting --> offered: seats free up and it is my turn
  offered --> fulfilled: pay in time
  offered --> lapsed: time runs out, or I decline
  fulfilled --> [*]
  lapsed --> [*]
  left --> [*]
```

An offer is a normal held booking, so paying, declining and running out of time reuse the
booking rules. The seats are freed and offered in one database step, so nobody can jump the queue.