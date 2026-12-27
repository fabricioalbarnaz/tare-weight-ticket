# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Phases 0–6 are complete and merged into `main`: PR #1 (Phase 0 scaffolding +
Phase 1 domain core), PR #2 (Phases 2–5 together: scale TCP integration,
camera webhooks, driver-signal relay adapter, and the print bridge), PR #3
(Phase 6 Admin UI frontend), PR #4 (Phase 6 admin backend API), PR #5
(real Hikvision ANPR camera payload + Isis New scale serial field
diagnostics/docs), a first provisional Isis New DGN scale integration, and
the software-only half of Phase 7 packaging prep — all three committed
directly to `main` (2026-10-20, no PR). See the
master plan's §11 "Implementation notes from completed phases" for the
design decisions made along the way (most notably: `entryAt` is nullable to
support `ANOMALY` tickets created from an exit-without-entrance event, scale
timeouts are handled by the same entrance/exit handlers rather than a
separate code path, each handler runs inside one SQLite transaction, and the
driver signal fires right after every scale read except a failed weight
capture — that one case deliberately withholds the signal instead (reversed
2026-10-27 from an earlier "always signal, truck never stuck" rule once
field reports showed it was letting an unrecoverable missing weight through
silently; see master plan §5 "Scale read timeout" and §11 for the full
history).

In short: `core-service` has a Drizzle/SQLite schema and migrations
(`src/db/`), a ticket repository (`src/tickets/repository.ts`) with tables
already in place for admin work (`ticketAuditLog`, `rawEvents`,
`adminUsers`), and a session service (`src/tickets/session-service.ts`)
implementing every business rule from the master plan's §5, all backed by
real temp-file SQLite DBs in tests (no mocking the DB). `src/scale/` has a
TCP client with stability-wait logic now against a **real** (but explicitly
provisional) `dgn-frame-parser.ts` for the Digi-Tron Isis New's DGN serial
protocol — see `docs/runbooks/isis-new-serial-setup.md` and the master
plan's §11; the state-byte
semantics and the stability/burst-guard rule are documented assumptions,
not a vendor-confirmed spec (master plan §7, §11). A new native
`apps/scale-bridge` app (outside Docker, same placement as `print-bridge`)
owns the physical COM port and relays it to `core-service` over TCP via
the `serialport` package — `core-service`'s TCP client/`SCALE_HOST`/
`SCALE_PORT` just point at it, unchanged structurally. `src/camera/` has the
entrance/exit webhook routes against the **real** Hikvision ANPR
`multipart/form-data` + `anpr.xml` payload (confirmed vendor format,
swapped in from the earlier generic JSON placeholder — master plan §7 item
3, §11). `src/driver-signal/` has a generic HTTP-relay adapter (real relay hardware
still unchosen). `apps/print-bridge` (native, **not** containerized — USB
access from Docker on Windows is unreliable) exposes `POST /print`,
building ESC/POS bytes and sending them through a pluggable
`PrinterTransport` (currently a placeholder that writes jobs to a file — no
printer hardware or `usbipd-win` spike yet). `core-service/src/printing/`
wraps that with a `PrintService` (single-print guarantee via `printed_at`,
manual reprint via `POST /tickets/:id/reprint`). The wire contract between
the two apps lives in `packages/shared`.

**Decision (2026-10-13):** finishing the remaining real hardware
integrations (relay hardware) is deferred to Phase 7 (per-PC deployment),
done on-site once we have physical access to the equipment — see master
plan §7. The camera payload and scale protocol items of that same decision
are **no longer deferred** — camera was implemented and merged once the
real vendor format was confirmed (PR #5, 2026-10-19); the scale protocol
now has a first provisional implementation (2026-10-20, merged into
`main`), both ahead of Phase 7, per the master plan §7 update. The
scale work is explicitly **not** a production sign-off (byte semantics
unconfirmed by DIGI-TRON) — the on-site validation checklist in the
runbook is still open.

**Phase 7 packaging prep (2026-10-20):** the half of Phase 7 that doesn't
need the definitive PC is also done ahead of schedule — Core Service now
actually serves the Admin UI static build (it never did before, despite
that being the documented architecture since Phase 0), `docker/docker-compose.yml`
is finalized for production (`restart: always`, a healthcheck, a required
`.env`), `scripts/windows-service-*.ps1` register `print-bridge`/
`scale-bridge` as auto-starting/auto-restarting Windows services via NSSM,
and `docs/runbooks/per-pc-deployment.md` walks through the install with
every still-hardware-dependent value (COM port, camera IPs, relay
hardware) flagged as an explicit on-site placeholder. See master plan §9
and §11.

Phase 6 (Admin UI) is fully merged: the **frontend** (`apps/admin-ui`:
React/Vite SPA, auth, dashboard, manual edit/create/reprint flows with
mandatory reason notes, hardware status panel, historical search, i18n
pt-BR/en, PR #3) against Mock Service Worker fixtures, and the **backend
admin API** (`core-service/src/admin/`, PR #4) — see master plan §11 for
the design decisions (bcryptjs + `@fastify/cookie`/`@fastify/session` for
auth, session plugins registered only inside the `/api/admin` encapsulated
context; new repository queries `listTickets`, `listUnresolvedEvents`,
`findAuditLogByTicketId`, `correctExit`, `findLastEventTimestamp`; a
`createdByAdmin` flag on manual ticket creation; `ScaleClient`,
`DriverSignalAdapter`, and `PrintClient` each grew a `getStatus()`/
`checkHealth()` method feeding `GET /api/admin/status`). The Admin UI
needed zero code changes to work against the real backend — just
`VITE_API_MODE=proxy` instead of `mock`. No real hardware to test the
Admin UI's own integration page against yet (that's Phase 7, on-site).

**Incident & fix (2026-10-31): SQLite writes silently stopped reaching
disk after a routine container restart.** On this install, a `docker
compose up -d core-service` done the night before (2026-10-29, to pick up
PR #6's migration) left the running container's SQLite connection unable
to durably persist any further write — `core-service` kept responding
`200 OK` to every camera/scale webhook and the Admin UI kept showing
correct data (served from that same live connection's own view), but
`data/tare.sqlite` on disk hadn't gained a single new row in ~35 hours
(52 tickets' worth of real truck traffic, discovered while investigating
why one specific ticket was missing its entrance weighing). Root cause:
`src/db/client.ts` had `journal_mode = WAL`, which requires shared-memory
(mmap) coordination between SQLite connections — **this specific
install's** `docker/docker-compose.yml` bind-mounts a Windows host folder
(`../data`) into the Linux container, and that bind-mount boundary (Docker
Desktop on Windows, WSL2 backend) doesn't reliably support WAL's
shared-memory requirement. A fresh connection opened from a second
process could reproduce the failure on demand (`SQLITE_IOERR_SHORT_READ`)
while the original long-lived connection kept working from its own
in-process view. Fix: switched to `journal_mode = DELETE` (plain
file-lock-based journal, no shared-memory requirement) — one-line change,
test updated in `db/client.test.ts`. The 52 in-flight tickets were
recovered by exporting them live via the Admin API (the only remaining
copy) before restarting, then inserted directly into the SQLite file
while the container was stopped (bypassing business-logic side effects
like re-printing already-printed tickets), each tagged with a
`reconstructed_after_wal_incident` audit log entry. **This is a property
of how *this* install's `docker-compose.yml` mounts the data volume, not
an inherent SQLite/WAL limitation** — per the master plan's architecture,
every per-PC install uses this same Windows-bind-mount structure today, so
the fix is in the shared code and applies to all of them, but an install
that someday used a Docker named volume or a non-Windows host for this
file would not have hit this and could reasonably re-enable WAL for its
better write concurrency. See master plan §11 for more detail.

**Bug & fix (2026-11-03/04): the Admin UI's "Ativar" (activate conjunto)
button never worked, for any truck, in any version — and the test suite
couldn't catch why.** A user report of the button silently doing nothing
led first to adding error display to the (previously silent) mutation,
which then surfaced the real cause: `apps/admin-ui/src/api/client.ts`'s
`request()` helper always sent `Content-Type: application/json`, even on
bodyless `POST`s (`activateTruckConjunto`, `logout`) — Fastify 400s on
that exact combination (`FST_ERR_CTP_EMPTY_JSON_BODY`), and
`admin/routes.test.ts` never caught it because `app.inject()` doesn't add
that header unless a test explicitly sets one. Fixed in two places:
`client.ts` now only sets that header when there's an actual body, and
`app.ts` registers a custom `application/json` content-type parser that
tolerates an empty body instead of throwing, as defense in depth for any
future bodyless endpoint. While redeploying this fix, also discovered the
running production container was still on the pre-`journal_mode=DELETE`
image from *before* the incident above — i.e. that fix had been merged to
`main` for days but never actually redeployed — so this redeploy went
through the same live-data-safety procedure (Admin API export + raw file
backup first) described above. See master plan §11 for the full writeup.

**User management (2026-11-09):** the Admin UI now has two profiles,
`admin` and `operator`. An operator can only use the Operação screen, and
this is enforced server-side by a `requireAdmin` preHandler, not just by
hiding links. A "Usuários" screen lets admins create, edit, reset the
password of, and deactivate users, and every user can change their own
password. Admin-set passwords must be changed on the next login. The
session keeps only the user id and re-reads the user on every request, so
deactivation applies immediately. `db:seed-admin` remains the
locked-out-install recovery path. See master plan §11 "User management".

**Scale read preemption (2026-11-10):** a camera reading with a readable
plate different from the one the scale is currently capturing (or has
queued) now stops that older capture immediately and discards its reading
entirely (no ticket/signal/print — only a `raw_events` row flagged
`preempted_by_new_plate`), then weighs the new plate. Unreadable plates and
same-plate re-reads never preempt. Prevents the "exit retry loop steals the
next truck's weight" pattern in `docs/runbooks/known-ticket-failure-patterns.md`.
See master plan §5/§11.

**ANPR confidence storage (2026-11-10):** every camera `raw_events` row now
also stores the Hikvision ANPR engine's `confidenceLevel` and
`plateCharBelieve` alongside `readPlate`, for later triage of misreads.
Deployed 2026-11-10, confirmed in production against a real reading
2026-11-11. See master plan §7/§11.

**Ticket list sort order (2026-11-12):** `listTickets` orders by
`updatedAt desc` (secondary key `id desc`) instead of creation order, so a
ticket that just had an exit, correction, or reprint surfaces near the top
of the dashboard/operator screens instead of staying buried under newer
tickets. Query-ordering change only, no schema/API change.

**Same-plate duplicate camera read debounce (2026-11-12):** a second
entrance (or second exit) read for the **same plate** within a configurable
window (`CAMERA_DUPLICATE_PLATE_DEBOUNCE_MS`, default 2 minutes) is
discarded — logged to `raw_events` as `discarded: 'duplicate_plate_read'`,
never touching a ticket, the scale, or the driver signal. Scoped per plate
*and* per direction, so it never interacts with the existing global
post-release debounce or the different-plate preemption rule. Unreadable
plates never debounce and are never debounced against. See master plan
§5/§11.

**Exit re-weigh correction (2026-11-12):** an exit read with no matching
`OPEN` ticket for the plate, but a `CLOSED` ticket for that same plate whose
exit was within a configurable window (`EXIT_REWEIGH_WINDOW_MS`, default
2h), now reuses that ticket's entry weight/time to create a new, already-closed
ticket with the fresh exit weight — a deliberate, narrowly-scoped exception
to the "never guess on exit" rule, for the real-world case of a truck
re-entering through another gate to correct its load. Both tickets
cross-reference each other (`reweighOfTicketId`/`reweighedByTicketId`,
migration `0003_petite_longshot.sql`) and are each audit-logged
(`REWEIGH_CREATED`/`REWEIGHED`). See master plan §5/§11.

**Redeploy (2026-11-12):** the three features above plus the ANPR
confidence storage note's deploy were verified together via the Alpine
container (`lint`/`typecheck`/`build` clean; `test` 379/380, the one
failure being the already-documented pre-existing cold-start `/health`
flake) and deployed to this production install. Live `tare.sqlite` backed
up online (`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261112/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261112` before
rebuilding. Post-deploy: container healthy, migration applied
(`reweigh_of_ticket_id`/`reweighed_by_ticket_id` columns present), ticket
count unchanged (640 / last id 645), no errors in startup logs.

**Entrance stops overwriting an open ticket (2026-11-14):** reverses the
original last-write-wins entrance rule — a second entrance reading for a
plate that already has an `OPEN` ticket now always opens a brand-new
`OPEN` ticket instead of overwriting it. An exit still closes an `OPEN`
ticket for the plate, now picking the **most recently opened** one if more
than one exists; an older `OPEN` ticket left behind stays open
indefinitely, with no automatic flag or cleanup — resolved manually by an
admin like any other stuck ticket, confirmed acceptable with the user. The
`ENTRY_OVERWRITTEN` audit action, the `ticket_retriggered`
`EntranceResult`/`WeighingOutcome` kind, and the `isRetrigger` audit-log
field are all removed — there's no overwrite case left to log differently
from a plain `entry_captured`. See master plan §5/§11.

**Redeploy (2026-11-14):** the entrance no-overwrite change above (no
schema change, business-logic only) was verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` 381/382, the one failure being
the same already-documented pre-existing cold-start `/health` flake) and
deployed to this production install. Live `tare.sqlite` backed up online
(`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261114/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261114` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(667 / last id 672), no errors in startup logs.

**Redeploy (2026-11-15):** deployed the two admin-ui operator commits
(letting an operator view/edit/reprint a ticket, and create one manually —
no schema change, business-logic/UI only) to this production install.
Verified via the Alpine container (`lint`/`typecheck`/`test`/`build` all
clean, 383/383 tests, no flake this run). Live `tare.sqlite` backed up
online (`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261115/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261115` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(701 / last id 706), admin UI served correctly, no errors in startup logs.

**Plate-misread deduction close (2026-11-18):** implements the "suggested
fix" from `docs/runbooks/known-ticket-failure-patterns.md`'s single-
character-misread pattern, but fully automatic rather than merely
surfaced to an admin — a deliberate, user-requested, narrow exception to
"a misread/unreadable plate is never auto-corrected" (master plan §5). An
exit reading with no exact-plate `OPEN` ticket and no re-weigh candidate
now also checks `OPEN` tickets opened within `PLATE_DEDUCTION_WINDOW_MS`
(default 24h) for a same-length, single-character-different plate whose
ANPR `plateCharBelieve` confirms the misread (differing character below
95% confidence **and** at least 15 points below every other character —
the exact shape of every confidence-backed case validated in the
runbook). A match closes that ticket automatically with the exit's
weight (printed/signaled like a normal close, audited as
`closed_by_plate_deduction`); an ambiguous match (more than one
qualifying candidate) still falls through to the ordinary `ANOMALY` path,
unchanged. The two already-stuck tickets that motivated this (#744, #598)
are outside this feature's scope (both past any reasonable 24h window)
and still need manual Admin UI correction. See master plan §11 for the
full write-up.

**Plate-reliability length check removed (2026-11-18):** at the user's
explicit request, `isReliablePlateRead` (`camera/normalize.ts`) no longer
rejects a plate read for having the "wrong" character count — it used to
require both `confidenceLevel >= 80` *and* the normalized plate being
exactly 7 characters (the original guard against a truncated read scoring
high per-character confidence despite being wrong, master plan §7 item
3). Confidence alone now decides reliability. This reopens that
truncated-read failure mode by design — no replacement guard was added.
The plate-misread deduction match above is unaffected (it already
tolerates non-7-character plates by simply never matching them). See
master plan §11. **Same-day follow-up:** `MIN_CONFIDENCE_LEVEL` itself was
then lowered from 80 to **70**, also at the user's explicit request — a
further loosening of the same gate, independent of the length-check
removal.

**Redeploy (2026-11-18):** the plate-misread deduction close and the two
plate-reliability loosening commits above (no schema change,
business-logic only) were deployed to this production install. Verified
via the Alpine container (`lint`/`typecheck`/`build` clean; `test`
407/407 core-service + 15/15 print-bridge + 11/11 scale-bridge, no flake
this run). Live `tare.sqlite` backed up online (`better-sqlite3`
`.backup()`) to
`data/backup-before-rebuild-20261118/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261118` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(825 / last id 830), no errors in startup logs.

**Exit reading discarded when no ticket can be resolved (2026-11-23):** at
the user's explicit request, an exit camera reading for a plate with no
exact-plate `OPEN` ticket, no exit re-weigh candidate, and no
plate-misread deduction candidate is now discarded *before the scale is
ever read* — logged to `raw_events` (`discarded:
'no_matching_ticket_for_exit'`) and replied to with `{ kind:
'reading_no_matching_ticket' }`, with no scale capture, no driver signal,
and no ticket of any kind. This replaces the `ANOMALY` ticket this exact
scenario used to produce. Re-weigh correction and plate-misread deduction
still run with the same priority as before and are unaffected; `ANOMALY`
itself is not removed from the system — it stays reachable whenever one of
those two candidates *is* found (so the capture is attempted) but the
scale capture itself then fails, exactly as before. Implemented via a new
`SessionService.hasResolvableExitCandidate` (mirrors `handleExitReading`'s
own decision tree, without needing a captured weight) and a new
`camera/routes.ts` gate, `checkNoResolvableExitCandidate`, run before the
scale-capture call. Verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` passing for `core-service`, the
only touched workspace). See master plan §5/§11.

**Plate-misread deduction for internal trucks (2026-11-23):** at the
user's explicit request, the internal-truck active-tare lookup (on both
entrance and exit) is no longer exact-match only — if the exact lookup
fails, it now also checks whether the read plate is a single-character
misread of any truck currently holding an active tare (same
confidence-validated criteria as the existing `OPEN`-ticket
plate-misread-deduction feature, reused via a generalized
`findPlateDeductionMatch`, not duplicated). No time window (a tare is
either active now or not — confirmed with the user). A unique match
resolves exactly like an exact match, using the truck's real plate; an
ambiguous match falls through to the ordinary flow, unchanged. Full
traceability by request: new audit actions
`internal_truck_entry_via_tare_by_deduction`/
`internal_truck_exit_via_tare_by_deduction` and a new shared result kind
`ticket_closed_via_tare_by_deduction`, plus the same Admin UI exposure as
the `OPEN`-ticket deduction feature (badge, detail banner, live-panel info
line). The pre-capture exit discard gate (previous entry below) was also
updated to recognize this case, so a misread internal-truck exit is never
wrongly discarded before reaching it. Verified via the Alpine container
(core-service: `lint`/`typecheck`/`test`/`build`; admin-ui: native
`typecheck`/`test`). See master plan §5/§11.

**One-time EOD-cleanup script added to the repo (2026-11-23):** the
`scripts/close-open-tickets-20261119.cjs` script that closed every ticket
left `OPEN` for more than 2h, at the user's request, as a one-time
Windows-Task-Scheduler run on 2026-11-19 (no print/signal, audited as
`closed_by_eod_cleanup_20261119`, self-deleting its own scheduled task),
is committed here for the record only — it already ran and is not
re-executed by this or any later deploy. Required one small fix to land
cleanly: `eslint.config.js`'s existing `**/scripts/**/*.{js,mjs,cjs}`
override also now disables `@typescript-eslint/no-require-imports` for
those files, since a `.cjs` script is CommonJS by definition and `require()`
there isn't a lint mistake.

**Redeploy (2026-11-23):** the exit-no-ticket discard gate and the
internal-truck plate-misread deduction feature above (no schema change,
business-logic only) were deployed to this production install, together
with the `scripts/` lint-config fix noted above. Verified via the Alpine
container (`lint`/`typecheck`/`build` clean; `test` 431/431 core-service +
15/15 print-bridge + 11/11 scale-bridge, no flake this run). Live
`tare.sqlite` backed up online (`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261123/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261123` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(949 / last id 954), no errors in startup logs.

**Plate-misread deduction: either side can be the misread one, plus
plate-format validation (2026-11-24).** Fixes a gap found in production
(ticket #965): the 2026-11-18 deduction only ever suspected the *exit*
reading of being the misread one (checking whether its own differing
character was an outlier within that same reading); here the *entrance*
was the misread side (`RL13H28` instead of the real `RLI3H28`) and the
exit read correctly with high confidence, so no match was found and the
reading was discarded. Now `findPlateDeductionMatch`
(`tickets/plate-deduction.ts`) is one shared matcher for both the
`OPEN`-ticket and internal-truck-tare deduction paths: a recognized plate
format (Brazil old/Mercosul, Argentina old/Mercosul, Uruguay — new
`domain/plate.ts` helper `isValidPlateFormat`) decides first when exactly
one side matches one; otherwise per-character confidence at the differing
position decides, comparing **both** the entrance's stored confidence
(new `tickets.entryConfidenceLevel`/`entryPlateCharBelieve` columns,
migration `0004_tidy_ares.sql`) and the exit's incoming confidence — no
minimum margin, and an exact tie keeps the ticket's original plate rather
than discarding the reading. When the entrance turns out to be the wrong
side, the ticket's `plate` is corrected (`TicketRepository.close` gained
an optional `plate` override) before its one-time print. Internal-truck
tare-deduction now treats the registered plate as 100%-confidence ground
truth, dropping its own copy of the old single-sided threshold; this also
required reordering `handleExitReading` so both exact matches (tare, then
`OPEN` ticket) are checked before either deduction is attempted, so the
now-more-permissive tare-deduction can't steal a reading that already has
a certain, exact match. Verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` 450/452 core-service, the 2
failures being the already-documented pre-existing cold-start `/health`
and `weighing-stream` flakes; admin-ui `typecheck` clean, 50/50 passing —
one unrelated worker-startup flake on `LoginPage.test.tsx` in that same
container run). See `docs/plans/2026-11-24-bidirectional-plate-deduction-plan.md`
and master plan §5/§11.

**Redeploy (2026-11-24):** the bidirectional plate-deduction feature above
(schema change: `tickets.entry_confidence_level`/
`entry_plate_char_believe`, migration `0004_tidy_ares.sql`) was deployed to
this production install. Verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` 452/452 core-service + 15/15
print-bridge + 11/11 scale-bridge, no flake this run; admin-ui build clean
as part of the same workspace build). Live `tare.sqlite` backed up online
(`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261124/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261124` before
rebuilding. Post-deploy: container healthy, migration applied
(`entry_confidence_level`/`entry_plate_char_believe` columns present),
ticket count unchanged (975 / last id 980), no errors in startup logs.

**Unified entrance/exit event timeline (2026-11-26):** a new Admin UI
screen (`/timeline`, `TimelinePage.tsx`) and backing
`GET /api/admin/timeline` route show raw camera/scale events (accepted
and discarded) interleaved with business-decision audit log entries,
newest first, filterable by plate and a date range defaulting to the
current day. Backed by a new `TicketRepository.listTimelineEvents`
query — no schema/migration change, it only joins `rawEvents` and
`ticketAuditLog`. See master plan §11.

**Redeploy (2026-11-26):** the unified timeline feature above (no schema
change, business-logic/UI only) was deployed to this production install.
Verified via the Alpine container (`lint`/`typecheck`/`build` clean;
`test` 460/460 core-service + 15/15 print-bridge + 11/11 scale-bridge, no
flake this run; admin-ui build clean as part of the same workspace
build). Live `tare.sqlite` backed up online (`better-sqlite3` `.backup()`)
to `data/backup-before-rebuild-20261126/tare.online-backup.sqlite` and
the prior image tagged `docker-core-service:rollback-20261126` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(1055 / last id 1060), no errors in startup logs.

**Plate-normalization module, wired into the camera flow (2026-11-29).** A
new, previously-isolated module (`core-service/src/domain/plate-normalization.ts`)
is now wired into both camera webhook handlers, right after
`normalizeCameraPayload` and before any debounce/preemption check or the
scale read — so a corrected plate drives the rest of that reading's entire
flow (debounce keys, scale-preemption keying, ticket matching) exactly
like a plate the camera read cleanly. It runs on
`readQuality.readPlate`/`confidenceLevel`/`plateCharBelieve` (the
pre-reliability-filter read), not the already-gated `rawPlate`, so a
reading the existing 70%-confidence gate (`MIN_CONFIDENCE_LEVEL`,
`camera/normalize.ts`) would otherwise discard outright as unreadable
still gets a chance to be rescued first; if normalization can't fix it,
it falls through to that same discard, unchanged. The camera's own raw
event (`readQuality`, as logged to `raw_events`) is never altered by a
correction — only the business-logic plate (`rawPlate`) is replaced, so
`raw_events`/the timeline always keep a record of exactly what the camera
read, alongside whatever the system corrected it to.

The module tries four things in order, stopping at the first that
resolves the read: (1) the plate already matches a recognized format
(Brazil old/Mercosul, Argentina old/Mercosul, Uruguay —
`domain/plate.ts`'s `isValidPlateFormat`), left as-is; (2) exactly one
plate in the new `plates` table (recurring plates, ~2,207 rows
one-time-imported 2026-11-28 from the company's own historical plate
log/spreadsheet, `scripts/plates-import-20261128.sql`) differs from the
reading by exactly one character at a position the camera itself flagged
low-confidence (`<=95`); (3) a known OCR character-confusion substitution
(`O/0`, `I/1`, `B/8`, `S/5`, `Z/2`, `D/0`, `D/O`, `3/8`, `6/8` — see
`docs/Leitura de placas veiculares por câmeras com OCR.md`) at the single
lowest-confidence character turns the reading into a recognized format,
uniquely; (4) a last-resort combinatorial fallback tries every
combination of "keep as read" vs. each OCR-confusion alternative across
every low-confidence character (including ambiguous ones, e.g. trying
both `O` and `D` for a `0`), keeps only the combinations coherent with a
recognized format, and looks each of those up against the recurring-plates
table the same way as step 2 — among combinations that each uniquely
match a table entry, the fewest-swaps one wins; a tie at that same swap
count is ambiguous and nothing is corrected. Every outcome is logged
(`plate-normalization: resolved reading`, info level) with the full input
read and result for later investigation.

Two independent env-var switches gate it, both enabled by default:
`PLATE_NORMALIZATION_ENABLED` turns the whole module off completely (a
pre-reading falls straight back to the 70%-gate-only behavior that
existed before this module, with no DB query and no log line) —
the one to use if the module ever needs pulling from a production
install without a code change. `PLATE_CONFUSION_TABLE_FALLBACK_ENABLED`
only turns off step 4 above, the most speculative stage, while leaving
steps 1–3 running.

A correction (any of steps 2–4) also writes its own `plate_normalization`
`raw_events` row (new `RAW_EVENT_SOURCES` entry; no migration needed, it's
a plain `text` column) — `direction`, `readPlate` (what the camera read),
`correctedPlate`, and `correctionMethod`
(`recurring_table`/`ocr_format_fallback`/`confusion_table_fallback`).
Never linked to a ticket (there isn't one yet at that point in the
handler), so it's excluded from `GET /api/admin/unresolved-events`
unconditionally (`listUnresolvedEvents`) — it's informational, not an
unresolved reading — but shows up as its own item in the Admin UI's
timeline (`GET /api/admin/timeline`), with a dedicated badge and a
`{{readPlate}} → {{correctedPlate}} — {{method}}` detail line.

Built and reviewed interactively over several turns rather than from a
written `docs/plans/` entry beforehand (a deviation from the usual
workflow, noted here for the record). **Not validated against any
confirmed real misread from this install** — unlike the plate-misread
deduction feature, the OCR confusion-pair list and the fewest-swaps
tie-break rule come from a general OCR-literature document and reasoning
in-session, not a confirmed incident like ticket #965. **Not yet deployed
to any production install.** Verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` 490/490 core-service, no flake
this run; admin-ui `typecheck`/`build` clean, 57/57 passing).

**Driver signal (siren) withheld on a zero-weight capture (2026-12-01):** a
stable `weightKg: 0` scale reading — a successful capture, not a
timeout/error — now withholds the driver signal on both entrance and exit,
the same way `plate_unreadable` and a failed capture already do. Signal-
only: the ticket itself is unaffected and still opens/closes normally with
`weightKg: 0`; only `camera/routes.ts`'s signal gate changed
(`session-service.ts` is untouched). Zero is suspicious for any truck,
loaded or empty, and was previously releasing the driver like any other
valid weight. See `docs/plans/2026-12-01-siren-zero-weight-suppression-plan.md`
(deleted once this note was added, per the development-workflow rule
below) for the discussion and the two decisions it settled (signal-only
scope; exact `=== 0`, not `<= 0`). Verified via the Alpine container
(`lint`/`typecheck`/`build` clean for `core-service`; `test` 491/492, the
one failure being the already-documented pre-existing cold-start `/health`
flake). **Committed to `main` locally, not yet pushed or deployed to any
production install.**

**DB-backed config table + "Configuração" admin tab for siren on/off
(2026-12-01):** a new `system_config(key, value, updated_at)` table
(migration `0006_workable_chat.sql`, generic key-value so later configs
need no further migration) backs two named flags,
`siren_in_enabled`/`siren_out_enabled`, editable at runtime from a new,
admin-only "Configuração" screen (`apps/admin-ui/src/pages/ConfigPage.tsx`,
two toggles, saves immediately on change, no separate "Save" button) via
`GET`/`PATCH /api/admin/config`. Unlike every other tunable in this system
(`CAMERA_DUPLICATE_PLATE_DEBOUNCE_MS`, `MIN_CONFIDENCE_LEVEL`, etc., all
fixed env vars), the user explicitly wanted this one changeable without a
container restart. **Behavior change on deploy, confirmed with the
user:** a missing row defaults to `false` (disabled) — the new
`systemConfigRepository.getSirenConfig()` check runs first in
`camera/routes.ts`'s entrance/exit handlers, ahead of the existing
`plate_unreadable`/failed-capture/zero-weight withholding conditions, so
on a fresh deploy **both directions' driver signal go silent** until an
admin visits "Configuração" and turns them on — the ticket workflow
itself (open/close/print) is completely unaffected either way. See
`docs/plans/2026-12-01-siren-enable-config-plan.md` (deleted once this
note was added, per the development-workflow rule below) for the full
step-by-step. Verified via the Alpine container (`lint`/`typecheck`/
`build` clean; `test` core-service 500/501, the 1 failure being the
already-documented pre-existing cold-start `/health` flake; admin-ui
59/59 including the 2 new `ConfigPage.test.tsx` tests).

**Redeploy (2026-12-02):** the zero-weight signal suppression and the
siren on/off config table above (schema change: new `system_config`
table, migration `0006_workable_chat.sql`) were deployed together to this
production install. Verified via the Alpine container
(`lint`/`typecheck`/`build` clean; `test` core-service 501/501 on retry —
first run hit the documented `/health` cold-start flake, confirmed
non-reproducing; print-bridge 15/15; scale-bridge 11/11). Live
`tare.sqlite` backed up online (`better-sqlite3` `.backup()`) to
`data/backup-before-rebuild-20261202/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261202` before
rebuilding. Post-deploy: container healthy, migration applied
(`system_config` table present), ticket count unchanged (1187 / last id
1192), no errors in startup logs. **Both siren flags left at their
default `false`** (driver signal silent on both directions) — deliberate,
per the user, pending on-site audible confirmation of the Hikvision relay
siren path, which `docs/runbooks/hikvision-tcg406-relay-findings.md`
records as still unconfirmed (HTTP calls to the camera succeed, but no
audible result was ever confirmed on this install's actual hardware as of
its last test, 2026-11-04) — so this deploy may not be an actual change
in physical behavior, just the first time it's accurately reflected and
controllable in software.

**Correction (2026-12-02, same day): the siren adapter note above was
wrong about why it had been disabled.** Per the user, the Hikvision siren
*was* confirmed working on-site back in 2026-11-04/05 — it was turned off
because it kept firing, not because the audible result was unconfirmed.
This session found no written record anywhere in the repo (git history,
`docs/runbooks/hikvision-tcg406-relay-findings.md`,
`docs/plans/2026-11-04-hikvision-barriergate-endpoint-fix-plan.md`, or
this file) of that actual confirmation — the existing notes all describe
an inconclusive on-site test and reflect a different, apparently
mistaken, reason for the 2026-11-05 `.env` revert. Trust the user's
account over that prior text. `.env`'s `DRIVER_SIGNAL_ADAPTER` was
restored from `http-relay` back to `hikvision-isapi` today (same
URLs/channel/`ctrlMode` as 2026-11-04, unchanged) and `core-service`
restarted to apply it (container healthy afterward, no code/schema
change). Both `siren_in_enabled`/`siren_out_enabled` toggles are left at
their default `false` per the user — this restores the *adapter*, not
the audible signal itself, which stays off until the toggles are
switched on from the Admin UI "Configuração" screen. See the plan file
above for the fuller correction note.

**Ticket plate edit, admin + operator (2026-12-09):** the ticket
detail/edit screen's plate field, previously read-only, is now editable
by both roles. Deliberately a new, dedicated endpoint
(`PATCH /tickets/:id/plate`, `core-service/src/admin/routes.ts`) rather
than folded into the existing `PATCH /tickets/:id/entry`/`/exit` edit
endpoints — those have incompatible status rules (entry requires `OPEN`,
exit blocks `ANOMALY`) that would have made plate editing unreachable on
most real tickets, since the new endpoint deliberately has **no** status
restriction (editable on `OPEN`, `CLOSED`, and `ANOMALY` alike). No
plate-format validation either — free text, non-empty only, at the user's
explicit request; a mandatory reason note is still required, matching the
existing entry/exit edit pattern. New repository method
`TicketRepository.updatePlate` (plain column update, no side effects,
any status) and a new, distinct audit action `ticket_plate_edited` (kept
separate from the existing `plate_edited`, which is the unrelated
internal-truck-registry plate edit on a different table). UI: a new
`EditPlateForm`, rendered alongside the entry `EditLegForm` in the ticket
detail page's entry column, but backed by its own endpoint/mutation —
entry editing itself is untouched. See
docs/plans/2026-12-09-ticket-plate-edit-plan.md (now deleted, per the
development-workflow rule below) for the planning discussion. Verified
via the Alpine container: `lint`/`typecheck`/`build` clean across all
workspaces; `core-service` test 512/518 (the 6 failures are pre-existing
`beforeEach`/`createDb` hook timeouts under container CPU load, confirmed
by re-running that suite alone with the identical 6 timing out and none
related to this feature); `admin-ui` test 55/55 once run with
`--max-workers=2` (the unconstrained run hit an unrelated vitest-pool
worker-startup timeout affecting every test file in that workspace, a
container resource issue rather than a code issue).

**Redeploy (2026-12-09):** the merge of `origin/main` (ticket plate edit
above, plus the recurring-plate startup seed and the confidence-0
extra-character drop in plate normalization — no schema change) into the
local siren-config work was deployed to this production install.
Verified via the Alpine container on an isolated `git archive HEAD` copy
(not the repo root — the NSSM bridge services run from
`C:\EixoLink\node_modules`, so it can't be swapped to a Linux install):
`typecheck`/`build` clean; `test` core-service 518/518; admin-ui 60/61,
the 1 failure being `ConfigPage.test.tsx`'s "never shows the
Configuration link to an operator", a pre-existing flake (fails
intermittently before the merge too — an `EventSource is not defined`
race in jsdom). `lint` fails only on `.scratch-query.js`, an ad-hoc
read-only query script accidentally committed at the repo root in
`bbe8a2c`. Live `tare.sqlite` backed up online (`better-sqlite3`
`.backup()`, `integrity_check` ok) to
`data/backup-before-rebuild-20261209/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261209` before
rebuilding. Post-deploy: container healthy, ticket count unchanged
(1389 / last id 1394), `plates` 2208 rows (startup seed applied), both
siren flags still `true`, no errors in startup logs.

**Minimum ticket duration between entry and exit (2026-12-10):** an exit
reading is now discarded outright — before the scale is ever read, exactly
like the existing `checkNoResolvableExitCandidate` gate — if it would close
a ticket less than `MIN_TICKET_DURATION_MS` (default 2 minutes) after that
ticket's `entryAt`. Applies to every exit path that reuses a real,
previously-recorded `entryAt`: the exact `OPEN`-ticket match, the exit
re-weigh correction, and the `OPEN`-ticket plate-misread deduction close —
all at the user's explicit request. Deliberately excludes both
internal-truck tare paths (exact-tare exit and tare-by-deduction exit),
which open and close a ticket in the same transaction with no real elapsed
time to check, and is automatic-flow-only — the Admin UI's manual
entry/exit edits are unaffected, since they already require a mandatory
reason note. Implementation shares one cascade: `session-service.ts`'s
pre-existing `hasResolvableExitCandidate` cascade (exact tare → exact
`OPEN` ticket → re-weigh → tare-deduction → `OPEN`-ticket-deduction) was
extracted into an internal `resolveExitCandidate` helper, reused by both
`hasResolvableExitCandidate` itself and the new
`findExitCandidateEntryAtForMinDuration` (returns the candidate's `entryAt`,
or `null` when the candidate is a tare path or there is none), so the
priority order is defined in exactly one place. `camera/routes.ts` gained a
new pre-capture gate, `checkTooSoonAfterEntry`, run right after
`checkNoResolvableExitCandidate`. `BuildAppOptions` gained an optional
`ticketConfig` override (bypassing env-var parsing, which requires a
positive integer) — used by `camera/routes.test.ts`'s and
`admin/weighing-stream.test.ts`'s existing test fixtures, which post an
entrance then an exit milliseconds apart (real wall-clock time) and would
otherwise be discarded by the new production default; the new gate's own
tests build a separate app instance with a realistic non-zero value
instead. See docs/plans/2026-12-10-min-ticket-duration-plan.md (now
deleted, per the development-workflow rule below) for the planning
discussion. Verified via the Alpine container: `lint`/`typecheck`/`build`
clean across all workspaces; `core-service` test suite passed with the same
pre-existing container-load `beforeEach`/`createDb` hook-timeout flakes
documented above (confirmed unrelated to this feature by re-running each
affected file/test in isolation — every test this feature touched or added
passed).

**Discard reading on weight-capture failure (2026-12-11):** when the scale
read for an entrance/exit reading fails to produce a valid weight
(`ScaleReadResult.weightCaptureFailed === true` — a real hardware
timeout/error, or a stable reading below `SCALE_MIN_VALID_WEIGHT_KG`, which
already surfaces as a `stability_timeout` by the time `SessionService` sees
it), the event is now discarded outright instead of opening, closing, or
flagging a ticket — at the user's explicit request, confirmed case by case.
This collapses five previously distinct branches into one early-exit check
at the top of `handleEntranceReading`/`handleExitReading` (before any
tare/ticket lookup): an entrance with no tare match no longer opens an
`OPEN` ticket with a null weight; neither entrance nor exit tare match
creates-and-immediately-closes a ticket with a null weight; an exit with an
exact `OPEN`-ticket match no longer appends an `exit_capture_failed` audit
entry to it (the ticket is left completely untouched); an exit with no
match at all no longer flags an `ANOMALY`. Only a `camera_entrance`/
`camera_exit` + `scale` raw-event pair is recorded (`discarded:
'weight_capture_failed'`), the same pattern as every other discarded
reading. `camera/routes.ts` needed no changes (its driver-signal gating and
response-building are already keyed generically off `result.kind`/
`'ticket' in result`), but `camera/weighing-events.ts` and the admin-ui's
`useWeighingEvents.ts` each have their own copy of the `WeighingOutcome`
union and both needed the new `reading_weight_capture_failed` kind added;
`LiveWeighingPanel.tsx` gained an explicit branch for it (the existing
generic fallback silently caught it but always with entrance wording, even
on an exit failure). The `TICKET_AUDIT_ACTIONS`/schema columns/`ANOMALY`
status this removes the *creation* of are otherwise untouched — still
needed to render historical tickets/audit rows from before this change.
See `docs/plans/2026-12-11-discard-on-weight-capture-failure-plan.md` (now
deleted, per the development-workflow rule below) for the full case-by-case
table. Verified via the Alpine container: `lint`/`typecheck`/`build` clean;
`test` core-service 490/490 (workspace total at the time), no flake.

**Fix (2026-12-12): the min-ticket-duration gate above broke one test that
had been merged without being caught.** While verifying this session's
deploy, `camera/routes.test.ts`'s "end to end with the real TCP scale
client" `MFX8B10/IRR7J60` preemption scenario failed deterministically (not
a container-load flake — confirmed by bisecting to commit `536e2f7`
itself, before any of today's changes, and reproducing it in isolation on
a clean re-run). That describe block builds its own `buildApp` instance
and was missed when `536e2f7` added a `ticketConfig` override to the outer
`beforeEach` for exactly this reason (tests that post an entrance then an
exit for the same plate milliseconds apart); without the override, the new
`checkTooSoonAfterEntry` gate (correctly, per production's 2-minute
default) discarded the scenario's exit before the scale was ever read, so
the test's second expected scale read never started. This had been on
`main` uncaught since `536e2f7` merged — a gap in that commit's own
verification, not a new regression from today's work. Fixed by giving that
fixture the same `minTicketDurationMs: 0` override as its sibling.

**Redeploy (2026-12-12):** the min-ticket-duration gate (`536e2f7`), the
discard-on-weight-capture-failure feature above (`8a784fc`), and the test
fixture fix above — all business-logic/test-only, no schema change — were
deployed to this production install. Verified via the Alpine container on
an isolated `git archive HEAD` copy (not the repo root, per the
established reason): `lint` clean except the already-documented
pre-existing `.scratch-query.js` errors (unrelated ad-hoc script,
committed in `bbe8a2c`); `build` clean; `typecheck` clean (run after
`build`, since `@tare/shared`'s type declarations only exist once its own
`dist` is built — running `typecheck` alone from a fresh install produces
a spurious `Cannot find module '@tare/shared'` error in `core-service`/
`print-bridge` that has nothing to do with this deploy's changes, a
one-time false alarm worth remembering for next time); `test` 527/527
core-service + 15/15 print-bridge + 11/11 scale-bridge, no flake once the
fixture above was fixed. Live `tare.sqlite` backed up online
(`better-sqlite3` `.backup()`, `integrity_check` ok) to
`data/backup-before-rebuild-20261212/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261212` before
rebuilding. Post-deploy: container healthy, `/health` 200, ticket count
unchanged (1464 / last id 1469), `plates` 2208 rows, no errors in startup
logs.

**Redeploy (2026-12-16):** two commits — a one-time seed of 7 real Admin
UI users (`seedNewUsers20261215`, run from `server.ts` on every startup
like `seedManualRecurringPlates`, idempotent by username, each created
with `mustChangePassword: true`) and a fix for a concurrent entrance/exit
race for the same plate (ticket pair #1503/#1504 in production: entrance
and exit webhooks landing close enough together that neither handler's
own debounce/duration gates saw the other's in-flight write yet). The fix
adds one `inFlightPlates` set shared by both webhook handlers in
`camera/routes.ts`: a plate is locked from acceptance until that handler
finishes (success or discard), and a reading for a plate already locked —
either direction — is discarded immediately as
`reading_concurrent_same_plate` (`raw_events` `discarded:
'concurrent_reading_same_plate'`), before any of the existing gates run.
An unreadable plate (`''`) is never locked, same reasoning as the
existing duplicate-plate debounce. No schema change. See
`docs/runbooks/known-ticket-failure-patterns.md` for the race's writeup.

Verified with `lint`/`typecheck`/`test`/`build` run **natively on
Windows** rather than in the Alpine container this time — the sandboxed
`docker run ... npm install ...` verification command was refused twice
by this session's own permission classifier as a "destructive" action
(the harness environment, not Docker or the repo); native was used as a
fallback and is noted here since it deviates from this repo's own stated
verification standard for `core-service`/`admin-ui`. `lint` clean except
the already-documented pre-existing `.scratch-query.js` errors
(`bbe8a2c`); `typecheck`/`build` clean across every workspace; `test`
535/535 core-service, no flake. Live `tare.sqlite` backed up online
(`better-sqlite3` `.backup()`, `integrity_check` ok) to
`data/backup-before-rebuild-20261216/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261216` before
rebuilding. Post-deploy: container healthy, `/health` 200, ticket count
unchanged (1522 / last id 1527), `admin_users` 8 rows (the 7 new users
seeded, each `must_change_password = 1`), no errors in startup logs.

**Camera images saved to disk (2026-12-19):** the three JPEGs every camera
push carries (`detectionPicture`/`featurePicture`/`licensePlatePicture`,
master plan §7 item 3) were drained and discarded on receipt until now —
they're saved for every push with a usable `anpr.xml` (even one later
discarded by debounce/preemption/no-candidate/too-soon, at the user's
explicit request — only a push with no `anpr.xml` at all, already
"ignored", skips saving), via a new `camera/image-storage.ts`
(`saveCameraImages`), named
`{date}_{time}_{direction}_{plate}_{detection|feature|licensePlate}.jpg`,
directly under `CAMERA_IMAGES_DIR` (no per-day subfolder — changed same
day, at the user's explicit request, from an earlier version that nested
one) — no ticket id exists yet at this point in the flow for most of
these pushes, so the filename is the only thing identifying which event a
saved image belongs to. The saved paths are recorded on the matching
`camera_entrance`/`camera_exit` `raw_events` row's own `raw_payload` JSON,
as an object keyed by picture field (`detectionPicture`/`featurePicture`/
`licensePlatePicture`, not a plain array — changed same day so a caller
can reliably pick just the license-plate one, see the next note) — new
`imagePaths` field threaded through `NormalizedCameraEvent` in
`camera/normalize.ts`, `EntranceReadingInput`/`ExitReadingInput`/
`cameraRawPayload` in `tickets/session-service.ts`, and all 6 discard-path
`recordRawEvent` calls in `camera/routes.ts` — no migration needed, that
column was already free-form text. A disk-write failure is logged and
swallowed, never blocking the ticket/scale/signal flow. Deliberately out
of scope for now, at the user's explicit request: no retention/cleanup
(grows indefinitely) — just the files plus the `raw_events` link.

Configurable via a new `CAMERA_IMAGES_DIR` (fixed in-container path,
`/app/camera-images`) + `CAMERA_IMAGES_HOST_DIR` (host-side folder for
`docker/docker-compose.yml`'s bind mount, same pattern as `../data`,
defaulting to `../data/camera-images`) — `core-service` runs in a Docker
container, so an env var alone can't reach a folder outside it; the host
folder can be anywhere on the PC, including outside the repo (e.g. a
dedicated Documents folder), once that bind mount points there. See
`docs/runbooks/per-pc-deployment.md`. `BuildAppOptions` gained an optional
`cameraImagesDir` override (same pattern as `ticketConfig`) so tests can
point this at a disposable temp directory instead of the default relative
path. Verified via the Alpine container: `lint`/`typecheck`/`build` clean
across all workspaces; `core-service` test 534/536, the 2 failures being
the already-documented pre-existing cold-start `/health` flake and a
`beforeEach`/`createDb`-style container-load hook timeout in
`admin/weighing-stream.test.ts`, both confirmed non-reproducing by
re-running the two files in isolation (11/11 passing). **Implemented and
verified, not yet committed or deployed to any production install.**

**Ticket detail page shows the license-plate photo (2026-12-19):** the
ticket detail/edit screen now renders the entry and exit leg's saved
license-plate image (one of the three camera images above) next to each
leg's `EditLegForm`, via a new `TicketLegImage` component
(`apps/admin-ui/src/components/tickets/TicketLegImage.tsx`) — a plain
`<img>` pointed at a new `GET /api/admin/tickets/:id/images/:leg`
(`leg` is `entry`/`exit`), `requireAuth`-gated like the rest of the ticket
detail route so both profiles can see it. No new "does an image exist"
field on the ticket itself: the backend just 404s (ticket not found, no
linked `camera_entrance`/`camera_exit` raw event for that leg, no
`imagePaths.licensePlatePicture` recorded, or the file missing on disk —
every case collapsed into one response, since the exact reason doesn't
change what the UI does) and the component's `onError` handler hides the
whole card — the common case for any ticket created manually, resolved
via an internal truck's tare, or predating this feature. New repository
method `TicketRepository.findRawEventsByTicketId` (plain query by
`linkedTicketId`, oldest first) finds the right raw event; the route then
reads the path straight off that row's `raw_payload.imagePaths` and
streams the file with `Content-Type: image/jpeg` — re-validating the
resolved path stays inside `imagesDir` first (defense in depth; the path
is always one this server wrote itself, never user input). `AdminUiOptions`/
`AdminRoutesOptions` both gained `imagesDir`, reusing `app.ts`'s existing
`options.cameraImagesDir ?? cameraConfig.imagesDir` value instead of
loading it twice. The mock dev backend (`admin-ui/src/api/mocks/handlers.ts`)
404s this route for every ticket except one fixture (plate `LMN0011`,
the "historical" ticket), which serves two generated placeholder JPEGs
for both legs — added so the feature can be checked visually with
`npm run dev`/`VITE_API_MODE=mock` (visit `/tickets/5`) without a real
backend; every other ticket still exercises the same "hide the card"
fallback as production. Verified
via the Alpine container: `lint`/`typecheck`/`build` clean across all
workspaces; `core-service` test 536/542 full run (the 6 failures being the
same already-documented pre-existing container-load `beforeEach`/
`createDb` hook-timeout flakes, confirmed non-reproducing by re-running
all 6 affected files in isolation — 164/164 passing, including the 4 new
image-route tests); `admin-ui` test 63/64 with `--max-workers=2` (the 1
failure being the already-documented pre-existing `ConfigPage.test.tsx`
`EventSource is not defined` jsdom race, unrelated — the new
`TicketDetailPage.test.tsx` image test passed). **Implemented and
verified, not yet committed or deployed to any production install.**

**Fix (2026-12-20): the camera-image-saving feature above never actually
saved a real camera image — it matched the wrong field.** A new, real,
unfiltered raw-payload capture from this install
(`docs/runbooks/hikvision-anpr-raw-payload-example.md`) revealed that the
three JPEG multipart parts' own field name is **not**
`detectionPicture`/`featurePicture`/`licensePlatePicture` as both the
master plan §7 item 3 desk-research capture and this system's own code
assumed — it's a GUID-looking string (e.g.
`GU4696184812578325835722`), different on every single push. The only
place that GUID is ever tied to which picture it is is inside `anpr.xml`
itself, in a `pictureInfoList` the system had never parsed at all
(`<pictureInfo><pId>GU...</pId><type>licensePlatePicture</type></pictureInfo>`,
one entry per image). Since `readAnprPushParts`
(`camera/routes.ts`) matched multipart parts by comparing `fieldname`
directly against that fixed three-name list, it could never match a real
push — `images` came back `{}` every time, silently, with no error (the
ticket/scale/signal/print flow is entirely unaffected by a missing
image, by design, so nothing surfaced this in production or in any test,
which all used literal field names matching the old, wrong assumption).

Fixed by teaching `anpr-xml.ts` (`parseAnprXml`) to parse
`pictureInfoList` into `{ pId, type }[]` (`isArray` forced for
`pictureInfo`, so a push with 0 or 1 images doesn't collapse out of array
form), and reworking `camera/routes.ts`: `readAnprPushParts` now buffers
every non-`anpr.xml` file part keyed by its own (real, GUID) field name
into a `Map`, with no attempt to classify them itself; a new
`matchImagesToParts` runs after `anpr.xml` is parsed, re-keying that map
by picture type using `pictureInfoList` as the only source of the
mapping. `camera/routes.test.ts`'s `postCameraEvent` test helper now
mirrors the real shape — fixed, arbitrary GUID-looking strings as the
multipart field names, tied to their picture type via a `pictureInfoList`
built into the posted `anpr.xml` by `anprXml()`'s own new parameter — and
`anpr-xml.test.ts` gained two tests against the real capture's
`pictureInfoList` shape (three entries, plus a single-entry case
confirming the `isArray` forcing works). No change to `image-storage.ts`,
`normalize.ts`, `session-service.ts`, or anything downstream of
`images` — they already operated on a type-keyed map, which is exactly
what reaches them now too; only how that map gets built changed. A new
`camera/routes.test.ts` test — "still opens the ticket normally, with the
driver signal, when saving the camera images fails" — confirms (at the
user's explicit request to double-check this specific guarantee) that a
real disk-write failure (replaces `imagesDir` with a plain file at the
same path, so `saveCameraImages`'s `mkdir` fails deterministically even
when the test runner is root) never blocks the ticket/scale/signal flow:
the `saveCameraImages(...).catch(...)` already in both `routes.ts` handlers
(predating this fix) only ever logs a warning and falls back to `{}`.
Verified via the Alpine container: `build`/`typecheck` clean; `test`
538/544 full run (the 6 failures being the same already-documented
pre-existing container-load `beforeEach`/`createDb` hook-timeout flakes,
including in `camera/routes.test.ts` itself — confirmed non-reproducing
by re-running all 6 affected files in isolation, and `camera/routes.test.ts`
specifically re-confirmed again afterward with the new resilience test
added, 68/68). **Implemented and verified, not yet committed or deployed
to any production install** — and since the earlier (broken) version of
this feature was *also* never committed or deployed, no production
install has ever actually saved a camera image under either version.

**Fix (2026-12-20): `docker compose up`/`build` run from the repo root
without `--env-file .env` silently ignores the root `.env` for every
`${VAR:-default}` substitution inside `docker-compose.yml`.** Found while
pointing `CAMERA_IMAGES_HOST_DIR` at a dedicated folder outside the repo
(`C:/Users/Expedicao/Documents/EixoLinkData/images`, at the user's
request) — the documented command
(`docker compose -f docker/docker-compose.yml up -d`, from
`docs/runbooks/per-pc-deployment.md`/`README.md`/`AGENTS.md`) kept
mounting the default `../data/camera-images` instead, with no error or
warning. Root cause: Compose resolves its own "project directory" (where
it looks for a top-level `.env` to populate `${...}` substitution in the
compose YAML) from the directory of the first `-f` file — `docker/` here,
not the repo root — so it never found `../.env`'s value. This is entirely
separate from the service's own `env_file: ../.env` entry, which only
loads vars into the *container's* runtime environment and was never
broken; Compose does not consult `env_file:`-referenced files for its own
YAML-level substitution. Fixed by adding `--env-file .env` to every
documented invocation (`per-pc-deployment.md`, `README.md`, `AGENTS.md`);
confirmed by inspecting the recreated container's actual mount
(`docker inspect ... .Mounts`) before and after adding the flag. The
one-time dated `scripts/restart-core-service-20261214.ps1` was **not**
updated — it already ran and self-deleted its own scheduled task, so it's
committed for the record only, same as the other dated one-time scripts;
it happened to only ever need the default-valued vars from
`docker-compose.yml`'s own `environment:` block, not a `.env`-driven
`${...}` substitution, so this bug didn't actually affect what it did on
2026-12-14.

**Redeploy (2026-12-20):** the camera-image-saving feature, the ticket
detail license-plate photo, and the `pictureInfoList`-matching fix above
(commits `b531093`/`e73bdd5`/`419ab93`-area — no schema change) were
deployed to this production install for the first time, together with
`CAMERA_IMAGES_HOST_DIR` now set to
`C:/Users/Expedicao/Documents/EixoLinkData/images` in `.env` (at the
user's request, so the images live in a dedicated Documents folder rather
than the repo's own `data/` directory). Verified via `lint`/`typecheck`/
`test`/`build` run natively on Windows (core-service 545/545, no flake
this run; lint clean except the already-documented pre-existing
`.scratch-query.js` errors). Live `tare.sqlite` backed up online
(`better-sqlite3` `.backup()`, `integrity_check` ok) to
`data/backup-before-rebuild-20261220/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261220` before
rebuilding. Post-deploy: container healthy, `/health` 200, ticket count
unchanged (1599 / last id 1604), the `/app/camera-images` mount confirmed
pointing at the Documents folder (`docker inspect`), no errors in startup
logs. The folder had to be created by hand first
(`New-Item`/`mkdir -p`) — Docker Desktop did not auto-create it on this
install.

**Ticket detail page also shows the featurePicture (2026-12-21).** The
entry/exit license-plate photo added on the ticket detail page now has the
camera's `featurePicture` (the second of the three JPEGs per push —
`detectionPicture`/`featurePicture`/`licensePlatePicture`, see
`camera/image-storage.ts`) rendered right below it, each with its own
independent "hide on load failure" state — `TicketLegImage.tsx` no longer
hides its whole card unless *both* images fail to load. Backend:
`GET /api/admin/tickets/:id/images/:leg` grew an optional
`?type=licensePlate|feature` querystring (default `licensePlate`, so the
existing URL is unchanged) that picks `imagePaths.licensePlatePicture` or
`imagePaths.featurePicture` off the same linked raw event — no new route,
no schema/migration change. The mock dev backend
(`admin-ui/src/api/mocks/handlers.ts`) serves the same two placeholder
JPEGs regardless of `type`, so the feature photo is visible in mock mode
too (visit `/tickets/5`, plate `LMN0011`). `detectionPicture` (the third
image) is still saved to disk and linked on the raw event but not shown
anywhere in the UI — out of scope here, not asked for. Verified via the
Alpine container: `lint`/`typecheck`/`build` clean across all workspaces;
`core-service` test 547/547 full run (6 failures on the first pass being
the same already-documented pre-existing container-load `beforeEach`/
`createDb` hook-timeout flakes, confirmed non-reproducing by re-running
all 6 affected files in isolation, 86/86); `admin-ui` test 64/64 full run
with `--max-workers=2` (2 failures on the first pass being
vitest-pool-runner worker-startup timeouts under container load, affecting
`ConfigPage.test.tsx` and `TruckDetailPage.test.tsx` — re-run in isolation,
`TruckDetailPage.test.tsx` passed and `ConfigPage.test.tsx` hit only the
already-documented pre-existing `EventSource is not defined` jsdom race on
its one unrelated "never shows the Configuration link to an operator"
test; `TicketDetailPage.test.tsx`, which has the 2 new tests for this
feature, passed cleanly on the full run, 11/11). **Implemented and
verified, not yet committed or deployed to any production install.**

**AI plate-verification check for low-confidence characters (2026-12-22):**
whenever a camera reading (entrance or exit) carries a character with
confidence below a configurable threshold
(`CONFIABILITY_CHARACTER_TO_ACTIVATE_AI` — no business-meaningful default,
unset/non-numeric falls back to `0`, which in practice disables the check
until explicitly set) and plate-normalization
(`domain/plate-normalization.ts`) didn't already correct the reading, the
camera's own `licensePlatePicture` image for that reading is sent to
Claude (`packages/shared/src/claude.ts`'s `ClaudeService`, which gained
image + `effort` support for this) with a fixed prompt asking it to read
the plate; only the low-confidence character position(s) are replaced if
Claude's answer differs there — the rest of the plate is left exactly as
the camera read it. Runs in the same position as plate-normalization
itself (before the confidence gate, debounce, preemption, and ticket
matching), so a correction here drives the rest of the reading's flow
too, on both entrance and exit. If Claude's response isn't a recognized
plate format (`domain/plate.ts`'s `isValidPlateFormat`) or is a different
length than the camera's own read, it's ignored entirely (logged only, no
correction). Errors calling the API never block the flow — logged and
skipped. A new `ai_plate_verification` raw-events row records whether the
plate was corrected or not, for investigation only — not surfaced in the
Admin UI. `server.ts` constructs `ClaudeService` defensively from
`CLAUDE_API_TOKEN`/`CLAUDE_MODEL` — either missing or invalid logs a
warning and falls back to `null` (feature silently disabled), never
blocks startup. Model and effort (`claude-opus-5-5`, `effort: medium`)
were both the user's explicit choice. See
`docs/plans/2026-12-22-ai-plate-verification-plan.md` (now deleted, per
the development-workflow rule below) for the planning discussion.
Verified via the Alpine container at implementation time
(`lint`/`typecheck`/`build` clean; `test` — full-suite run hit 8 of the
already-documented pre-existing container-load `beforeEach`/`createDb`
hook-timeout flakes, confirmed non-reproducing by re-running all 8
affected files in isolation, 72/72 in `camera/routes.test.ts` including
the 4 new tests).

**Redeploy (2026-12-22):** the AI plate-verification feature above (no
schema change) was deployed to this production install, together with
setting `CLAUDE_MODEL=claude-opus-5-5`/
`CONFIABILITY_CHARACTER_TO_ACTIVATE_AI=95` in `.env` for the first time
(both required for the feature above to actually activate — `.env` already
had a valid `CLAUDE_API_TOKEN`, confirmed with a real API call against
`api.anthropic.com` from both the host and the running container before
this deploy, no network/firewall block). Also picked up in the same
rebuild (since `env_file` reloads the whole `.env` on container
recreation, not just the two new vars): `SCALE_MIN_VALID_WEIGHT_KG` had
already been changed on disk from `5000` to `3000` outside this session
before this deploy — flagged to the user as a real behavior change
bundled into this deploy, confirmed intentional. Verified natively on
Windows, not the Alpine container — the sandboxed `docker run`
verification command was refused by this session's own permission
classifier, same as earlier in this session: `lint` clean except the
already-documented pre-existing `.scratch-query.js` errors; `build`/
`typecheck` clean across all workspaces; `test` core-service 563/563 +
print-bridge 15/15 + scale-bridge 11/11, no flake; `admin-ui` 62/65 with
`--max-workers=2`, the 3 failures being the already-documented
pre-existing `ConfigPage.test.tsx` `EventSource is not defined` jsdom
race, re-confirmed non-reproducing-elsewhere by re-running that file in
isolation. Live `tare.sqlite` backed up online (`better-sqlite3`
`.backup()`, `integrity_check` ok) to
`data/backup-before-rebuild-20261222/tare.online-backup.sqlite` and the
prior image tagged `docker-core-service:rollback-20261222` before
rebuilding. Post-deploy: container healthy, `/health` 200,
`CLAUDE_MODEL`/`CONFIABILITY_CHARACTER_TO_ACTIVATE_AI`/
`SCALE_MIN_VALID_WEIGHT_KG` all confirmed live inside the container, no
`ClaudeService not configured` warning in startup logs (construction
succeeded), ticket count unchanged (1648 / last id 1653), no errors in
startup logs.

**Core Service writes its logs to a file too, not just stdout
(2026-12-25).** While designing a backup routine for this install with the
user, it came up that `core-service` only ever logged to stdout — captured
by `docker logs`, but with no guaranteed retention window independent of
whatever the Docker log driver still has buffered. One pino instance is
already shared across the whole process (`server.ts` — HTTP access logs,
the scale TCP client, the DGN frame parser all log through it), so the fix
is just how that single instance is constructed: `pino({ transport: {
targets: [...] } })` with two targets instead of one destination — `'pino/
file'` with `destination: 1` (stdout, unchanged, so `docker logs` keeps
working for live debugging) and `'pino-roll'` (new pure-JS dependency, no
native toolchain) writing to `<LOG_DIR>/core-service.log`, daily rotation,
capped at the last 30 files (`limit.count: 30`) so it doesn't grow
unbounded between backups. New `apps/core-service/src/logging/config.ts`
(`loadLoggingConfig`) reads `LOG_DIR`, defaulting to `./data/logs` — the
same relative-path convention as `DB_PATH`'s `./data/tare.sqlite` default,
already inside the `../data:/app/data` bind mount in
`docker/docker-compose.yml`, so no new volume mount was needed for the log
file to persist across a container restart/recreation and to get picked up
by whatever backup process ends up covering `data/`. See
docs/plans/2026-12-25-core-service-file-logging-plan.md (now deleted, per
the development-workflow rule below) for the planning discussion.

Verified via the Alpine container: `build`/`typecheck` clean for
`@tare/shared`/`@tare/core-service`; `lint` clean except the
already-documented pre-existing `.scratch-query.js` errors and 2 unrelated
pre-existing `admin-ui` fast-refresh warnings; `test` 564/565 core-service
full run, the 1 failure (`seed-new-users-20261215.test.ts`'s bcrypt-hashing
test timing out at 5000ms) confirmed non-reproducing — a new, container-
CPU-load flake in the same family as the already-documented
`beforeEach`/`createDb` hook-timeout flakes, not related to this change —
by re-running that file in isolation alongside the 2 new
`logging/config.test.ts` tests, 6/6. **Implemented and verified, not yet
committed or deployed to any production install.**

Side note on this verification run: the Alpine container's `npm install`
hit `ENOTDIR`/`ENOENT` errors creating the root `/app/node_modules`
directory through the `../data`-style Windows bind mount — a Docker
Desktop/WSL2 bind-mount metadata cache desync (inconsistent `stat`/`mkdir`
results for the same path across runs), not a code issue, but a new
variant of the same bind-mount fragility already documented for this
install (the 2026-10-31 WAL incident write-up). Worked around by mounting
a plain Docker named volume at `/app/node_modules` instead of letting npm
create it through the bind mount, leaving the nested `apps/*/node_modules`
on the bind mount as before. This means the repo's root `node_modules` on
this Windows host is, as of this verification, only inside that named
Docker volume, not on the host filesystem — per this file's own
"don't mix environments without a clean reinstall" rule, a native Windows
`npm install` (needed before any `print-bridge`/`scale-bridge` work) should
delete `node_modules` everywhere and reinstall clean first, same as
always, and per this machine's own previously-noted toolchain gap that
still needs Python/VS Build Tools installed before a native `better-
sqlite3` build succeeds.

**Periodic `tare.sqlite` backup, scheduled inside core-service
(2026-12-27).** Continuing the backup-routine discussion with the user —
after the file-logging piece (2026-12-25) — periodic database backups are
now taken automatically, on an internal timer inside `core-service`
itself, at the user's explicit request (no external scheduler, no
separate process). `backup/scheduler.ts`'s `startBackupScheduler` uses
`better-sqlite3`'s own `.backup()` method — the same online-backup API
already used manually before every redeploy (see this file's many "Live
tare.sqlite backed up online" notes) — so it runs safely while the
database keeps being read and written, no container restart needed.

Scheduled by time of day, not by interval — also at the user's explicit
request, changed from an initial interval-based design the same day:
`DB_BACKUP_TIME` ("HH:mm", 24h, default `03:00`, a deliberately quiet
hour for this system's truck traffic) is read by a new `getNextRunAt`
(`scheduler.ts`) that finds the next occurrence of that time — today if
it hasn't passed yet, tomorrow otherwise — and schedules exactly one
`setTimeout` for it; after each run (or failure — `performBackup`'s own
errors are caught and logged, never thrown) it reschedules the following
day's occurrence the same way. No backup runs immediately on startup
(dropped from the interval-based first draft) — the first one happens at
the next occurrence of `DB_BACKUP_TIME`. Per the user's explicit request
to verify the schedule on every startup: every time `scheduleNext` runs
(startup, and again after every backup) it checks the computed next run
is actually in the future and no more than 24h away, throwing loudly
instead of silently scheduling nothing if that's ever violated, and logs
it either way (`"db-backup: schedule confirmed"`, with the computed
`nextRunAt`) — visible in `docker logs`/the log file after every
start/redeploy to confirm backups are actually scheduled. Only the newest
`DB_BACKUP_RETENTION_COUNT` snapshots are kept (default 14, two weeks of
daily backups), oldest pruned first. `server.ts` now keeps the `sqlite`
handle `createDb` returns (previously only `db` was destructured) to pass
to the scheduler.

The schedule is in the container's own local time zone — `TZ` (e.g.
`TZ=America/Sao_Paulo`), left unset, is UTC. Alpine's musl libc can't
resolve named IANA zones without the `tzdata` package, which the runtime
image didn't have — added (`RUN apk add --no-cache tzdata`,
`docker/Dockerfile.core-service`) specifically so a `TZ` value from `.env`
actually takes effect instead of silently running in UTC.

Destination, per the user's explicit request: the same `data/` folder
`tare.sqlite`/logs/camera-images already live in by default, but
overridable to a different folder — reusing the exact two-variable
pattern already established for camera images
(`CAMERA_IMAGES_DIR`/`CAMERA_IMAGES_HOST_DIR`): `DB_BACKUP_DIR` is a fixed
in-container path (`/app/db-backups`, set explicitly in
`docker-compose.yml`'s `environment:` block) backed by its own dedicated
bind mount, `${DB_BACKUP_HOST_DIR:-../data/backups}:/app/db-backups` —
the host-side folder defaults into `data/` but can be pointed anywhere on
the PC via `.env`'s `DB_BACKUP_HOST_DIR`, same as the camera images
folder. New `config/env.ts` helper `parseTimeOfDay` validates the
`HH:mm` format (reused from the existing `parsePositiveInt`/`parseBoolean`/
etc. style). See docs/plans/2026-12-27-db-backup-cron-plan.md (now
deleted, per the development-workflow rule below) for the planning
discussion.

Verified via the Alpine container: `build`/`typecheck` clean for
`@tare/shared`/`@tare/core-service`; `lint` clean except the
already-documented pre-existing `.scratch-query.js` errors and 2 unrelated
pre-existing `admin-ui` fast-refresh warnings; `test` core-service 580/580
clean, no flake. **Implemented and verified, not yet committed or
deployed to any production install.**

Side note on writing `scheduler.test.ts`: an unscoped `vi.useFakeTimers()`
also fakes `setImmediate`, which `better-sqlite3`'s own async `.backup()`
relies on internally to deliver its completion callback — with it faked,
`performBackup`'s promise never resolved at all under test, no matter how
far timers were advanced (confirmed by a throwaway diagnostic test before
finding the cause). Fixed by scoping to exactly what `scheduler.ts` itself
uses: `vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })`.
Worth remembering for any future test mixing fake timers with a native
addon's async API.

**Daily DB backup and logs also uploaded to Cloudflare R2 (2026-12-27).**
The user chose R2 (S3-compatible, free egress, 10GB free tier) over the
other cloud-storage options discussed and asked for the base structure
that sends the day's logs and the DB backup there. New
`apps/core-service/src/cloud-backup/`: `r2-client.ts`'s `R2Client` wraps
`@aws-sdk/client-s3` (pure JS, no native toolchain) pointed at R2's
S3-compatible endpoint (`https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`,
`region: 'auto'`) — throws in the constructor if any of
`R2_ACCOUNT_ID`/`R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`/`R2_BUCKET` is
missing, caught at startup in `server.ts` exactly like `ClaudeService`, so
an unconfigured R2 only disables cloud upload (logged once) and never
blocks the local backup or startup. `upload.ts`'s
`uploadDailyArtifactsToR2` uploads one file under `backups/<filename>`
plus every file currently under `LOG_DIR` under `logs/<filename>`,
per-file try/catch so one failed upload never blocks the rest or the
local backup it rides along with.

Deliberately simple "base structure," per the user's own framing: no
attempt to figure out which rotated pino-roll log file belongs to which
calendar day — every run just re-uploads whatever's currently on disk,
which harmlessly overwrites the same R2 key while a file is still
changing (the active log) and becomes a no-op once a file stops changing
(a rotated-out log, or an old backup already past local retention).
`backup/scheduler.ts`'s `performBackup` now returns the snapshot's path
(`string | undefined`, `undefined` on a failed write) instead of `void`,
and `startBackupScheduler` gained an optional 4th argument,
`onBackupWritten`, called with that path after each successful run —
`scheduler.ts` itself still knows nothing about R2; `server.ts` wires the
callback to `uploadDailyArtifactsToR2`. See
docs/plans/2026-12-27-r2-cloud-backup-plan.md (now deleted, per the
development-workflow rule below) for the planning discussion.

Verified via the Alpine container: `build`/`typecheck` clean for
`@tare/shared`/`@tare/core-service`; `lint` clean except the
already-documented pre-existing issues; `test` core-service 591/591,
no flake. **Implemented and verified, not yet committed or deployed to
any production install.**

`npm run lint`, `npm run typecheck`, `npm run test`, and `npm run build` all
passed from the repo root as of the last phases merged; re-verify rather
than trusting this note once new work lands.

Before doing any work here, read the latest file in `docs/plans/` (currently
`docs/plans/2026-09-29-tare-weight-ticket-plan.md`) in full — it is the
single source of truth for scope, architecture, data model, business rules,
and the phase-by-phase build order. Do not start implementation ahead of
the phase order documented there without checking with the user first.

## What this system is

A fully automatic truck weighbridge ("tare weight ticket") system. One
instance runs per physical scale, installed independently on its own PC —
no multi-tenant/multi-company support, no central server in scope yet. Flow:
entrance camera reads a plate → scale gives a stable weight → driver is
signaled to move on → same happens on exit → once both weights exist, a
ticket is printed automatically with plate, entry/exit time, entry/exit
weight, and net weight. An Admin UI exists only for manual correction when
the automatic flow fails (misread plate, hardware timeout, etc.) — the
system must otherwise require zero human interaction.

The product name is **EixoLink**. Use it in docs and user-facing text (the
printed ticket and the Admin UI, when they exist), but don't rename the
repo, the `@tare/*` packages, file paths, or Docker images to match.

## Decided architecture (see the plan doc for full rationale)

- **Stack**: Node.js/TypeScript, Fastify API, SQLite via Drizzle ORM,
  React + Vite admin UI, npm workspaces monorepo, Docker (Linux containers
  via Docker Desktop's WSL2 backend on Windows balance PCs).
- **Repo layout** (per the plan; create to match when scaffolding):
  `apps/core-service` (Fastify API, scale/camera integration, session state
  machine, serves the admin UI build), `apps/admin-ui` (React/Vite SPA),
  `apps/print-bridge` (native Windows process for the USB thermal printer —
  kept outside Docker because USB passthrough on Windows is unreliable;
  see the plan's risk section before changing this), `packages/shared`
  (shared TS types/schemas), `docker/`, `docs/plans/`, `docs/runbooks/`.
- **Hardware integration boundaries**: camera events arrive as HTTP
  webhooks (entrance/exit are distinguished by which endpoint/camera
  fired); the scale (Digi-Tron Isis New) is read over TCP/IP and the code
  must wait for its stable/settled flag before accepting a weight, never
  an instant snapshot; the driver "move on" signal goes through a pluggable
  adapter interface (default: HTTP call to a network relay) so the actual
  relay hardware can change without touching business logic; printing goes
  through the Print Bridge, not directly from the Core Service.
- **Core business rule**: net weight is always
  `abs(entry_weight - exit_weight)`, valid whether the truck arrives empty
  and leaves loaded or the reverse. A misread/unreadable plate is never
  auto-corrected — it requires an admin. A repeated entrance read for a
  plate that already has an `OPEN` ticket always opens a brand-new `OPEN`
  ticket instead of overwriting the existing one (reversed 2026-11-14 from
  the original last-write-wins rule — see below); an exit then matches the
  **most recently opened** `OPEN` ticket for that plate, and any older
  `OPEN` ticket left behind stays open indefinitely with no automatic flag.
  An exit read with no matching open ticket is flagged as an anomaly, never
  guessed at or auto-closed.

## Working in this repo

- Treat `docs/plans/*.md` as living specs, not historical notes — when an
  implementation decision in this plan turns out to be wrong once real
  hardware/vendor docs are available (scale protocol, camera payload
  format, printer USB approach, relay hardware), update the plan doc itself
  rather than letting the code silently diverge from it.
- The plan's "Explicit non-goals" section is intentional scope control for
  a low-volume (~200 trucks/day), single-balance-per-install system — don't
  introduce message queues, multi-tenant support, or a central
  aggregation service unless the user asks for the Phase 9 (future) work.

## Development workflow

- Before starting any new feature or non-trivial code change, write a
  development plan divided into implementation steps and save it as its own
  file in `docs/plans/` (this is separate from the overarching project plan
  described above — it's a smaller, per-feature/change plan). This exists
  so the plan survives a lost session and so progress can be tracked against
  it, so keep it updated as steps complete.
- Once that plan's work is fully implemented and merged, delete its plan
  file from `docs/plans/` — it's a working document, not permanent
  documentation. (The overarching project plan referenced earlier in this
  file is the exception: it stays until the project itself is fully built.)
- Track progress inside the plan file itself: mark each step done as it's
  finished, and clearly mark which single step is currently in development
  (e.g. a `Status` line per step, or a "Currently in progress" marker) so
  the plan reflects real state if the session is lost.
- The user handles all commits and PRs themselves — never run `git commit`
  or open a PR. Instead, after each deliverable, suggest a small commit
  message and a PR description for the user to use.
- **Verify each workspace in the environment it actually runs in
  production, not uniformly** (updated 2026-10-21 — a native, non-container
  `npm install` now works on Windows dev machines, confirmed on more than
  one, resolving `@serialport/bindings-cpp` via its bundled prebuilt
  binary with no toolchain needed; the previous blanket "local install
  doesn't work" note is outdated. **Correction (2026-10-24, confirmed
  on-site on the first definitive production PC):** `better-sqlite3` is
  *not* toolchain-free like `@serialport/bindings-cpp` — its own `install`
  script always runs `node-gyp rebuild` from source regardless of the
  prebuilt binaries it ships in its npm package, so a clean Windows
  machine still needs Python 3.x and a C++ build toolchain (Visual Studio
  Build Tools, "Desktop development with C++") before the root
  `npm install` succeeds at all. The 2026-10-21 dev machines evidently
  already had that toolchain installed for an unrelated reason, which is
  why it looked toolchain-free from there. See
  `docs/runbooks/per-pc-deployment.md` prerequisites.):
  - **`core-service` and `admin-ui` ship inside the Docker image**
    (`docker/Dockerfile.core-service` builds both and the container serves
    the result) — the Linux Alpine container is still the *authoritative*
    verification for these two, since that's literally the artifact that
    runs in production. Native Windows runs of their lint/typecheck/test
    are a fine quick sanity check, but verify any change touching them
    (and always re-verify before considering packaging/Docker work done)
    via: `docker run --rm -v "$(pwd):/app" -w /app node:24-alpine sh -c
    "apk add --no-cache python3 make g++ && npm install && <command>"` (on
    Windows Git Bash, prefix with `MSYS_NO_PATHCONV=1` so `-w /app` isn't
    mangled into a Windows path). This also regenerates `package-lock.json`
    correctly when dependencies change. Still prefer a pure-JS dependency
    over a native one for these two apps where reasonable (as was done for
    password hashing, `bcryptjs` instead of `bcrypt`) — a native dep adds
    an Alpine toolchain requirement to the image build, not because local
    verification is blocked anymore.
  - **`print-bridge` and `scale-bridge` are native Windows processes**,
    installed via NSSM and never containerized (USB/COM-port access from
    Docker on Windows is unreliable — see master plan §4.5/§11). For these
    two, verify natively on Windows directly (`npm install`, then
    `npm run build|test --workspace=@tare/print-bridge` /
    `@tare/scale-bridge`) — that now matches their real production runtime
    better than the Alpine container ever did, since the container's
    `serialport` binary is a Linux/musl build that's never the one actually
    shipped.
  - **Don't mix the two without a clean reinstall**: switching a shared
    root `node_modules` between a native Windows install and a container
    install corrupts `node_modules/.bin/*` shims for the other environment
    (symptom: `node.exe: not found` inside the container, or
    `'<tool>' não é reconhecido` natively). If you've just run one and need
    the other, delete `node_modules` everywhere first and reinstall clean
    in the target environment.
