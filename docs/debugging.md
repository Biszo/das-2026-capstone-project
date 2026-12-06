# Debugging write-up: the refund test that failed with 0 instead of 100

## What I saw
After adding the refund policy, npm test showed 127 passing and 1 failing:
"an event with no date gives a full refund" failed with `0 !== 100`. The refund function
passed all its boundary tests (7 days, 48 hours, the event starting), so it was only this one
test.

## How I reproduced it
The failure happened on every run, and only this test failed. That meant it was not random
and not the refund function in general.

## What I guessed, and how I checked
1. The function might return 0 for an event with no date. I read the function: with no date it
   returns a full refund before it looks at the clock. That did not explain a 0.
2. The answer 0 is what the function returns when the event has already started. So the test
   might be passing a real date by accident.
3. I looked at the test's helper. It was written as
   `refund(now, totalPriceKobo = 500000, eventDate = EVENT_DATE)`. JavaScript uses a default
   value whenever the argument is `undefined`, so `refund(START, 500000, undefined)` quietly
   used the real date. With `now` set to the start time, the event counted as started, giving 0.

## Root cause
The test was wrong, not the function. A default parameter replaced the `undefined` I meant to
pass as "no date".

## The fix
I changed the test to call `refundFor` directly, without the helper, so no default value could
be filled in. All 128 tests passed.

## What I learned
- When one test fails and the tests around it pass, suspect the test first.
- A default parameter turns `undefined` into a real value, so `undefined` and `null` behave
  differently in a helper that has defaults.
- The number in the failure (0) was a clue: I asked "what else returns 0?" and that led to the
  cause.