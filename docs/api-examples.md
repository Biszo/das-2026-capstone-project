# API examples

Start the server in one terminal with `npm start` and leave it running. Run the commands below in a second terminal. On Windows use `curl.exe`. On macOS or Linux use `curl` and put the JSON after `-d` instead of piping it in.

The data lives in memory, so it resets every time the server restarts. Run the examples in order on a fresh server: the first event is `evt_1`, and the bookings are `TKT-000001` and `TKT-000002`.

Every error has the same shape: `{ "error": { "code": "...", "message": "..." } }`.

## 1. Check the server
```
curl.exe -i -s http://localhost:3000/health
```
Expected: `200` and `{"status":"ok"}`.

## 2. Create an event (a draft)
```
'{"name":"Lagos Live","city":"Lagos","date":"2026-12-20","tiers":[{"name":"General","priceKobo":500000,"capacity":2}]}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events
```
Expected: `201` and an event with `"id":"evt_1"` and `"published":false`.

## 3. Publish it
```
curl.exe -i -s -X POST http://localhost:3000/events/evt_1/publish
```
Expected: `200` and `"published":true`.

## 4. List, search and sort published events
```
curl.exe -i -s "http://localhost:3000/events"
curl.exe -i -s "http://localhost:3000/events?city=lagos&sort=price&direction=desc"
```
Query options: `text`, `city`, `from`, `to`, `minPriceKobo`, `maxPriceKobo`, `sort` (`date`, `price` or `availability`) and `direction` (`asc` or `desc`). Expected: `200` and a list.

## 5. Get one event
```
curl.exe -i -s http://localhost:3000/events/evt_1
```
Expected: `200`.

## 6. Book tickets
```
'{"attendeeName":"Ada","tierName":"General","quantity":1}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings
```
Expected: `201` and `"status":"pending"` with reference `TKT-000001`.

## 7. Get a booking
```
curl.exe -i -s http://localhost:3000/events/evt_1/bookings/TKT-000001
```
Expected: `200`.

## 8. Pay (mock payment, no real money)
```
'{"cardNumber":"4242424242424242"}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings/TKT-000001/pay
```
Expected: `200` and `"status":"paid"`.

## 9. A declined card
First make a second booking:
```
'{"attendeeName":"Bayo","tierName":"General","quantity":1}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings
```
Then pay with the test card that is always declined:
```
'{"cardNumber":"4000000000000002"}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings/TKT-000002/pay
```
Expected: `402` and code `PAYMENT_DECLINED`. The booking stays `pending`.

## 10. Cancel an unpaid booking
```
curl.exe -i -s -X POST http://localhost:3000/events/evt_1/bookings/TKT-000002/cancel
```
Expected: `200`, `"seatsReleased":1` and status `cancelled`.

## 11. Things that must be refused
Pay a cancelled booking. Expected: `409`, code `INVALID_TRANSITION`.
```
'{"cardNumber":"4242424242424242"}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings/TKT-000002/pay
```
Cancel a paid booking (refunds arrive in Build 8). Expected: `409`, code `REFUND_REQUIRED`.
```
curl.exe -i -s -X POST http://localhost:3000/events/evt_1/bookings/TKT-000001/cancel
```
Book more seats than remain. Expected: `409`, code `SOLD_OUT`.
```
'{"attendeeName":"Chika","tierName":"General","quantity":2}' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events/evt_1/bookings
```
Send broken JSON. Expected: `400`, code `BAD_JSON`.
```
'{"name": ' | curl.exe -i -s -X POST -H "Content-Type: application/json" -d "@-" http://localhost:3000/events
```
Ask for something that does not exist. Expected: `404`, code `NOT_FOUND`.
```
curl.exe -i -s http://localhost:3000/events/evt_99
```