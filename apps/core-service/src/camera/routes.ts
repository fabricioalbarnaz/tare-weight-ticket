import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/client.js';
import type { ScaleClient, ScaleReadResult } from '../scale/types.js';
import type { DriverSignalAdapter } from '../driver-signal/types.js';
import type { PrintService } from '../printing/print-service.js';
import type { EntranceResult, ExitResult, SessionService } from '../tickets/session-service.js';
import type { RawEventSource } from '../db/schema.js';
import { normalizePlateReading, type NormalizedPlateResult } from '../domain/plate-normalization.js';
import type { PlateNormalizationConfig } from '../domain/plate-normalization-config.js';
import type { SystemConfigRepository } from '../system-config/repository.js';
import { parseAnprXml, type AnprXmlEvent } from './anpr-xml.js';
import { normalizeCameraPayload, type NormalizedCameraEvent } from './normalize.js';
import { saveCameraImages, type CameraImageField } from './image-storage.js';
import { verifyPlateWithAi, type AiImageClient } from './ai-plate-verification.js';
import type { WeighingEvents } from './weighing-events.js';

export interface CameraRoutesOptions {
  db: Db;
  plateNormalizationConfig: PlateNormalizationConfig;
  sessionService: SessionService;
  scaleClient: ScaleClient;
  driverSignalAdapter: DriverSignalAdapter;
  systemConfigRepository: SystemConfigRepository;
  printService: PrintService;
  /** `null` when `@tare/shared`'s `ClaudeService` wasn't configured at startup (e.g. missing `CLAUDE_API_TOKEN`/`CLAUDE_MODEL`) — see `ai-plate-verification.ts`. */
  claudeService: AiImageClient | null;
  /** Per-character confidence threshold that triggers the AI check — see `ai-plate-verification-config.ts`. */
  characterConfidenceThreshold: number;
  /**
   * `exitAt` of the most recently closed ticket (any plate), or null if
   * none has ever closed — see docs/plans/2026-11-03-camera-post-release-debounce-plan.md.
   */
  getMostRecentExitAt: () => Date | null;
  /** How long after that to discard any camera webhook outright, regardless of which plate it reports. */
  postReleaseDebounceMs: number;
  /**
   * `entryAt`/`exitAt` of the most recent ticket for a specific plate, or
   * null if that plate has none — see
   * docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md.
   */
  getMostRecentEntryAtByPlate: (plate: string) => Date | null;
  getMostRecentExitAtByPlate: (plate: string) => Date | null;
  /** How long after a reading for a given plate/direction to discard a further reading for that same plate/direction. */
  duplicatePlateDebounceMs: number;
  /** How soon after a ticket's entryAt an exit reading may close it — see `checkTooSoonAfterEntry`. */
  minTicketDurationMs: number;
  /** Base folder the three camera JPEGs are saved under — see `camera/image-storage.ts`. */
  imagesDir: string;
  recordRawEvent: (source: RawEventSource, rawPayload: unknown) => void;
  /** Narrates each reading for the Admin UI's live weighing panel — see docs/plans/2026-11-05-operator-live-weighing-panel.md. */
  weighingEvents: WeighingEvents;
}

const ANPR_XML_FIELD_NAME = 'anpr.xml';

const IMAGE_FIELD_NAMES: readonly CameraImageField[] = ['detectionPicture', 'featurePicture', 'licensePlatePicture'];

/** How much of an unusable `anpr.xml` part to put in the log line. */
const IGNORED_XML_LOG_CHARS = 500;

/**
 * The real camera push is `multipart/form-data`: one `anpr.xml` part (the
 * event metadata this system cares about) plus three JPEG parts. The three
 * image parts' own field names are **not** `detectionPicture`/
 * `featurePicture`/`licensePlatePicture` — they're GUID-looking strings
 * (e.g. `GU4696184812578325835722`), confirmed by a real capture from this
 * install (docs/runbooks/hikvision-anpr-raw-payload-example.md, superseding
 * the master plan §7 item 3 desk-research capture this system was
 * originally built against). Every part is read into a buffer (so the
 * request body is fully consumed either way); every non-XML file part is
 * returned keyed by its own field name, for the caller to re-key by
 * picture type once it has parsed `anpr.xml`'s `pictureInfoList` (the only
 * place that mapping exists). `xml` is `null` if there was no `anpr.xml`
 * part; `fieldNames` lists every part received (for logging an unusable
 * push).
 */
async function readAnprPushParts(
  request: FastifyRequest,
): Promise<{ xml: string | null; fieldNames: string[]; fileParts: Map<string, Buffer> }> {
  let xml: string | null = null;
  const fieldNames: string[] = [];
  const fileParts = new Map<string, Buffer>();

  for await (const part of request.parts()) {
    fieldNames.push(part.fieldname);
    if (part.type === 'file') {
      const buffer = await part.toBuffer();
      if (part.fieldname === ANPR_XML_FIELD_NAME) {
        xml = buffer.toString('utf8');
      } else {
        fileParts.set(part.fieldname, buffer);
      }
    }
  }

  return { xml, fieldNames, fileParts };
}

/**
 * Re-keys the non-XML file parts (keyed by their own GUID-looking field
 * name) by picture type, using `anpr.xml`'s own `pictureInfoList` as the
 * only source of that mapping (`pId` is the field name, `type` is which
 * picture it is) — see `readAnprPushParts`.
 */
function matchImagesToParts(
  event: AnprXmlEvent,
  fileParts: Map<string, Buffer>,
): Partial<Record<CameraImageField, Buffer>> {
  const images: Partial<Record<CameraImageField, Buffer>> = {};
  for (const { pId, type } of event.pictureInfoList) {
    const buffer = fileParts.get(pId);
    if (buffer && (IMAGE_FIELD_NAMES as string[]).includes(type)) {
      images[type as CameraImageField] = buffer;
    }
  }
  return images;
}

/**
 * Acknowledges (200) a camera push this system can't use — no `anpr.xml`
 * part, or one that isn't an ANPR event (no `deviceID`/`dateTime`) —
 * instead of rejecting it with 400. The camera has `checkResponseEnabled`
 * on, so a non-2xx makes it retry the same push indefinitely (observed
 * 2026-11-10: a 400 every ~10 s for hours on the entrance camera, with real
 * plate reads apparently stuck behind it) — see
 * docs/plans/2026-11-10-camera-ack-non-anpr-events-plan.md. Nothing else
 * happens for an ignored push: no ticket, scale read, signal or print.
 */
function ignoreUnusablePush(
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
  reason: string,
  fieldNames: string[],
  xml: string | null,
): void {
  request.log.warn(
    { direction, reason, fieldNames, xmlSample: xml?.slice(0, IGNORED_XML_LOG_CHARS) ?? null },
    `camera: ${direction} push ignored (acknowledged with 200 so the camera does not retry it) — ${reason}`,
  );
  reply.send({ kind: 'ignored', reason });
}

/**
 * Reads and parses the push's `anpr.xml`, alongside whichever of the three
 * camera images were present. Returns `null` (and has already replied via
 * `ignoreUnusablePush`) when the push isn't a usable ANPR event.
 */
async function readAnprEvent(
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
): Promise<{ event: AnprXmlEvent; images: Partial<Record<CameraImageField, Buffer>> } | null> {
  const { xml, fieldNames, fileParts } = await readAnprPushParts(request);
  if (xml === null) {
    ignoreUnusablePush(request, reply, direction, `missing "${ANPR_XML_FIELD_NAME}" part`, fieldNames, null);
    return null;
  }

  try {
    const event = parseAnprXml(xml);
    return { event, images: matchImagesToParts(event, fileParts) };
  } catch (err) {
    ignoreUnusablePush(request, reply, direction, (err as Error).message, fieldNames, xml);
    return null;
  }
}

/** How `PlateNormalizationLogger`-less callers (here, and the Admin UI timeline) label which fallback resolved a correction. */
type PlateCorrectionMethod = 'recurring_table' | 'ocr_format_fallback' | 'confusion_table_fallback' | 'extra_character_removed';

/**
 * When `correctedByExtraCharacterRemoval` and one of the other three flags
 * are both set (an extra character was dropped *and* the resulting plate
 * needed the table/OCR fallback to be confirmed), the other flag's method
 * wins — `readPlate`/`correctedPlate` on the logged event already differ
 * in length, which is enough to tell the two apart later.
 * `extra_character_removed` only applies when dropping the character was,
 * on its own, enough to produce a recognized format.
 */
function plateCorrectionMethod(result: NormalizedPlateResult): PlateCorrectionMethod | null {
  if (result.correctedFromRecurringPlates) return 'recurring_table';
  if (result.correctedByOcrConfusion) return 'ocr_format_fallback';
  if (result.correctedByConfusionTableFallback) return 'confusion_table_fallback';
  if (result.correctedByExtraCharacterRemoval) return 'extra_character_removed';
  return null;
}

/**
 * Runs the plate-normalization module (`domain/plate-normalization.ts`) on
 * the camera's own reading — right after `normalizeCameraPayload`, before
 * any debounce/preemption check or the scale capture — so a corrected
 * plate drives the entire rest of the flow (debounce, scale preemption
 * keying, ticket matching) exactly like a plate the camera read cleanly.
 * Runs on `event.readQuality.readPlate` (the pre-reliability-filter read),
 * not `event.rawPlate`, so a reading the 70%-confidence gate would
 * otherwise discard as unreadable still gets a chance to be rescued — if
 * normalization can't fix it, it falls through to that same discard,
 * unchanged. `event.readQuality` itself (what's logged to the
 * entrance/exit raw_events row) is never touched here — it always keeps
 * the plate exactly as the camera read it, for audit/investigation. When
 * a correction does happen, it's also recorded as its own
 * `plate_normalization` raw_events row (never linked to a ticket — there
 * isn't one yet at this point) so it shows up as its own item in the
 * Admin UI's timeline, distinct from the entrance/exit reading itself.
 * Returns whether a correction was applied, alongside the (possibly
 * updated) event — `applyAiPlateVerification` below uses that to skip the
 * AI check entirely whenever this already fixed the reading.
 */
function applyPlateNormalization(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
): { event: NormalizedCameraEvent; corrected: boolean } {
  const result = normalizePlateReading(
    options.db,
    {
      plate: event.readQuality.readPlate,
      confidenceLevel: event.readQuality.confidenceLevel,
      charConfidence: event.readQuality.plateCharBelieve,
    },
    options.plateNormalizationConfig,
    request.log,
  );

  const method = plateCorrectionMethod(result);
  if (method === null) return { event, corrected: false };

  options.recordRawEvent('plate_normalization', {
    direction,
    cameraId: event.cameraId,
    plate: result.plate,
    readPlate: event.readQuality.readPlate,
    correctedPlate: result.plate,
    correctionMethod: method,
  });

  return { event: { ...event, rawPlate: result.plate }, corrected: true };
}

/**
 * Runs the AI plate-verification check (`ai-plate-verification.ts`) right
 * after plate normalization, on `event.readQuality` (the pre-reliability-
 * filter read) just like normalization itself — so a correction here also
 * drives the rest of the reading's flow (debounce keys, scale-preemption
 * keying, ticket matching), and can rescue a reading the 70%-confidence
 * gate would otherwise discard. Skipped entirely when normalization already
 * corrected the plate (`normalizationCorrected`), at the user's explicit
 * request — see docs/plans/2026-12-22-ai-plate-verification-plan.md. Uses
 * the camera's own in-memory `licensePlatePicture` buffer (`images`,
 * captured before `saveCameraImages` writes it to disk), not the saved
 * file path, so this doesn't depend on that save having already succeeded.
 * A correction is recorded as its own `ai_plate_verification` raw_events
 * row (never linked to a ticket, same as `plate_normalization`'s); when
 * nothing was attempted (no low-confidence character, no Claude service
 * configured, no image, or the API call itself failed), nothing is
 * recorded — `verifyPlateWithAi` already logged why.
 */
async function applyAiPlateVerification(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
  normalizationCorrected: boolean,
  images: Partial<Record<CameraImageField, Buffer>>,
): Promise<NormalizedCameraEvent> {
  if (normalizationCorrected) return event;

  const result = await verifyPlateWithAi(
    options.claudeService,
    options.characterConfidenceThreshold,
    { plate: event.readQuality.readPlate, charConfidence: event.readQuality.plateCharBelieve },
    images.licensePlatePicture,
    request.log,
  );
  if (!result.attempted) return event;

  options.recordRawEvent('ai_plate_verification', {
    direction,
    cameraId: event.cameraId,
    readPlate: event.readQuality.readPlate,
    aiResponse: result.aiResponse,
    correctedPlate: result.plate,
    corrected: result.corrected,
  });

  return result.corrected ? { ...event, rawPlate: result.plate } : event;
}

/**
 * Discards a camera reading that arrives too soon after the last ticket
 * closed, regardless of which plate it reports — see
 * docs/plans/2026-11-03-camera-post-release-debounce-plan.md. A released
 * truck rolling back slightly can re-trigger either camera, which then
 * reads the *other* plate of the same articulated rig (tractor vs.
 * trailer), so matching on "same plate" can't catch this; only recency of
 * the last release can. Returns true (and has already replied) when the
 * reading was discarded.
 */
function checkPostReleaseDebounce(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
  triggeredAt: Date,
): boolean {
  const lastExitAt = options.getMostRecentExitAt();
  if (lastExitAt === null) return false;

  const msSinceLastExit = triggeredAt.getTime() - lastExitAt.getTime();
  if (msSinceLastExit < 0 || msSinceLastExit >= options.postReleaseDebounceMs) return false;

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId, direction, msSinceLastExit },
    `camera: ${direction} reading discarded — received ${msSinceLastExit}ms after the last ticket closed, inside the post-release debounce window (likely a truck rollback bounce; see docs/plans/2026-11-03-camera-post-release-debounce-plan.md)`,
  );
  options.recordRawEvent(direction === 'entrance' ? 'camera_entrance' : 'camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'post_release_debounce',
    msSinceLastExit,
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_debounced' });
  return true;
}

/**
 * Discards a reading for a plate that was already read, in the same
 * direction, less than `duplicatePlateDebounceMs` ago — see
 * docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md. Distinct
 * from `checkPostReleaseDebounce` (global, time-only, exists precisely
 * because that rollback bounce reads the *other* plate of the rig) and
 * from `checkPreempted` (a *different* plate interrupting an in-progress
 * capture). This one is the plain case: the same plate, same direction,
 * twice in quick succession (an idling truck re-triggering a camera, or a
 * duplicated push). An unreadable plate (`rawPlate === ''`) is never
 * debounced and never debounces a later reading — there is nothing
 * reliable to match. Returns true (and has already replied) when the
 * reading was discarded.
 */
function checkDuplicatePlateRead(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
  triggeredAt: Date,
): boolean {
  if (event.rawPlate === '') return false;

  const lastSameDirectionAt =
    direction === 'entrance'
      ? options.getMostRecentEntryAtByPlate(event.rawPlate)
      : options.getMostRecentExitAtByPlate(event.rawPlate);
  if (lastSameDirectionAt === null) return false;

  const msSinceLastSameDirectionRead = triggeredAt.getTime() - lastSameDirectionAt.getTime();
  if (msSinceLastSameDirectionRead < 0 || msSinceLastSameDirectionRead >= options.duplicatePlateDebounceMs) {
    return false;
  }

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId, direction, msSinceLastSameDirectionRead },
    `camera: ${direction} reading discarded — received ${msSinceLastSameDirectionRead}ms after the last ${direction} reading for this same plate, inside the duplicate-plate debounce window (see docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md)`,
  );
  options.recordRawEvent(direction === 'entrance' ? 'camera_entrance' : 'camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'duplicate_plate_read',
    msSinceLastSameDirectionRead,
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_duplicate' });
  return true;
}

/**
 * Discards a reading for a plate that already has an entrance or exit
 * reading in flight right now — i.e. accepted by one of these two handlers
 * but not yet finished (still waiting on the scale, or on its ticket
 * write). Entrance and exit share one `inFlightPlates` set so this catches
 * a same-direction race (two pushes for the same plate, e.g. a camera
 * retry while the first is still being processed) and, just as important,
 * a cross-direction one: two webhooks for the same plate landing close
 * enough together that the second one's checks below (post-release/
 * duplicate-plate debounce, minimum ticket duration) run before the first
 * has committed anything, so none of them see it yet. A registered
 * internal truck's tare resolves identically regardless of ticket state,
 * so neither direction's own gates ever catch that case on their own — see
 * docs/runbooks/known-ticket-failure-patterns.md ("entrance and exit
 * racing for the same plate, internal truck via tare") for the concrete
 * ticket pair this was missing. Checked first, before any of the
 * direction-specific checks, so it closes the race for all of them at
 * once. Returns true (and has already replied) when the reading was
 * discarded; an unreadable plate (`''`) is never locked or checked against
 * — same reasoning as `checkDuplicatePlateRead`.
 */
function checkConcurrentSamePlate(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
  triggeredAt: Date,
  inFlightPlates: Set<string>,
): boolean {
  if (event.rawPlate === '' || !inFlightPlates.has(event.rawPlate)) return false;

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId, direction },
    `camera: ${direction} reading discarded — a reading for this same plate (entrance or exit) is already being processed; see docs/runbooks/known-ticket-failure-patterns.md`,
  );
  options.recordRawEvent(direction === 'entrance' ? 'camera_entrance' : 'camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'concurrent_reading_same_plate',
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_concurrent_same_plate' });
  return true;
}

/**
 * Discards a reading whose scale capture was preempted by a newer reading
 * for a different plate (the scale is one platform, so the new plate means
 * this truck is no longer the one being weighed) — see
 * docs/plans/2026-11-10-preempt-scale-read-on-new-plate-plan.md. Discarded
 * entirely by design: no ticket, no driver signal, no print, and no
 * weighing-result event (the live panel already switched to the new
 * plate; a late result for this one would overwrite it). Only a raw event
 * is kept for traceability. Returns true (and has already replied) when the
 * reading was discarded.
 */
function checkPreempted(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  direction: 'entrance' | 'exit',
  event: NormalizedCameraEvent,
  triggeredAt: Date,
  scaleResult: ScaleReadResult,
): boolean {
  if (scaleResult.failureReason !== 'preempted') return false;

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId, direction, waitedMs: scaleResult.waitedMs },
    `camera: ${direction} reading discarded — its weight capture was preempted by a newer reading for a different plate (see docs/plans/2026-11-10-preempt-scale-read-on-new-plate-plan.md)`,
  );
  options.recordRawEvent(direction === 'entrance' ? 'camera_entrance' : 'camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'preempted_by_new_plate',
    waitedMs: scaleResult.waitedMs,
    attemptsUsed: scaleResult.attemptsUsed,
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_preempted' });
  return true;
}

/**
 * Discards an exit reading for a plate the system cannot resolve to any
 * ticket action right now — no exact `OPEN` ticket, no re-weigh candidate,
 * no plate-misread deduction candidate, and no active internal-truck tare
 * (`SessionService.hasResolvableExitCandidate`, which mirrors
 * `handleExitReading`'s own decision tree) — see master plan §5/§11 "Exit
 * reading discarded when no ticket can be resolved" and
 * docs/plans/2026-11-23-exit-no-ticket-discard-plan.md. Checked *before*
 * the scale capture starts: a truck is never weighed for a reading that
 * cannot be attributed to any ticket. Deliberately does not apply to an
 * unreliable/unreadable plate (`event.rawPlate === ''`) — that case is
 * unchanged, handled downstream as `plate_unreadable`. Does not remove the
 * `ANOMALY` outcome from the system: if a candidate *is* found here but
 * the scale capture then fails, `handleExitReading` still falls through to
 * `flagAnomaly`, unchanged. Returns true (and has already replied) when
 * the reading was discarded.
 */
function checkNoResolvableExitCandidate(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  event: NormalizedCameraEvent,
  triggeredAt: Date,
): boolean {
  if (event.rawPlate === '') return false;
  if (options.sessionService.hasResolvableExitCandidate(event.rawPlate, event.readQuality, triggeredAt)) {
    return false;
  }

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId },
    'camera: exit reading discarded — no OPEN ticket, re-weigh candidate, or plate-misread deduction candidate found for this plate; weight capture skipped entirely (see docs/plans/2026-11-23-exit-no-ticket-discard-plan.md)',
  );
  options.recordRawEvent('camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'no_matching_ticket_for_exit',
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_no_matching_ticket' });
  return true;
}

/**
 * Discards an exit reading that would close a ticket less than
 * `minTicketDurationMs` after its `entryAt` — see master plan §5/§11
 * "Minimum ticket duration" and
 * docs/plans/2026-12-10-min-ticket-duration-plan.md. Checked *before* the
 * scale capture starts, same as `checkNoResolvableExitCandidate` — a truck
 * is never weighed for a reading this rule is going to reject anyway. Uses
 * `SessionService.findExitCandidateEntryAtForMinDuration`, which mirrors
 * `handleExitReading`'s own cascade and deliberately returns `null` (never
 * discarded here) for an unreadable plate or for a reading that would only
 * resolve via one of the two internal-truck tare paths — those create and
 * close a ticket in the same transaction, so there's no real elapsed time
 * to check. Returns true (and has already replied) when the reading was
 * discarded.
 */
function checkTooSoonAfterEntry(
  options: CameraRoutesOptions,
  request: FastifyRequest,
  reply: FastifyReply,
  event: NormalizedCameraEvent,
  triggeredAt: Date,
): boolean {
  const entryAt = options.sessionService.findExitCandidateEntryAtForMinDuration(
    event.rawPlate,
    event.readQuality,
    triggeredAt,
  );
  if (entryAt === null) return false;

  const msSinceEntry = triggeredAt.getTime() - entryAt.getTime();
  if (msSinceEntry >= options.minTicketDurationMs) return false;

  request.log.warn(
    { plate: event.rawPlate, cameraId: event.cameraId, msSinceEntry },
    `camera: exit reading discarded — received ${msSinceEntry}ms after the matching ticket's entry, under the minimum ticket duration (see docs/plans/2026-12-10-min-ticket-duration-plan.md)`,
  );
  options.recordRawEvent('camera_exit', {
    rawPlate: event.rawPlate,
    cameraId: event.cameraId,
    triggeredAt,
    discarded: 'too_soon_after_entry',
    msSinceEntry,
    ...event.readQuality,
    imagePaths: event.imagePaths,
  });
  reply.send({ kind: 'reading_too_soon_after_entry' });
  return true;
}

export function registerCameraRoutes(app: FastifyInstance, options: CameraRoutesOptions): void {
  // Plates with a reading currently in flight (from acceptance until the
  // handler finishes, success or discard) — shared between both handlers
  // below so an entrance and an exit for the same plate can never race
  // each other. See `checkConcurrentSamePlate`.
  const inFlightPlates = new Set<string>();

  app.post('/webhooks/camera/entrance', async (request, reply) => {
    // Captured before the scale wait — only used for the post-release
    // debounce check below, which is about when the truck physically
    // re-triggered the camera, not when its weighing finished. entryAt
    // itself comes from `weighingFinishedAt`, captured after the scale
    // read below. The camera's own `dateTime` is not trusted for either —
    // its clock isn't kept in sync with the server.
    const triggeredAt = new Date();

    const anprResult = await readAnprEvent(request, reply, 'entrance');
    if (anprResult === null) return;

    const { event: normalizedEvent, corrected: normalizationCorrected } = applyPlateNormalization(
      options,
      request,
      'entrance',
      normalizeCameraPayload(anprResult.event),
    );
    const verifiedEvent = await applyAiPlateVerification(
      options,
      request,
      'entrance',
      normalizedEvent,
      normalizationCorrected,
      anprResult.images,
    );
    const imagePaths = await saveCameraImages(
      options.imagesDir,
      'entrance',
      verifiedEvent.rawPlate,
      anprResult.images,
    ).catch((err: unknown) => {
      request.log.warn({ err }, 'camera: failed to save camera images, continuing without them');
      return {};
    });
    const event: NormalizedCameraEvent = { ...verifiedEvent, imagePaths };
    if (checkConcurrentSamePlate(options, request, reply, 'entrance', event, triggeredAt, inFlightPlates)) return;
    if (event.rawPlate !== '') inFlightPlates.add(event.rawPlate);

    try {
      if (checkPostReleaseDebounce(options, request, reply, 'entrance', event, triggeredAt)) return;
      if (checkDuplicatePlateRead(options, request, reply, 'entrance', event, triggeredAt)) return;

      options.weighingEvents.emitPlateReceived({ direction: 'entrance', rawPlate: event.rawPlate });

      const scaleResult = await options.scaleClient.readStableWeight({
        logger: request.log,
        direction: 'entrance',
        plate: event.rawPlate,
        // Already normalized ('' when unreadable) — a readable plate preempts
        // any in-flight read for a different plate.
        plateKey: event.rawPlate,
      });
      if (checkPreempted(options, request, reply, 'entrance', event, triggeredAt, scaleResult)) return;
      const { weightKg, weightCaptureFailed, failureReason, waitedMs, attemptsUsed } = scaleResult;
      // Captured right after the scale read settles (or gives up) — this is
      // entryAt: the moment the weighing itself finished, not when the truck
      // crossed the camera (see docs/plans/2026-11-04-ticket-timestamp-from-weighing-plan.md).
      const weighingFinishedAt = new Date();

      const result = options.sessionService.handleEntranceReading({
        rawPlate: event.rawPlate,
        cameraId: event.cameraId,
        timestamp: event.timestamp,
        readQuality: event.readQuality,
        imagePaths: event.imagePaths,
        weighingFinishedAt,
        weightKg,
        weightCaptureFailed,
        failureReason,
        waitedMs,
        attemptsUsed,
      });

      options.weighingEvents.emitWeighingResult({
        direction: 'entrance',
        rawPlate: event.rawPlate,
        weightKg,
        weightCaptureFailed,
        failureReason,
        outcome: result.kind,
        ticket: 'ticket' in result ? result.ticket : undefined,
      });

      // Signaled only after handleEntranceReading above has returned — i.e.
      // only once the reading is durably recorded — never before. Releasing
      // the truck is irreversible (it can't be re-weighed), so the record
      // must exist first; signaling first risked releasing a truck whose
      // weight/plate was never actually saved (e.g. a DB write failure, or a
      // plate that only normalizes to empty inside the session service),
      // which would make that load unbillable (2026-11-04).
      //
      // Deliberate reversal of the earlier "always signal, truck never
      // stuck" design: once a weight is never recoverable after the truck
      // leaves the scale, releasing it without one is worse than holding it
      // — the operator's manual release button is the only way forward from
      // here until the record is corrected (see docs/plans/2026-10-27-...).
      // An unreadable plate withholds the signal for the same reason (added
      // 2026-11-03): with no plate, a captured weight can never be attributed
      // to a truck afterward, which blocks payment downstream — see
      // docs/plans/2026-11-03-withhold-signal-on-unreadable-plate-plan.md.
      if (!options.systemConfigRepository.getSirenConfig().sirenInEnabled) {
        // Short-circuits ahead of every other condition below — disabled by
        // config means the signal never fires, period, regardless of how
        // clean the reading was. See
        // docs/plans/2026-12-01-siren-enable-config-plan.md.
        request.log.warn({}, 'camera: entrance driver signal disabled by config, withholding signal');
      } else if (result.kind === 'plate_unreadable') {
        request.log.warn({}, 'camera: entrance plate unreadable, withholding driver signal — truck held pending manual intervention');
      } else if (weightCaptureFailed) {
        request.log.warn(
          { plate: event.rawPlate, failureReason },
          'camera: entrance weight capture failed, withholding driver signal — truck held pending manual correction',
        );
      } else if (weightKg === 0) {
        // A stable zero-weight reading is a successful capture, not a
        // failure — the ticket is created normally above — but it's
        // suspicious enough (truck loaded or empty) to hold the driver for
        // manual review instead of signaling. See
        // docs/plans/2026-12-01-siren-zero-weight-suppression-plan.md.
        request.log.warn(
          { plate: event.rawPlate },
          'camera: entrance weight captured as zero, withholding driver signal — truck held pending manual intervention',
        );
      } else {
        await options.driverSignalAdapter.signalDriver('in');
      }

      // Internal trucks (master plan §11) can close a ticket right on the
      // entrance leg — the exit leg comes from the registered tare, not a
      // later webhook — so printing has to be triggered here too, not just
      // in the exit handler below.
      if (result.kind === 'ticket_closed_via_tare' || result.kind === 'ticket_closed_via_tare_by_deduction') {
        await options.printService.printIfNeeded(result.ticket);
      }

      reply.send(toResponseBody(result));
    } finally {
      if (event.rawPlate !== '') inFlightPlates.delete(event.rawPlate);
    }
  });

  app.post('/webhooks/camera/exit', async (request, reply) => {
    // See the matching comment in the entrance handler — triggeredAt is
    // debounce-only, exitAt comes from weighingFinishedAt below.
    const triggeredAt = new Date();

    const anprResult = await readAnprEvent(request, reply, 'exit');
    if (anprResult === null) return;

    const { event: normalizedEvent, corrected: normalizationCorrected } = applyPlateNormalization(
      options,
      request,
      'exit',
      normalizeCameraPayload(anprResult.event),
    );
    const verifiedEvent = await applyAiPlateVerification(
      options,
      request,
      'exit',
      normalizedEvent,
      normalizationCorrected,
      anprResult.images,
    );
    const imagePaths = await saveCameraImages(
      options.imagesDir,
      'exit',
      verifiedEvent.rawPlate,
      anprResult.images,
    ).catch((err: unknown) => {
      request.log.warn({ err }, 'camera: failed to save camera images, continuing without them');
      return {};
    });
    const event: NormalizedCameraEvent = { ...verifiedEvent, imagePaths };
    if (checkConcurrentSamePlate(options, request, reply, 'exit', event, triggeredAt, inFlightPlates)) return;
    if (event.rawPlate !== '') inFlightPlates.add(event.rawPlate);

    try {
      if (checkPostReleaseDebounce(options, request, reply, 'exit', event, triggeredAt)) return;
      if (checkDuplicatePlateRead(options, request, reply, 'exit', event, triggeredAt)) return;
      if (checkNoResolvableExitCandidate(options, request, reply, event, triggeredAt)) return;
      if (checkTooSoonAfterEntry(options, request, reply, event, triggeredAt)) return;

      options.weighingEvents.emitPlateReceived({ direction: 'exit', rawPlate: event.rawPlate });

      const scaleResult = await options.scaleClient.readStableWeight({
        logger: request.log,
        direction: 'exit',
        plate: event.rawPlate,
        plateKey: event.rawPlate,
      });
      if (checkPreempted(options, request, reply, 'exit', event, triggeredAt, scaleResult)) return;
      const { weightKg, weightCaptureFailed, failureReason, waitedMs, attemptsUsed } = scaleResult;
      // See the matching comment in the entrance handler.
      const weighingFinishedAt = new Date();

      const result = options.sessionService.handleExitReading({
        rawPlate: event.rawPlate,
        cameraId: event.cameraId,
        timestamp: event.timestamp,
        readQuality: event.readQuality,
        imagePaths: event.imagePaths,
        weighingFinishedAt,
        weightKg,
        weightCaptureFailed,
        failureReason,
        waitedMs,
        attemptsUsed,
      });

      options.weighingEvents.emitWeighingResult({
        direction: 'exit',
        rawPlate: event.rawPlate,
        weightKg,
        weightCaptureFailed,
        failureReason,
        outcome: result.kind,
        ticket: 'ticket' in result ? result.ticket : undefined,
      });

      // See the matching comment in the entrance handler — signaled only
      // after handleExitReading above has returned successfully.
      if (!options.systemConfigRepository.getSirenConfig().sirenOutEnabled) {
        // See the matching comment in the entrance handler.
        request.log.warn({}, 'camera: exit driver signal disabled by config, withholding signal');
      } else if (result.kind === 'plate_unreadable') {
        request.log.warn({}, 'camera: exit plate unreadable, withholding driver signal — truck held pending manual intervention');
      } else if (weightCaptureFailed) {
        request.log.warn(
          { plate: event.rawPlate, failureReason },
          'camera: exit weight capture failed, withholding driver signal — truck held pending manual correction',
        );
      } else if (weightKg === 0) {
        // See the matching comment in the entrance handler.
        request.log.warn(
          { plate: event.rawPlate },
          'camera: exit weight captured as zero, withholding driver signal — truck held pending manual intervention',
        );
      } else {
        await options.driverSignalAdapter.signalDriver('out');
      }

      // ticket_reweighed and ticket_closed_by_deduction (master plan §5/§11)
      // are already CLOSED the moment handleExitReading returns them — print
      // exactly like a normal ticket_closed.
      if (
        result.kind === 'ticket_closed' ||
        result.kind === 'ticket_reweighed' ||
        result.kind === 'ticket_closed_by_deduction' ||
        result.kind === 'ticket_closed_via_tare_by_deduction'
      ) {
        await options.printService.printIfNeeded(result.ticket);
      }

      reply.send(toResponseBody(result));
    } finally {
      if (event.rawPlate !== '') inFlightPlates.delete(event.rawPlate);
    }
  });
}

function toResponseBody(result: EntranceResult | ExitResult): { kind: string; ticketId?: number } {
  return 'ticket' in result ? { kind: result.kind, ticketId: result.ticket.id } : { kind: result.kind };
}
