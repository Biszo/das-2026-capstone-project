# Product Backlog: User Stories

Each Build is one sprint. The "Build" column says which build finishes the story end to end (rules, API and screen where it applies). Several stories are touched in more than one build.

## Roles

| Role | Does |
|---|---|
| Organizer | Creates, edits and publishes events and ticket tiers |
| Attendee | Browses, books, pays, cancels, joins waitlists |
| Staff | Checks people in at the door |

## Backlog

| ID | As a... | I want to... | So that... | Priority | Build |
|---|---|---|---|---|---|
| S01 | visitor | sign up and log in | my bookings are private | Must | 7 |
| S02 | organizer | create an event with title, city, venue and date | people can find it | Must | 2 (rules), 4 (API), 7 (screen) |
| S03 | organizer | add ticket tiers with a price and capacity | I can sell different kinds of ticket | Must | 2, 4, 7 |
| S04 | organizer | publish and unpublish an event | I control when it goes public | Must | 2, 4, 7 |
| S05 | attendee | search, filter and sort published events | I can find one I like | Must | 2, 4, 6 |
| S06 | attendee | book a number of tickets from a tier | I get a place | Must | 2, 4, 6 |
| S07 | attendee | pay for a booking (mock payment) | the booking is confirmed | Must | 4, 6 |
| S08 | attendee | be certain the last ticket is sold to only one person | nobody turns up to a full event | Must | 5 |
| S09 | attendee | cancel a booking and get a refund by the policy | I am not stuck if plans change | Must | 8 |
| S10 | attendee | have unpaid bookings expire | seats are not locked forever | Must | 8 |
| S11 | attendee | join a waitlist for a sold-out tier | I can still get a seat if one frees up | Should | 8 |
| S12 | attendee | be offered a freed seat, in order, for a limited time | the process is fair | Should | 8 |
| S13 | attendee | see only my own bookings | my data is private | Must | 7 |
| S14 | staff | scan a ticket's QR code at the door | I can admit the right people | Must | 9 |
| S15 | staff | have forged and repeated scans rejected | nobody gets in twice or with a fake | Must | 9 |
| S16 | team | run automated tests on every push | we notice breakage early | Should | 2 to 9 |

**Stretch:** organizer sales dashboard, per-seat tickets, promo codes, waitlist notifications, partial refunds, organizer cancels the whole event.

## Acceptance criteria for the stories that matter most

### S06: Book tickets

- **Given** a published event with 3 seats left in General
  **When** an attendee books 2
  **Then** a pending booking is created for 2 seats, priced in whole cents, and 1 seat is left.
- **Given** 1 seat left
  **When** an attendee books 2
  **Then** the booking is rejected with `SOLD_OUT` and nothing changes.
- **Given** any tier
  **When** the quantity is 0, negative, fractional or more than 10
  **Then** the request is rejected with `VALIDATION`.

### S08: Last ticket (finished in Build 5)

- **Given** exactly 1 seat left
  **When** 50 attendees try to book it at the same moment
  **Then** exactly 1 booking succeeds, 49 get `SOLD_OUT`, and seats sold never exceeds capacity.

### S09: Cancel and refund

- **Given** a paid booking and an event 10 days away
  **When** the attendee cancels
  **Then** 100% is refunded and the seats are released once.
- **Given** an event 3 days away **Then** 50% is refunded.
- **Given** an event 1 day away **Then** nothing is refunded, but the seats are still released.
- **Given** a booking that is already cancelled or refunded
  **When** the attendee cancels again
  **Then** the request is rejected and the seats are not released a second time.

### S12: Waitlist offers

- **Given** three people on the waitlist in order A, B, C
  **When** a seat is freed
  **Then** A (not B or C) is offered it, and the seat is held for A.
- **Given** A does not accept in time
  **When** the offer expires
  **Then** the seat passes to B.

### S15: Check-in

- **Given** a QR code that was edited or made up **Then** it is rejected as invalid.
- **Given** a valid code that has already been scanned **Then** it is rejected as a duplicate and shows when it was first used.
- **Given** a booking that was refunded or cancelled **Then** its code is rejected.

## Definition of done (every story)

1. The rule works and has at least one test, including an edge case.
2. It is reachable the way a user would reach it (API, and screen where it applies).
3. The AI log has an entry for anything the AI got wrong.
4. It is merged through a pull request.


## Build 2: Search, filter and sort

### Story: Search events
As an attendee, I want to search events by name or city so that I can find events I care about.

Acceptance criteria:
- Searching "live" finds "Lagos Live", whatever the letter case.
- A search with no matches returns an empty list, not an error.
- The original list of events is never changed.

### Story: Filter events
As an attendee, I want to filter events by date range and price so that I only see events I can attend and afford.

Acceptance criteria:
- Events on the first and last day of the range are included.
- The price of an event is the price of its cheapest tier.
- Events with no date are hidden when a date range is used.
- An invalid date gives a clear error.

### Story: Sort events
As an attendee, I want to sort events by date, price or availability so that I can compare them.

Acceptance criteria:
- Sorting works in ascending and descending order.
- Events with equal values keep their original order (the sort is stable).
- Events with no date are listed last when sorting by date.
- The original list is never changed.

### Story: Reject bad event details
As an organizer, I want invalid event details rejected so that bad data never reaches attendees.

Acceptance criteria:
- An empty city gives a clear error.
- A date that is not a real date gives a clear error.
- Events can still be created without a city or date.


## Build 8: Refunds, expiry and the waitlist

### Story: Cancel a paid booking
As an attendee, I want to cancel a booking and see what I will get back first, so that I can decide before I confirm.

Acceptance criteria:
- A week or more before the event, the refund is 100%.
- From 48 hours up to a week before, the refund is 50%.
- Under 48 hours before, nothing is refunded, but I can still cancel and release my tickets.
- Once the event has started, I cannot cancel.
- The refund is shown before I confirm, and it matches what I am given.
- Cancelling twice is refused, and my seats are released only once.

### Story: Unpaid reservations expire
As an organizer, I want unpaid reservations to give their seats back, so that seats are not blocked forever.

Acceptance criteria:
- An unpaid booking expires 10 minutes after it is made, at exactly that moment.
- Its seats go back on sale, or to the waitlist.
- A paid booking never expires.
- Paying an expired booking is refused and takes no money.

### Story: Join the waitlist
As an attendee, I want to join a waitlist for a sold-out ticket type, so that I get a chance at seats that become free.

Acceptance criteria:
- Only a sold-out ticket type has a waitlist, and I can wait only once per ticket type.
- When seats become free, the person who has waited longest is offered them first.
- An offer lasts a limited time, and I can pay for it like any booking or decline it.
- If I do not pay in time, the offer passes to the next person in line.
- I can leave the waitlist while I am waiting.