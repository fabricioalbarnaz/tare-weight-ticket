# Plan: DB-backed config table, siren on/off switches, "Configuração" admin tab

**Status:** steps 1–7 implemented and verified. Step 8 (docs + cleanup)
deliberately held until the user merges/deploys this.

## Decisions (confirmed with user, 2026-12-01)

- **Table shape:** generic key-value — `system_config(key, value, updated_at)`,
  one row per named config. Extensible for future configs with no schema
  migration (just a new row). Boolean values stored as the text `'true'`/
  `'false'`, parsed by a small helper.
- **Default when a key has no row:** `false` (disabled). **This is a real
  production behavior change on deploy, not just a new optional feature** —
  every existing install stops signaling the driver (both directions) the
  moment this ships, until an admin visits the new "Configuração" screen and
  turns each one on. Confirmed explicitly with the user despite the
  alternative (default `true`, preserving today's behavior) being flagged
  as the safer-sounding option. Do not quietly "fix" this to default `true`
  — it was a deliberate choice.
- **Permission:** admin-only, same pattern as "Usuários" (`RequireAdmin` on
  the frontend route, `requireAdmin` preHandler on the backend route, no nav
  link shown to an operator).
- **Change tracking:** none beyond the row's own `updated_at` — no separate
  audit log table for this.
- **API/UI surface stays typed and narrow for now:** even though the table
  itself is generic, `GET`/`PATCH /api/admin/config` and the "Configuração"
  page only ever read/write the two named fields below — not a generic
  key-value editor. Revisit only if/when more configs are actually added.

## What's being added

- A new DB table holding exactly two keys for now: `siren_in_enabled`,
  `siren_out_enabled` (both boolean).
- When a flag is `false`, the driver signal for that direction is **never**
  sent — this check short-circuits ahead of the three existing withholding
  conditions in `camera/routes.ts` (`plate_unreadable`, `weightCaptureFailed`,
  `weightKg === 0`), it doesn't interact with them.
- A new, admin-only "Configuração" tab in the Admin UI with two toggles.

## Why a new config mechanism instead of the existing env-var pattern

Every other config in this system (`CAMERA_DUPLICATE_PLATE_DEBOUNCE_MS`,
`MIN_CONFIDENCE_LEVEL`, etc.) is an env var, fixed at container start,
changeable only by editing `.env`/`docker-compose.yml` and restarting. The
user explicitly asked for this one to be editable from a new Admin UI
screen at runtime, which env vars can't do — hence a DB table instead.

## Implementation steps

### Step 1 — schema + migration

**Status: done.** Migration `0006_workable_chat.sql`.

`apps/core-service/src/db/schema.ts`: add

```ts
export const systemConfig = sqliteTable('system_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});
```

Generate the migration with the repo's existing drizzle-kit script (check
`apps/core-service/package.json` for the exact command, following the
style of the existing `0001`–`0004` migrations). No seed `INSERT` needed —
a missing row means "disabled", so the table starts empty.

### Step 2 — system-config repository (backend)

**Status: done.**

New module `apps/core-service/src/system-config/repository.ts`, following
the `createXRepository(db)` pattern used by `tickets/repository.ts` /
`admin/user-repository.ts` / truck repository:

```ts
interface SirenConfig {
  sirenInEnabled: boolean;
  sirenOutEnabled: boolean;
}

interface SystemConfigRepository {
  getSirenConfig(): SirenConfig;
  updateSirenConfig(patch: Partial<SirenConfig>): SirenConfig;
}
```

- `getSirenConfig`: reads `siren_in_enabled`/`siren_out_enabled` rows,
  defaults each to `false` when its row doesn't exist.
- `updateSirenConfig`: upserts only the keys present in `patch` (so a
  PATCH touching only one flag leaves the other untouched), each with a
  fresh `updatedAt`.

Test file `system-config/repository.test.ts`, real temp-file SQLite (no
mocking), covering: defaults to `false` with an empty table; set-then-get
roundtrip; updating one key doesn't touch the other.

### Step 3 — wire into the siren gate (`apps/core-service/src/camera/routes.ts`)

**Status: done.** Test-harness note applied: `camera/routes.test.ts`'s
`beforeEach` seeds both flags to `true` so the pre-existing ~40 signal
assertions test what they already tested; dedicated tests cover each
direction's disabled case on an otherwise-normal reading.

Add `systemConfigRepository: SystemConfigRepository` (or a narrower
single-method interface) to `CameraRoutesOptions`, wired from `app.ts`.

In both the entrance and exit handlers, the config check becomes the
**first** branch, short-circuiting everything else — if disabled, none of
the existing three conditions are even relevant:

```ts
if (!options.systemConfigRepository.getSirenConfig().sirenInEnabled) {
  request.log.warn({}, 'camera: entrance driver signal disabled by config, withholding signal');
} else if (result.kind === 'plate_unreadable') {
  ...
} else if (weightCaptureFailed) {
  ...
} else if (weightKg === 0) {
  ...
} else {
  await options.driverSignalAdapter.signalDriver('in');
}
```

Mirrored in the exit handler with `sirenOutEnabled`/`'out'`.

**Important test-harness note:** `camera/routes.test.ts`'s existing ~40
assertions like `expect(driverSignalCalls).toEqual(['in'])` assume the
siren fires in the ordinary case. Since the real default is now `false`,
the test suite's shared setup (`beforeEach`/options builder) must
explicitly seed both flags to `true` so none of those existing tests
change behavior — then add new, separate tests that explicitly set a flag
to `false` and assert the signal never fires (entrance and exit each),
even with a perfectly normal reading.

### Step 4 — admin API (`apps/core-service/src/admin/routes.ts`)

**Status: done.** One correction during testing: Fastify's default AJV
config strips an unknown body field rather than rejecting it even with
`additionalProperties: false` (`removeAdditional` default) — the "rejects
an unknown field" test was adjusted to assert that actual, correct
behavior (200, field silently ignored) instead of a wrong assumption of
400.

Inside the existing `/api/admin` encapsulated context:

- `GET /config` (`preHandler: requireAdmin`) → `{ sirenInEnabled, sirenOutEnabled }`.
- `PATCH /config` (`preHandler: requireAdmin`) → body is a partial of the
  same shape (at least one field), updates via the repository, returns the
  resulting full config.

Test file additions in `admin/routes.test.ts`: GET/PATCH happy path, 403
for an operator session, PATCH with an invalid/missing body.

### Step 5 — shared wire types (`packages/shared`, if this project's
convention calls for it here)

**Status: done.** Confirmed `packages/shared` only holds the
core-service/print-bridge wire contract (just `printing.ts`) — the admin
API has no shared-types package at all; `admin-ui` keeps its own local
copy of every admin API shape in `apps/admin-ui/src/api/types.ts`. Added
`SirenConfig`/`UpdateSirenConfigPayload` there, matching that existing
pattern exactly (no `packages/shared` change).

### Step 6 — Admin UI "Configuração" tab

**Status: done.**

- `apps/admin-ui/src/api/client.ts`: `getSystemConfig()` / `updateSystemConfig(patch)`.
- `apps/admin-ui/src/api/mocks/handlers.ts`: MSW handlers for
  `GET`/`PATCH /api/admin/config` (so `VITE_API_MODE=mock` keeps working).
- New page `apps/admin-ui/src/pages/ConfigPage.tsx`: loads the current
  config, renders two toggles (siren in / siren out), each saving
  immediately on change via `PATCH` (no separate "Save" button — simplest
  option, consistent with the immediate-effect "Ativar" pattern elsewhere
  in this UI).
- `AppRoutes.tsx`: new route `/config` inside the existing `RequireAdmin`
  block.
- `AppShell.tsx`: new `NAV_LINKS` entry, `{ to: '/config', labelKey:
  'nav.config', adminOnly: true }`.
- i18n: add the new strings to `pt-BR.json` (and `en.json` if present).
- Test file `ConfigPage.test.tsx`: loads and displays current state,
  toggling calls PATCH and reflects the new state, route is inaccessible
  to an operator session.

### Step 7 — verify

**Status: done.** Ran scoped per-command (lint+typecheck together, then
build, then test per workspace) rather than one combined command, both to
reduce memory pressure after an earlier unrelated run got killed by the
harness for low system memory, and because that's exactly what happened
again mid-way through this step (a background test rerun was killed once,
then succeeded on retry). Final results:
- `lint`: clean (only the 2 pre-existing unrelated warnings).
- `typecheck`: clean, all 5 workspaces.
- `build`: clean, all 5 workspaces.
- `test` `core-service`: 500/501 — the 1 failure is the already-documented
  pre-existing cold-start `GET /health` flake.
- `test` `admin-ui`: 59/59, including the 2 new `ConfigPage.test.tsx`
  tests.

### Step 8 — document and clean up

**Status: not started.**

- Add a dated entry to `CLAUDE.md`'s "Project status" section — **must
  call out the default-`false`/behavior-change-on-deploy point explicitly**,
  the same way the WAL incident and other behavior-affecting changes are
  flagged in that file's history.
- Delete this plan file once merged, per the development-workflow rule.

## Explicitly out of scope

- No generic key-value editor UI — the "Configuração" page only ever
  exposes the two named siren fields.
- No audit-log table for config changes (just the row's own `updatedAt`).
- No caching layer for the config read inside the camera webhook handlers
  — read straight from SQLite on every request, consistent with this
  system's low volume (~200 trucks/day) and its existing non-goals around
  avoiding unneeded infrastructure.
- No change to `session-service.ts` or ticket business logic — this is a
  signal-gate-only change, same scope rule as the zero-weight plan before
  it.
