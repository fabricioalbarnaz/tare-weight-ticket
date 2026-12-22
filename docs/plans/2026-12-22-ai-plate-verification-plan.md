# AI plate-verification check (low-confidence characters)

**Status:** implemented and verified (Alpine container, isolated copy:
`lint` clean except the already-documented pre-existing
`.scratch-query.js` errors; `build`/`typecheck` clean for
`@tare/shared`/`@tare/core-service`; `test` — full-suite run hit 8 of the
already-documented pre-existing container-load `beforeEach`/`createDb`
hook-timeout flakes, confirmed non-reproducing by re-running all 8
affected files in isolation, 72/72 in `camera/routes.test.ts` including
the 4 new tests). Not yet committed or deployed to any production
install. Pending user review before deleting this plan file per
`CLAUDE.md`'s workflow.

## Decision (requested by user, 2026-12-22)

Whenever a camera reading carries a character with confidence below a
configurable threshold, send the camera's own `licensePlatePicture` image
to Claude and replace only that low-confidence character if Claude's
reading differs — never the whole plate. Fixed model choice: Claude Opus
5.5, `effort: medium` (already decided earlier in this session).

Clarified with the user (AskUserQuestion):
- The check is skipped entirely whenever plate-normalization
  (`domain/plate-normalization.ts`) already corrected the reading — any of
  its 3 correction methods (recurring-table match, OCR-confusion
  substitution, or the combinatorial fallback), not just the ones that
  query the `plates` table. A passthrough (plate already valid, step 1,
  no correction) does **not** block this check.
- Runs right after plate-normalization, before the confidence gate
  (`MIN_CONFIDENCE_LEVEL`), debounce, preemption, and ticket matching —
  same position as normalization itself, so a correction here drives the
  rest of the reading's flow too.
- Runs on both entrance and exit.
- If Claude's response isn't a recognized plate format, or is a different
  length than the camera's read, the response is ignored entirely (logged
  only, no correction).
- New env var `CONFIABILITY_CHARACTER_TO_ACTIVATE_AI` — no
  business-meaningful default, always read from the environment; unset or
  non-numeric falls back to `0` only so the app doesn't crash (which in
  practice disables the check until explicitly configured).
- Errors calling the Claude API never block the flow — logged and
  skipped.
- Logs both the request sent to Claude and its raw response, success or
  rejected/error path alike.
- A raw_events row records whether the plate was corrected or not
  (`corrected: true/false`) — this is for investigation only, not
  surfaced in the Admin UI.

## Steps

### Step 1 — `ClaudeService` (packages/shared) gains image + effort support

`packages/shared/src/claude.ts`: `ClaudeMessageOptions` gains `effort` and
`image` (base64 + media type); `sendMessage` builds a multimodal content
array when an image is given, and adds `output_config.effort` only when
set.

### Step 2 — new config loader

`apps/core-service/src/camera/ai-plate-verification-config.ts`:
`loadAiPlateVerificationConfig` reads `CONFIABILITY_CHARACTER_TO_ACTIVATE_AI`,
falling back to `0` on unset/non-numeric.

### Step 3 — new verification module

`apps/core-service/src/camera/ai-plate-verification.ts`: `verifyPlateWithAi`
— finds low-confidence character positions, calls Claude (via the injectable
`AiImageClient` interface, not the concrete class, for testability),
validates the response (recognized format + same length), splices in only
the differing low-confidence characters. Never throws.

### Step 4 — wire into `camera/routes.ts`

- `applyPlateNormalization` now also returns whether it corrected the
  plate.
- New `applyAiPlateVerification`: skipped when normalization corrected;
  otherwise calls `verifyPlateWithAi` with the in-memory
  `licensePlatePicture` buffer (not the saved file path), records an
  `ai_plate_verification` raw event when a response was actually
  received, and feeds a correction into `event.rawPlate` same as
  normalization does.
- Both entrance/exit handlers call it between `applyPlateNormalization`
  and `saveCameraImages`.
- `CameraRoutesOptions` gains `claudeService`/`characterConfidenceThreshold`.
- New `RawEventSource`: `'ai_plate_verification'` (`db/schema.ts`).

### Step 5 — composition root

- `app.ts`: `BuildAppOptions` gains `claudeService`/`aiPlateVerificationConfig`
  overrides (test-only, same pattern as `cameraImagesDir`/`ticketConfig`).
- `server.ts`: constructs `ClaudeService` defensively (catches the
  constructor's missing-env-var throw, logs a warning, falls back to
  `null` — never blocks startup).
- `.env.example`: documents `CONFIABILITY_CHARACTER_TO_ACTIVATE_AI`.

### Step 6 — tests

- `packages/shared/src/claude.test.ts`: image/effort options.
- `apps/core-service/src/camera/ai-plate-verification-config.test.ts`: new.
- `apps/core-service/src/camera/ai-plate-verification.test.ts`: new.
- `apps/core-service/src/camera/routes.test.ts`: end-to-end webhook cases
  with a fake `claudeService`.

### Step 7 — verification

`lint`/`typecheck`/`test`/`build` across touched workspaces
(`packages/shared`, `apps/core-service`).

## Progress

- [x] Step 1 — `ClaudeService` image/effort support
- [x] Step 2 — config loader
- [x] Step 3 — verification module
- [x] Step 4 — wire into `camera/routes.ts`
- [x] Step 5 — composition root (`app.ts`/`server.ts`/`.env.example`)
- [x] Step 6 — tests
- [x] Step 7 — verification
