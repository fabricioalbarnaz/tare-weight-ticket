# Discard reading on weight-capture failure (2026-12-11)

**Status: implemented, verified, not yet committed/merged.** All steps
below are done. Delete this file once committed and merged, per the
repo's development-workflow rule.

## Decision

Today, when the scale read for an entrance/exit reading fails to produce a
valid weight (`ScaleReadResult.weightCaptureFailed === true` —
`failureReason` one of `connect_error`/`connect_timeout`/`socket_error`/
`stability_timeout`), `SessionService` still does *something* with a ticket
in every case: opens one, closes one (with a null weight), leaves one open
with an audit note, or flags an `ANOMALY`. "No valid weight" already
includes the below-minimum-weight case: `dgn-frame-parser.ts`'s
`minValidWeightKg` gate (default 500kg, `SCALE_MIN_VALID_WEIGHT_KG`) never
lets a reading below that threshold count toward stability, so it never
resolves as `stable: true` — it always surfaces upstream as a
`stability_timeout` capture failure, same as a real hardware timeout. No
separate handling is needed for "too light" vs. "timed out" — they're
already the same signal by the time `SessionService` sees them.

New rule, confirmed with the user for every case that currently creates,
closes, or flags a ticket on a failed capture: **discard the event
instead.** No ticket opened, no ticket closed, no `ANOMALY` flagged, no
audit entry on an existing ticket — only a `camera_entrance`/`camera_exit`
+ `scale` raw-event pair is recorded (no linked ticket), the same way every
other discarded reading already works (`duplicate_plate_read`,
`no_matching_ticket_for_exit`, `too_soon_after_entry`, `preempted_by_new_plate`).

This collapses five distinct branches in `session-service.ts` into one
early-exit rule, confirmed one by one with the user:

| # | Today | Direction | Decision |
|---|---|---|---|
| A | Opens a new `OPEN` ticket with `entryWeightKg: null`, `entryCaptureFailed: true` | entrance, no tare match | Discard (explicitly requested) |
| B | Creates + immediately closes a ticket via the matched internal-truck tare, `entryWeightKg: null` | entrance, tare match | Discard (confirmed) |
| C | Creates + immediately closes a ticket via the matched tare, `exitWeightKg: null` | exit, exact tare match | Discard (confirmed) |
| D | Leaves the existing `OPEN` ticket open, but appends an `exit_capture_failed` audit entry to it | exit, exact `OPEN` ticket match | Discard (confirmed) — no audit entry either, ticket left completely untouched |
| E | Flags a new `ANOMALY` ticket | exit, no match at all (re-weigh/tare-deduction/`OPEN`-ticket-deduction all already skip when the capture failed) | Discard (explicitly requested) |

Because the re-weigh/tare-deduction/`OPEN`-ticket-deduction checks already
refuse to run when `weightCaptureFailed` is true (`input.weightCaptureFailed
? undefined : ...` at the existing re-weigh, tare-deduction, and
`OPEN`-ticket-deduction call sites), there is no sixth case — every path a
failed capture could reach is one of A–E above. That means the fix is a
single early check at the top of `handleEntranceReading` and
`handleExitReading`, before any tare/ticket lookup: if
`input.weightCaptureFailed`, record the discard and return — never reach
the tare/ticket resolution logic at all.

## Out of scope / explicitly unchanged

- **`preempted` failure reason.** Never reaches `SessionService` — camera
  routes.ts's `checkPreempted` already intercepts and discards it before
  calling `handleEntranceReading`/`handleExitReading`. Unaffected by this
  change, not re-verified here.
- **Driver-signal gating in `camera/routes.ts`.** Already withholds the
  signal whenever `weightCaptureFailed` is true, independent of what
  `SessionService` returns. No change needed.
- **`toResponseBody`, `emitWeighingResult`, the printing-trigger checks in
  `camera/routes.ts`.** All keyed generically off `result.kind`/`'ticket' in
  result` — a new kind with no `ticket` field is handled correctly with no
  code change (verified by reading `toResponseBody`'s implementation).
- **Pre-capture gates** (`checkNoResolvableExitCandidate`,
  `checkTooSoonAfterEntry`, debounce checks). These run *before* the scale
  read and don't know about `weightCaptureFailed` — untouched.
- **`TICKET_AUDIT_ACTIONS.ENTRY_CAPTURE_FAILED` / `EXIT_CAPTURE_FAILED` /
  `ANOMALY_FLAGGED` constants, the `entryCaptureFailed`/`exitCaptureFailed`
  schema columns, and the `ANOMALY` ticket status itself.** All stay —
  needed to render *historical* data already in production (existing
  tickets/audit rows) and the Admin UI's manual-correction flow for
  existing `ANOMALY` tickets. Only the five call sites that currently
  *create* these going forward (A–E above) are removed; nothing reads
  these as dead after the change except those five call sites.
  `repo.flagAnomaly` has no other production caller, confirmed by grep —
  removing its one call site doesn't orphan anything else.

## Implementation steps

**Status: done.** Deviations from the original plan, discovered while
implementing:

- `camera/routes.ts` needed **no changes at all** — confirmed by reading
  `toResponseBody`, the driver-signal `else if` chain, and the
  printing-trigger checks, all keyed generically off `result.kind`/
  `'ticket' in result`.
- `core-service/src/camera/weighing-events.ts` has its **own** copy of the
  `WeighingOutcome` union (the one that actually flows through
  `emitWeighingResult`/the SSE stream) — a second one to update, alongside
  the admin-ui copy in `useWeighingEvents.ts`. Typecheck caught both.
- The admin-ui's `LiveWeighingPanel.tsx` already had a *generic* fallback
  (`!event.ticket && event.weightCaptureFailed` → alert;
  `!CLOSING_OUTCOMES.has(outcome) && weightCaptureFailed` → the
  `entryCaptureFailed` message) that silently caught the new outcome too —
  but always with the **entrance** wording, even for an exit failure. Added
  an explicit `reading_weight_capture_failed` branch that picks
  `entryCaptureFailed` vs. `exitCaptureFailed` by `event.direction`, instead
  of relying on that generic (and, for this one outcome, direction-wrong)
  fallback.
- `reading_no_matching_ticket` (the 2026-11-23 precedent this plan meant to
  mirror) turned out to have **no admin-ui handling at all** — it's a
  pre-capture discard, so `emitWeighingResult` is never even called for it.
  Our new outcome *is* emitted (the scale capture was attempted and failed,
  after `emitPlateReceived`), so there was nothing to mirror; the UI work
  above was added fresh instead.
- `ExitResult`'s `exit_capture_pending` kind and its handling in
  `LiveWeighingPanel.tsx`/`useWeighingEvents.ts`/`weighing-events.ts` are now
  dead (no code path returns it any more) but were left in place —
  removing them wasn't in the original plan's scope and carries no
  behavioral risk either way.
- Added two internal-truck tests that didn't exist before in either
  direction with a failed capture (`session-service.test.ts`): case B
  (entrance-tare) already had one to update; case C (exit-tare) had none,
  so one was added.

1. **`core-service/src/tickets/session-service.ts`**
   - Add `{ kind: 'reading_weight_capture_failed' }` to both the
     `EntranceResult` and `ExitResult` unions (no `ticket` field, same
     shape as `plate_unreadable`).
   - In `handleEntranceReading`, right after the unreadable-plate check and
     before `resolveActiveTare`, add the early-exit: if
     `input.weightCaptureFailed`, call `repo.recordRawEvent('camera_entrance',
     { ...cameraRawPayload(input, plate), discarded: 'weight_capture_failed' })`
     and `repo.recordRawEvent('scale', { direction: 'entrance', weightKg:
     input.weightKg, weightCaptureFailed: true, failureReason:
     input.failureReason, waitedMs: input.waitedMs, discarded:
     'weight_capture_failed' })`, then return `{ kind:
     'reading_weight_capture_failed' }`.
   - Mirror the same early-exit in `handleExitReading` (right after its own
     unreadable-plate check, before the `exactTare` lookup), using
     `camera_exit` as the source.
   - Remove the now-unreachable `input.weightCaptureFailed ? X :
     ENTRY_CAPTURED` / `EXIT_CAPTURED` ternaries and the `entryCaptureFailed:
     input.weightCaptureFailed` / `exitCaptureFailed: input.weightCaptureFailed`
     fields at the five old call sites (A–E) — they're always the non-failed
     branch now, so simplify to the plain value rather than leave a dead
     conditional.
   - Simplify the `input.weightCaptureFailed ? undefined : ...` guards on
     the re-weigh candidate, tare-deduction, and `OPEN`-ticket-deduction
     lookups the same way (always falls to the unguarded expression now) —
     and drop the "a failed capture never qualifies" comments next to them,
     since that's enforced one level up now.
   - Update the resolution-order comment near the top of `handleExitReading`
     (currently: "exact tare, exact OPEN ticket, re-weigh, tare-deduction,
     OPEN-ticket-deduction, ANOMALY") to mention the new capture-failure
     short-circuit runs first.

2. **Tests — `core-service/src/tickets/session-service.test.ts`**
   - Replace the existing assertions for cases A–E (entrance capture
     failure opens a ticket; tare-match entrance/exit capture failure
     closes one with a null weight; exit capture failure on an existing
     `OPEN` ticket logs `exit_capture_failed`; exit capture failure with no
     match flags `ANOMALY`) with assertions that no ticket is created/
     closed/modified and the result is `{ kind:
     'reading_weight_capture_failed' }`, with a `discarded:
     'weight_capture_failed'` raw event recorded instead.

3. **Tests — `core-service/src/camera/routes.test.ts`**
   - Update any test currently expecting a ticket in the camera webhook
     response body when the scale read fails, to expect
     `{ kind: 'reading_weight_capture_failed' }` with no `ticketId`.
   - Confirm (likely already true, no code change needed) that the driver
     signal is still withheld and nothing is printed.

4. **Admin UI live panel** (`apps/admin-ui/src/lib/useWeighingEvents.ts`,
   `components/operation/LiveWeighingPanel.tsx`,
   `i18n/locales/pt-BR.json` / `en.json`)
   - Add a label/handling for the `reading_weight_capture_failed` outcome,
     mirroring how `reading_no_matching_ticket` was added.

5. **Verification** — per `CLAUDE.md`, `core-service`/`admin-ui` are
   verified via the Alpine container (`lint`/`typecheck`/`test`/`build`
   across workspaces), not native Windows.

6. Once merged, delete this plan file (per the repo's development-workflow
   rule) and add a dated note to `CLAUDE.md`'s project-status section.

## Open implementation-detail choices (not business rules, decided here)

- Discard reason string: `'weight_capture_failed'` (snake_case, matching
  `duplicate_plate_read`, `no_matching_ticket_for_exit`, etc.).
- Response kind: `'reading_weight_capture_failed'` (matching
  `reading_no_matching_ticket`, `reading_too_soon_after_entry`).
- No new env var/feature flag — this replaces the old behavior outright,
  per the request for a simple implementation with no unneeded validation.
