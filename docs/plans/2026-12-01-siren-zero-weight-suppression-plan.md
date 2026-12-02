# Plan: suppress driver signal (siren) on a zero-weight capture

**Status:** steps 1–3 implemented; step 4 (verification) in progress; step 5
(docs + cleanup) deliberately held until the user merges/deploys this.

## Decisions (confirmed with user, 2026-12-01)

- **Scope:** signal-only. A `weightKg === 0` reading does **not** change ticket
  business logic — the ticket still opens/closes exactly as it does today
  (entrance always creates the ticket, exit closes it with `exitWeightKg: 0`).
  Only the driver signal (siren) is withheld, at the same point in
  `camera/routes.ts` where `plate_unreadable` and `weightCaptureFailed`
  already withhold it. `session-service.ts` is not touched.
- **Condition:** exactly `weightKg === 0` (not `<= 0`). No evidence the Isis
  New scale can report a negative value; adding that guard now would be an
  unneeded validation.

## Why

A weight of exactly 0 kg is a *successful* capture (`weightCaptureFailed:
false`) — the scale stabilized, the stable value just happened to be zero,
which is suspicious for a truck (loaded or empty) and currently slips through
as an ordinary reading, releasing the driver via the siren like any other
valid weight. Discussed in the previous conversation turn: the two existing
signal-withholding conditions (`plate_unreadable`, `weightCaptureFailed`) are
about an *unusable* reading; zero weight is a *usable but suspicious* one, so
it gets a third, narrower condition rather than being folded into either
existing one.

## Implementation steps

### Step 1 — entrance handler (`apps/core-service/src/camera/routes.ts`)

**Status: done.**

In the `POST /webhooks/camera/entrance` handler, extend the existing
if/else chain (around the comment block starting "Signaled only after
handleEntranceReading above has returned"):

```ts
if (result.kind === 'plate_unreadable') {
  request.log.warn(...);
} else if (weightCaptureFailed) {
  request.log.warn(...);
} else if (weightKg === 0) {
  request.log.warn(
    { plate: event.rawPlate },
    'camera: entrance weight captured as zero, withholding driver signal — truck held pending manual intervention',
  );
} else {
  await options.driverSignalAdapter.signalDriver('in');
}
```

`weightKg` is already destructured from `scaleResult` earlier in the handler
— no new variable needed.

### Step 2 — exit handler (`apps/core-service/src/camera/routes.ts`)

**Status: done.**

Same change, mirrored, in the `POST /webhooks/camera/exit` handler's
matching if/else block (same `weightKg` already in scope).

### Step 3 — tests (`apps/core-service/src/camera/routes.test.ts`)

**Status: done.**

Add, alongside the existing `weightCaptureFailed`/`plate_unreadable` signal
tests:
- Entrance with a stable `weightKg: 0` reading: ticket is still opened
  (`kind: 'ticket_opened'`, `entryWeightKg: 0`), `driverSignalAdapter.signalDriver`
  is **not** called, a warning is logged.
- Exit with a stable `weightKg: 0` reading against an existing `OPEN`
  ticket: ticket is still closed (`kind: 'ticket_closed'`, `exitWeightKg: 0`),
  signal **not** called, warning logged.
- No regression: a non-zero weight still signals normally (should already be
  covered by existing tests — just confirm after the change).

### Step 4 — verify

**Status: done.** `lint`/`typecheck`/`build` clean for `core-service` (and
`lint`/`typecheck` clean for the other workspaces, confirmed before a
background-memory-pressure kill cut that particular run short). `test`:
491/492 for `core-service` (includes the 2 new tests from Step 3), the one
failure being the already-documented pre-existing cold-start `GET /health`
flake (an earlier run of the same suite instead flaked on
`weighing-stream.test.ts` — same pre-existing flakiness, different test,
confirming it's not caused by this change). `print-bridge`/`scale-bridge`
also flaked on their own `GET /health` test inside the Alpine container,
but per CLAUDE.md that container isn't their authoritative verification
environment anyway (native Windows is) and neither was touched by this
change.

`core-service` ships in the Docker image, so verify via the Alpine
container per CLAUDE.md's workspace-specific verification rule:

```
docker run --rm -v "$(pwd):/app" -w /app node:24-alpine sh -c \
  "apk add --no-cache python3 make g++ && npm install && npm run lint && npm run typecheck && npm run test && npm run build"
```

(prefix with `MSYS_NO_PATHCONV=1` on Git Bash).

### Step 5 — document and clean up

**Status: not started.**

- Add a dated entry to `CLAUDE.md`'s "Project status" section describing the
  change, matching the convention of every prior entry in that file.
- Delete this plan file once the change is merged, per CLAUDE.md's
  development-workflow rule (per-feature plans are working documents, not
  permanent docs).

## Explicitly out of scope

- No change to `session-service.ts` or any `EntranceResult`/`ExitResult`
  kind.
- No new audit-log action or `raw_events` field — the zero value is already
  visible in the existing `scale` raw event (`weightKg: 0,
  weightCaptureFailed: false`) and on the ticket record itself.
- No `weightKg < 0` handling.
