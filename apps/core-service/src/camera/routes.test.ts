import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { createDb, type Db } from '../db/client.js';
import { plates } from '../db/schema.js';
import { createTicketRepository, type TicketRepository } from '../tickets/repository.js';
import { createTruckRepository, type TruckRepository } from '../trucks/repository.js';
import { createSystemConfigRepository, type SystemConfigRepository } from '../system-config/repository.js';
import type { ScaleClient, ScaleReadContext, ScaleReadResult } from '../scale/types.js';
import { createTcpScaleClient } from '../scale/tcp-client.js';
import { createPlaceholderFrameParser } from '../scale/placeholder-frame-parser.js';
import { startMockScaleServer, type MockScaleServer } from '../scale/mock-scale-server.js';
import type { DriverSignalAdapter, DriverSignalDirection } from '../driver-signal/types.js';
import type { PrintClient } from '../printing/print-client.js';
import type { AiImageClient } from './ai-plate-verification.js';

let dbPath: string;
let cameraImagesDir: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;
let repo: TicketRepository;
let truckRepo: TruckRepository;
let systemConfigRepo: SystemConfigRepository;
let app: FastifyInstance;
let nextScaleReading: ScaleReadResult;
/** Artificial delay before readStableWeight resolves — see the weighing-finished-timestamp tests below. */
let scaleReadDelayMs: number;
let driverSignalCalls: DriverSignalDirection[];
let printCalls: number;
/** Every context the fake scale client was called with, in order. */
let scaleContexts: (ScaleReadContext | undefined)[];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeScaleClient(): ScaleClient {
  return {
    async readStableWeight(context) {
      scaleContexts.push(context);
      if (scaleReadDelayMs > 0) await delay(scaleReadDelayMs);
      return nextScaleReading;
    },
    getStatus() {
      return { connected: true, lastSeenAt: null };
    },
    close() {},
  };
}

function createFakeDriverSignalAdapter(): DriverSignalAdapter {
  return {
    async signalDriver(direction) {
      driverSignalCalls.push(direction);
    },
    getStatus() {
      return { lastSuccessAt: null, lastFailureAt: null };
    },
  };
}

function createFakePrintClient(): PrintClient {
  return {
    async printTicket() {
      printCalls += 1;
      return { success: true };
    },
    async checkHealth() {
      return { reachable: true };
    },
  };
}

/** Every `sendMessage` call the fake Claude service received, in order. */
let claudeSendMessageCalls: { prompt: string; options: Record<string, unknown> | undefined }[];
/** What the fake Claude service's next `sendMessage` call resolves (or throws). */
let nextClaudeResponse: string | Error;

function createFakeClaudeService(): AiImageClient {
  return {
    async sendMessage(prompt, options) {
      claudeSendMessageCalls.push({ prompt, options });
      if (nextClaudeResponse instanceof Error) throw nextClaudeResponse;
      return nextClaudeResponse;
    },
  };
}

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-routes-test-${randomUUID()}.sqlite`);
  cameraImagesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tare-camera-images-'));
  const created = createDb(dbPath);
  db = created.db;
  sqlite = created.sqlite;
  repo = createTicketRepository(db);
  truckRepo = createTruckRepository(db);
  systemConfigRepo = createSystemConfigRepository(db);
  // The real default is disabled (see system-config/repository.ts) — enabled
  // here so the many existing signal assertions below keep testing what they
  // already test. Tests for the disabled case set this back to false
  // explicitly.
  systemConfigRepo.updateSirenConfig({ sirenInEnabled: true, sirenOutEnabled: true });
  nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
  scaleReadDelayMs = 0;
  driverSignalCalls = [];
  printCalls = 0;
  scaleContexts = [];
  claudeSendMessageCalls = [];
  nextClaudeResponse = 'ABC1234';
  app = buildApp({
    db,
    scaleClient: createFakeScaleClient(),
    driverSignalAdapter: createFakeDriverSignalAdapter(),
    printClient: createFakePrintClient(),
    adminSessionSecret: 'a'.repeat(32),
    // minTicketDurationMs: 0 — these tests post an entrance then an exit
    // for the same plate milliseconds apart (real wall-clock time), far
    // under production's 2-minute default; the tests for the new gate
    // below override this per-test instead. See
    // docs/plans/2026-12-10-min-ticket-duration-plan.md.
    ticketConfig: { reweighWindowMs: 2 * 60 * 60 * 1000, plateDeductionWindowMs: 24 * 60 * 60 * 1000, minTicketDurationMs: 0 },
    cameraImagesDir,
  });
});

afterEach(() => {
  // A couple of tests close `sqlite` themselves to simulate a DB write
  // failure — tolerate the double-close here instead of erroring.
  try {
    sqlite.close();
  } catch {
    // already closed
  }
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
  fs.rmSync(cameraImagesDir, { recursive: true, force: true });
});

/**
 * Builds the `anpr.xml` text the real camera sends (see
 * docs/runbooks/hikvision-anpr-raw-payload-example.md for the real,
 * confirmed capture this is based on) with just the fields this system
 * reads. `plate: null` omits `licensePlate` entirely, mirroring a camera
 * event that fired with no plate read at all. `pictureInfoList` mirrors
 * the real camera's own field-name-to-picture-type map — see
 * `postCameraEvent`.
 */
function anprXml(options: {
  plate?: string | null;
  confidence?: number;
  deviceId?: string;
  charBelieve?: string;
  pictureInfoList?: { pId: string; type: string }[];
}): string {
  const { plate = 'ABC1234', confidence = 96, deviceId = '88', charBelieve, pictureInfoList = [] } = options;
  const pictureInfoXml = pictureInfoList
    .map(({ pId, type }) => `<pictureInfo><pId>${pId}</pId><type>${type}</type></pictureInfo>`)
    .join('');
  return `<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <dateTime>2026-01-01T08:00:00.000Z</dateTime>
  <deviceID>${deviceId}</deviceID>
  <ANPR>
    ${plate === null ? '' : `<licensePlate>${plate}</licensePlate>`}
    <confidenceLevel>${confidence}</confidenceLevel>
    ${charBelieve === undefined ? '' : `<plateCharBelieve>${charBelieve}</plateCharBelieve>`}
    ${pictureInfoList.length > 0 ? `<pictureInfoList>${pictureInfoXml}</pictureInfoList>` : ''}
  </ANPR>
</EventNotificationAlert>`;
}

/** Every camera raw event recorded so far, payload parsed. */
function cameraRawEvents(): { source: string; payload: Record<string, unknown> }[] {
  return (
    sqlite
      .prepare("select source, raw_payload from raw_events where source like 'camera_%' order by id")
      .all() as { source: string; raw_payload: string }[]
  ).map((row) => ({ source: row.source, payload: JSON.parse(row.raw_payload) as Record<string, unknown> }));
}

function plateNormalizationRawEvents(): { payload: Record<string, unknown>; linkedTicketId: number | null }[] {
  return (
    sqlite
      .prepare("select raw_payload, linked_ticket_id from raw_events where source = 'plate_normalization' order by id")
      .all() as { raw_payload: string; linked_ticket_id: number | null }[]
  ).map((row) => ({
    payload: JSON.parse(row.raw_payload) as Record<string, unknown>,
    linkedTicketId: row.linked_ticket_id,
  }));
}

function aiPlateVerificationRawEvents(): { payload: Record<string, unknown>; linkedTicketId: number | null }[] {
  return (
    sqlite
      .prepare(
        "select raw_payload, linked_ticket_id from raw_events where source = 'ai_plate_verification' order by id",
      )
      .all() as { raw_payload: string; linked_ticket_id: number | null }[]
  ).map((row) => ({
    payload: JSON.parse(row.raw_payload) as Record<string, unknown>,
    linkedTicketId: row.linked_ticket_id,
  }));
}

/**
 * Builds a real `multipart/form-data` body using Node's built-in
 * FormData/Blob/Response (undici serializes proper multipart bytes and
 * hands back the matching boundary in the Content-Type header) — avoids
 * adding a multipart-building dependency just for tests.
 */
async function buildMultipartBody(
  parts: { fieldName: string; content: string; filename?: string; contentType?: string }[],
): Promise<{ body: Buffer; contentType: string }> {
  const formData = new FormData();
  for (const part of parts) {
    const blob = new Blob([part.content], { type: part.contentType ?? 'application/octet-stream' });
    formData.append(part.fieldName, blob, part.filename ?? part.fieldName);
  }
  const response = new Response(formData);
  const body = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get('content-type');
  if (!contentType) throw new Error('Response did not produce a Content-Type header');
  return { body, contentType };
}

// The real camera's three image parts use a GUID-looking field name, not
// their picture type — `anpr.xml`'s own `pictureInfoList` is what maps one
// to the other (see docs/runbooks/hikvision-anpr-raw-payload-example.md).
// These fixed, arbitrary strings stand in for real GUIDs.
const IMAGE_FIELD_IDS: Record<string, string> = {
  detectionPicture: 'GU00000000000000000001',
  featurePicture: 'GU00000000000000000002',
  licensePlatePicture: 'GU00000000000000000003',
};

async function postCameraEvent(
  url: '/webhooks/camera/entrance' | '/webhooks/camera/exit',
  options: {
    plate?: string | null;
    confidence?: number;
    deviceId?: string;
    charBelieve?: string;
    includeExtraJpegPart?: boolean;
    includeAllImages?: boolean;
  } = {},
) {
  const pictureInfoList = options.includeAllImages
    ? Object.entries(IMAGE_FIELD_IDS).map(([type, pId]) => ({ pId, type }))
    : [];
  const parts = [
    {
      fieldName: 'anpr.xml',
      content: anprXml({ ...options, pictureInfoList }),
      contentType: 'application/xml',
      filename: 'anpr.xml',
    },
  ];
  if (options.includeExtraJpegPart) {
    parts.push({
      // Deliberately not in pictureInfoList above, to prove an image part
      // this system can't place is just ignored, not an error.
      fieldName: 'GU46962021387411438028',
      content: 'not-a-real-jpeg',
      contentType: 'image/jpeg',
      filename: 'GU46962021387411438028',
    });
  }
  if (options.includeAllImages) {
    for (const [type, pId] of Object.entries(IMAGE_FIELD_IDS)) {
      parts.push({
        fieldName: pId,
        content: `fake-${type}-bytes`,
        contentType: 'image/jpeg',
        filename: `${pId}.jpg`,
      });
    }
  }
  const { body, contentType } = await buildMultipartBody(parts);
  return app.inject({ method: 'POST', url, headers: { 'content-type': contentType }, payload: body });
}

function postEntrance(options: Parameters<typeof postCameraEvent>[1] = {}) {
  return postCameraEvent('/webhooks/camera/entrance', options);
}

function postExit(options: Parameters<typeof postCameraEvent>[1] = {}) {
  return postCameraEvent('/webhooks/camera/exit', options);
}

describe('POST /webhooks/camera/entrance', () => {
  it('opens a ticket using the scale reading', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    const response = await postEntrance({ plate: 'ABC1234' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('ticket_opened');
    expect(typeof body.ticketId).toBe('number');

    const ticket = repo.findOpenByPlate('ABC1234');
    expect(ticket?.entryWeightKg).toBe(20000);
    expect(ticket?.status).toBe('OPEN');
    expect(ticket?.entryCameraId).toBe('88');
    expect(driverSignalCalls).toEqual(['in']);
  });

  it('sets entryAt to when the scale read finishes, not when the webhook was received', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    scaleReadDelayMs = 100;

    const beforeRequest = Date.now();
    await postEntrance({ plate: 'WGHT001' });
    const afterRequest = Date.now();

    const ticket = repo.findOpenByPlate('WGHT001');
    const entryAtMs = ticket?.entryAt?.getTime() ?? 0;
    // entryAt must land after the scale's artificial delay, not at webhook
    // receipt (which would be ~0ms into the request) — see
    // docs/plans/2026-11-04-ticket-timestamp-from-weighing-plan.md.
    expect(entryAtMs).toBeGreaterThanOrEqual(beforeRequest + scaleReadDelayMs);
    expect(entryAtMs).toBeLessThanOrEqual(afterRequest);
  });

  it('ignores an extra JPEG-like part instead of erroring', async () => {
    const response = await postEntrance({ plate: 'JPEG001', includeExtraJpegPart: true });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).toBe('ticket_opened');
  });

  it('saves the 3 camera images to disk and links their paths on the raw event', async () => {
    const response = await postEntrance({ plate: 'IMG0001', includeAllImages: true });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).toBe('ticket_opened');

    const entranceEvent = cameraRawEvents().find((e) => e.payload.rawPlate === 'IMG0001');
    const imagePaths = entranceEvent?.payload.imagePaths as Record<string, string> | undefined;
    expect(new Set(Object.keys(imagePaths ?? {}))).toEqual(
      new Set(['detectionPicture', 'featurePicture', 'licensePlatePicture']),
    );
    for (const imagePath of Object.values(imagePaths ?? {})) {
      expect(fs.existsSync(imagePath)).toBe(true);
      expect(imagePath.startsWith(cameraImagesDir)).toBe(true);
    }
  });

  it('still opens the ticket normally, with the driver signal, when saving the camera images fails', async () => {
    // Replaces the already-built app's imagesDir with a plain file at the
    // same path, so saveCameraImages's mkdir fails deterministically (this
    // works even when the test runner is root, unlike a chmod-based
    // permission block) — proving a disk-write failure here never blocks
    // the ticket/scale/signal flow, which is otherwise unrelated to it.
    fs.rmSync(cameraImagesDir, { recursive: true, force: true });
    fs.writeFileSync(cameraImagesDir, 'blocking the camera images directory');

    const response = await postEntrance({ plate: 'IMGFAIL1', includeAllImages: true });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).toBe('ticket_opened');
    expect(repo.findOpenByPlate('IMGFAIL1')?.status).toBe('OPEN');
    expect(driverSignalCalls).toEqual(['in']);

    const entranceEvent = cameraRawEvents().find((e) => e.payload.rawPlate === 'IMGFAIL1');
    expect(entranceEvent?.payload.imagePaths).toEqual({});
  });

  it('opens a second ticket on a second entrance for the same plate, leaving the first OPEN', async () => {
    nextScaleReading = { weightKg: 19000, weightCaptureFailed: false };
    const first = await postEntrance({ plate: 'RET1234' });

    // Backdate past the duplicate-plate debounce window (default 2min —
    // see docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md),
    // which otherwise discards a same-plate/same-direction read this soon
    // instead of reaching the new-ticket-per-entrance rule this test covers.
    const ticket = repo.findOpenByPlate('RET1234')!;
    repo.updateEntry(ticket.id, {
      entryAt: new Date(Date.now() - 130000),
      entryWeightKg: ticket.entryWeightKg,
      entryCameraId: ticket.entryCameraId,
      entryCaptureFailed: false,
    });

    nextScaleReading = { weightKg: 19500, weightCaptureFailed: false };
    const second = await postEntrance({ plate: 'RET1234' });

    expect(second.json().kind).toBe('ticket_opened');
    expect(second.json().ticketId).not.toBe(first.json().ticketId);
    expect(repo.findOpenByPlate('RET1234')?.entryWeightKg).toBe(19500);
    expect(repo.findById(first.json().ticketId)?.status).toBe('OPEN');
  });

  it('discards the reading (no ticket) when the scale times out, and withholds the driver signal', async () => {
    nextScaleReading = { weightKg: null, weightCaptureFailed: true };

    const response = await postEntrance({ plate: 'TIME001' });

    expect(response.json()).toEqual({ kind: 'reading_weight_capture_failed' });
    expect(repo.findOpenByPlate('TIME001')).toBeUndefined();
    // Never auto-release without a captured weight — the truck stays held
    // until an operator corrects the record (manual release button, not
    // modeled here).
    expect(driverSignalCalls).toEqual([]);
  });

  it('opens a ticket with weightKg 0 but withholds the driver signal', async () => {
    nextScaleReading = { weightKg: 0, weightCaptureFailed: false };

    const response = await postEntrance({ plate: 'ZERO001' });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).toBe('ticket_opened');
    const ticket = repo.findOpenByPlate('ZERO001');
    expect(ticket?.entryWeightKg).toBe(0);
    expect(ticket?.status).toBe('OPEN');
    // A stable zero-weight reading is a successful capture, not a
    // failure — the ticket is still opened above — but it's suspicious
    // enough to hold the driver for manual review instead of signaling.
    // See docs/plans/2026-12-01-siren-zero-weight-suppression-plan.md.
    expect(driverSignalCalls).toEqual([]);
  });

  it('opens a ticket normally but withholds the driver signal when siren_in_enabled is false', async () => {
    systemConfigRepo.updateSirenConfig({ sirenInEnabled: false });
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    const response = await postEntrance({ plate: 'NOSIREN' });

    expect(response.json().kind).toBe('ticket_opened');
    const ticket = repo.findOpenByPlate('NOSIREN');
    expect(ticket?.status).toBe('OPEN');
    // Short-circuits ahead of every other signal condition — disabled by
    // config means never signaled, regardless of how clean the reading
    // was. See docs/plans/2026-12-01-siren-enable-config-plan.md.
    expect(driverSignalCalls).toEqual([]);
  });

  it('creates no ticket and withholds the driver signal when the plate is missing from the payload', async () => {
    const response = await postEntrance({ plate: null });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
    // With no readable plate, a captured weight can never be attributed to
    // a truck afterward — the truck must stay held for an operator, not be
    // released (see docs/plans/2026-11-03-withhold-signal-on-unreadable-plate-plan.md).
    expect(driverSignalCalls).toEqual([]);
  });

  it('creates no ticket and withholds the driver signal when confidence is below the reliability threshold', async () => {
    const response = await postEntrance({ plate: 'LOWCONF', confidence: 50 });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
    expect(driverSignalCalls).toEqual([]);
  });

  // 2026-11-18: previously withheld (likely-truncated-read guard, now
  // removed at the user's explicit request — see master plan §7/§11).
  it('opens a ticket normally for a shorter-than-usual plate at high confidence', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    const response = await postEntrance({ plate: 'V0694', confidence: 99 });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).toBe('ticket_opened');
    expect(driverSignalCalls).toEqual(['in']);
  });

  it('does not signal the driver when the ticket write fails', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    // Forces repo.create/transaction to throw, simulating a DB write
    // failure — the driver must never be released without a durably
    // recorded reading (see the comment in camera/routes.ts).
    sqlite.close();

    const response = await postEntrance({ plate: 'DBFAIL1' });

    expect(response.statusCode).toBe(500);
    expect(driverSignalCalls).toEqual([]);
  });

  // A non-2xx makes the camera (checkResponseEnabled) retry the same push
  // indefinitely, apparently blocking real plate reads behind it — so an
  // unusable push is acknowledged with 200 and otherwise ignored. See
  // docs/plans/2026-11-10-camera-ack-non-anpr-events-plan.md.
  for (const direction of ['entrance', 'exit'] as const) {
    it(`acknowledges (200, ignored) a ${direction} push with no anpr.xml part, doing nothing else`, async () => {
      const { body, contentType } = await buildMultipartBody([
        { fieldName: 'somethingElse', content: 'irrelevant' },
      ]);
      const response = await app.inject({
        method: 'POST',
        url: `/webhooks/camera/${direction}`,
        headers: { 'content-type': contentType },
        payload: body,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ kind: 'ignored', reason: 'missing "anpr.xml" part' });
      expect(driverSignalCalls).toEqual([]);
      expect(printCalls).toBe(0);
      expect(repo.listTickets({}).total).toBe(0);
    });

    it(`acknowledges (200, ignored) a ${direction} anpr.xml that is not an ANPR event, doing nothing else`, async () => {
      const { body, contentType } = await buildMultipartBody([
        { fieldName: 'anpr.xml', content: '<EventNotificationAlert></EventNotificationAlert>', filename: 'anpr.xml' },
      ]);
      const response = await app.inject({
        method: 'POST',
        url: `/webhooks/camera/${direction}`,
        headers: { 'content-type': contentType },
        payload: body,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().kind).toBe('ignored');
      expect(driverSignalCalls).toEqual([]);
      expect(printCalls).toBe(0);
      expect(repo.listTickets({}).total).toBe(0);
    });
  }

  it('still processes a valid ANPR push normally after an ignored one', async () => {
    const { body, contentType } = await buildMultipartBody([
      { fieldName: 'somethingElse', content: 'irrelevant' },
    ]);
    await app.inject({
      method: 'POST',
      url: '/webhooks/camera/entrance',
      headers: { 'content-type': contentType },
      payload: body,
    });

    const { body: validBody, contentType: validContentType } = await buildMultipartBody([
      { fieldName: 'anpr.xml', content: anprXml({ plate: 'ABC1234' }), filename: 'anpr.xml' },
    ]);
    const response = await app.inject({
      method: 'POST',
      url: '/webhooks/camera/entrance',
      headers: { 'content-type': validContentType },
      payload: validBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().kind).not.toBe('ignored');
    expect(repo.findOpenByPlate('ABC1234')).toBeDefined();
  });
});

describe('POST /webhooks/camera/exit', () => {
  it('sets exitAt to when the scale read finishes, not when the webhook was received', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'WGHT002' });

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    scaleReadDelayMs = 100;
    const beforeRequest = Date.now();
    const exit = await postExit({ plate: 'WGHT002' });
    const afterRequest = Date.now();

    const ticket = repo.findById(exit.json().ticketId);
    const exitAtMs = ticket?.exitAt?.getTime() ?? 0;
    expect(exitAtMs).toBeGreaterThanOrEqual(beforeRequest + scaleReadDelayMs);
    expect(exitAtMs).toBeLessThanOrEqual(afterRequest);
  });

  it('closes the open ticket and computes net weight', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'LOAD001' });

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'LOAD001' });

    expect(exit.json().kind).toBe('ticket_closed');
    const ticket = repo.findById(exit.json().ticketId);
    expect(ticket?.status).toBe('CLOSED');
    expect(ticket?.netWeightKg).toBe(12000);
    expect(driverSignalCalls).toEqual(['in', 'out']);
    expect(printCalls).toBe(1);
    expect(ticket?.printedAt).not.toBeNull();
  });

  // See docs/plans/2026-11-23-exit-no-ticket-discard-plan.md and master
  // plan §5/§11 — superseded the old "flags an anomaly when there is no
  // open ticket for the plate" behavior: when nothing (exact match,
  // re-weigh, deduction) can resolve the reading, it is now discarded
  // before the scale is ever read, instead of being flagged ANOMALY.
  it('discards the reading and never attempts a scale capture when no ticket can be resolved for the plate', async () => {
    const response = await postExit({ plate: 'NOENTR1' });

    expect(response.json()).toEqual({ kind: 'reading_no_matching_ticket' });
    expect(scaleContexts).toEqual([]);
    expect(driverSignalCalls).toEqual([]);
    expect(printCalls).toBe(0);
    expect(repo.listTickets({}).items).toEqual([]);

    const discarded = cameraRawEvents().find((e) => e.payload.discarded === 'no_matching_ticket_for_exit');
    expect(discarded).toBeDefined();
    expect(discarded?.payload).toMatchObject({ rawPlate: 'NOENTR1' });
  });

  it('still attempts the scale capture for a re-weigh candidate, even with no OPEN ticket for the plate', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'NMT0001' });
    nextScaleReading = { weightKg: 19500, weightCaptureFailed: false };
    const firstExit = await postExit({ plate: 'NMT0001' });

    const originalTicket = repo.findById(firstExit.json().ticketId)!;
    repo.correctExit(originalTicket.id, {
      exitAt: new Date(Date.now() - 5 * 60 * 1000),
      exitWeightKg: originalTicket.exitWeightKg,
      exitCameraId: originalTicket.exitCameraId,
      exitCaptureFailed: false,
    });

    scaleContexts = [];
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const reweigh = await postExit({ plate: 'NMT0001' });

    expect(reweigh.json().kind).toBe('ticket_reweighed');
    expect(scaleContexts.length).toBe(1);
  });

  it('still attempts the scale capture for a plate-misread deduction candidate, even with no exact-plate OPEN ticket', async () => {
    nextScaleReading = { weightKg: 68120, weightCaptureFailed: false };
    await postEntrance({ plate: 'NMT0002' });

    scaleContexts = [];
    nextScaleReading = { weightKg: 22640, weightCaptureFailed: false };
    const exit = await postExit({
      plate: 'NMT9002', // misread of the entrance's NMT0002 (4th character)
      confidence: 93,
      charBelieve: '99,99,99,60,99,99,99',
    });

    expect(exit.json().kind).toBe('ticket_closed_by_deduction');
    expect(scaleContexts.length).toBe(1);
  });

  it('does not discard an unreliable/unreadable plate — still handled as plate_unreadable', async () => {
    const response = await postExit({ plate: 'NOENTR2', confidence: 50 });

    // Unchanged pre-existing behavior: an unreadable plate still goes
    // through the scale capture (its weight is simply never attributed to
    // anything) — the new gate is specifically a no-op here, it must not
    // turn this into 'reading_no_matching_ticket'.
    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
    expect(scaleContexts.length).toBe(1);
  });

  it('discards the reading (not an anomaly) when a found re-weigh candidate exists but the scale capture then fails', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'NMT0003' });
    nextScaleReading = { weightKg: 19500, weightCaptureFailed: false };
    const firstExit = await postExit({ plate: 'NMT0003' });

    const originalTicket = repo.findById(firstExit.json().ticketId)!;
    repo.correctExit(originalTicket.id, {
      exitAt: new Date(Date.now() - 5 * 60 * 1000),
      exitWeightKg: originalTicket.exitWeightKg,
      exitCameraId: originalTicket.exitCameraId,
      exitCaptureFailed: false,
    });

    nextScaleReading = { weightKg: null, weightCaptureFailed: true };
    const failedExit = await postExit({ plate: 'NMT0003' });

    expect(failedExit.json()).toEqual({ kind: 'reading_weight_capture_failed' });
    expect(repo.findById(originalTicket.id)?.status).toBe('CLOSED');
  });

  it('discards the reading and leaves the ticket OPEN, untouched, when the exit scale read times out', async () => {
    nextScaleReading = { weightKg: 15000, weightCaptureFailed: false };
    const entrance = await postEntrance({ plate: 'EXITFAI' });

    nextScaleReading = { weightKg: null, weightCaptureFailed: true };
    const exit = await postExit({ plate: 'EXITFAI' });

    // Never auto-close/release without a captured weight — there is no way
    // to re-weigh the truck once it has left the scale, so the ticket is
    // left OPEN, untouched, waiting for a later successful exit read or a
    // manual admin correction (PATCH /tickets/:id/exit already closes an
    // OPEN ticket, unchanged).
    expect(exit.json()).toEqual({ kind: 'reading_weight_capture_failed' });
    const ticket = repo.findById(entrance.json().ticketId);
    expect(ticket?.status).toBe('OPEN');
    expect(ticket?.exitCaptureFailed).toBe(false);
    expect(ticket?.netWeightKg).toBeNull();
    expect(driverSignalCalls).toEqual(['in']);
    expect(printCalls).toBe(0);
  });

  it('closes a ticket with weightKg 0 but withholds the driver signal', async () => {
    nextScaleReading = { weightKg: 15000, weightCaptureFailed: false };
    await postEntrance({ plate: 'ZEROEXIT' });

    nextScaleReading = { weightKg: 0, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'ZEROEXIT' });

    expect(exit.json().kind).toBe('ticket_closed');
    const ticket = repo.findById(exit.json().ticketId);
    expect(ticket?.status).toBe('CLOSED');
    expect(ticket?.exitWeightKg).toBe(0);
    // See the matching comment in the entrance describe block — the
    // entrance signal above still fired normally, only the exit one is
    // withheld.
    expect(driverSignalCalls).toEqual(['in']);
  });

  it('closes a ticket normally but withholds the driver signal when siren_out_enabled is false', async () => {
    nextScaleReading = { weightKg: 15000, weightCaptureFailed: false };
    await postEntrance({ plate: 'NOSIREN2' });

    systemConfigRepo.updateSirenConfig({ sirenOutEnabled: false });
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'NOSIREN2' });

    expect(exit.json().kind).toBe('ticket_closed');
    const ticket = repo.findById(exit.json().ticketId);
    expect(ticket?.status).toBe('CLOSED');
    // Entrance signal above still fired normally (sirenInEnabled stays
    // true from the beforeEach default) — only the exit one is withheld.
    expect(driverSignalCalls).toEqual(['in']);
  });

  it('creates no ticket and withholds the driver signal when the plate is missing from the payload', async () => {
    const response = await postExit({ plate: null });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
    expect(driverSignalCalls).toEqual([]);
  });

  it('does not signal the driver when the ticket write fails', async () => {
    nextScaleReading = { weightKg: 15000, weightCaptureFailed: false };
    await postEntrance({ plate: 'DBFAIL2' });

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    sqlite.close();

    const response = await postExit({ plate: 'DBFAIL2' });

    expect(response.statusCode).toBe(500);
    expect(driverSignalCalls).toEqual(['in']);
  });
});

describe('post-release debounce', () => {
  it('discards an exit reading that arrives right after a ticket closes, even for an unrelated plate', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'BOUNCE1' });
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    await postExit({ plate: 'BOUNCE1' });

    driverSignalCalls = [];
    printCalls = 0;

    // Simulates the truck rolling back moments after release and
    // re-triggering a camera, which reads the *other* plate of the same
    // articulated rig (tractor vs. trailer) — must still be discarded.
    const bounce = await postExit({ plate: 'TRAILER9' });

    expect(bounce.json()).toEqual({ kind: 'reading_debounced' });
    expect(driverSignalCalls).toEqual([]);
    expect(printCalls).toBe(0);
    expect(repo.findOpenByPlate('TRAILER9')).toBeUndefined();

    const unresolved = repo.listUnresolvedEvents({});
    const discarded = unresolved.items.find(
      (e) => (JSON.parse(e.rawPayload) as { discarded?: string }).discarded === 'post_release_debounce',
    );
    expect(discarded).toBeDefined();
  });

  it('discards an entrance reading that arrives right after a ticket closes, even for an unrelated plate', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'BOUNCE2' });
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    await postExit({ plate: 'BOUNCE2' });

    driverSignalCalls = [];

    // Simulates the rollback reaching back far enough to re-trigger the
    // entrance camera instead, again reading the rig's other plate.
    const bounce = await postEntrance({ plate: 'TRACTOR5' });

    expect(bounce.json()).toEqual({ kind: 'reading_debounced' });
    expect(driverSignalCalls).toEqual([]);
    expect(repo.findOpenByPlate('TRACTOR5')).toBeUndefined();
  });

  it('processes a reading normally once the debounce window has passed', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'BOUNCE3' });
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const closed = await postExit({ plate: 'BOUNCE3' });

    // Backdate the close past the debounce window instead of sleeping the
    // test for real: the default window is 15s.
    const ticket = repo.findById(closed.json().ticketId)!;
    repo.correctExit(ticket.id, {
      exitAt: new Date(Date.now() - 20000),
      exitWeightKg: ticket.exitWeightKg,
      exitCameraId: ticket.exitCameraId,
      exitCaptureFailed: false,
    });

    nextScaleReading = { weightKg: 18000, weightCaptureFailed: false };
    const response = await postEntrance({ plate: 'NEXTTRK' });

    expect(response.json().kind).toBe('ticket_opened');
    expect(driverSignalCalls).toContain('in');
  });

  it('never debounces when no ticket has ever closed', async () => {
    const response = await postEntrance({ plate: 'FRESH01' });

    expect(response.json().kind).toBe('ticket_opened');
  });
});

// See docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md.
describe('duplicate plate debounce', () => {
  it('discards a second entrance for the same plate inside the window', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'DUP0001' });

    scaleContexts = [];
    driverSignalCalls = [];
    const duplicate = await postEntrance({ plate: 'DUP0001', includeAllImages: true });

    expect(duplicate.json()).toEqual({ kind: 'reading_duplicate' });
    expect(scaleContexts).toEqual([]);
    expect(driverSignalCalls).toEqual([]);

    const discarded = cameraRawEvents().find((e) => e.payload.discarded === 'duplicate_plate_read');
    expect(discarded).toBeDefined();
    expect(discarded?.payload).toMatchObject({ rawPlate: 'DUP0001' });
    // Images are saved even for a reading that ends up discarded — see
    // master plan §11 "camera images". The images are still read off the
    // request and saved to disk before the duplicate-plate check runs.
    const discardedImagePaths = discarded?.payload.imagePaths as Record<string, string> | undefined;
    expect(Object.keys(discardedImagePaths ?? {})).toHaveLength(3);
    for (const imagePath of Object.values(discardedImagePaths ?? {})) {
      expect(fs.existsSync(imagePath)).toBe(true);
    }
  });

  it('discards a second exit for the same plate inside the window, even after the ticket already closed (no false anomaly)', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'DUP0002' });
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const closed = await postExit({ plate: 'DUP0002' });

    // Backdate the close past the global post-release debounce window
    // (15s default) but still inside the per-plate duplicate window (2min
    // default), so this test exercises the duplicate-plate check and not
    // the unrelated post-release one.
    const ticket = repo.findById(closed.json().ticketId)!;
    repo.correctExit(ticket.id, {
      exitAt: new Date(Date.now() - 20000),
      exitWeightKg: ticket.exitWeightKg,
      exitCameraId: ticket.exitCameraId,
      exitCaptureFailed: false,
    });

    scaleContexts = [];
    driverSignalCalls = [];
    const duplicate = await postExit({ plate: 'DUP0002' });

    expect(duplicate.json()).toEqual({ kind: 'reading_duplicate' });
    expect(scaleContexts).toEqual([]);
    expect(driverSignalCalls).toEqual([]);
    expect(repo.listTickets({ status: 'ANOMALY' }).items).toEqual([]);
  });

  it('does not debounce a different plate', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'DUP0003' });

    nextScaleReading = { weightKg: 18000, weightCaptureFailed: false };
    const response = await postEntrance({ plate: 'DUP0004' });

    expect(response.json().kind).toBe('ticket_opened');
  });

  it('does not debounce across directions (entrance vs. exit for the same plate)', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    const opened = await postEntrance({ plate: 'DUP0005' });
    expect(opened.json().kind).toBe('ticket_opened');

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const closed = await postExit({ plate: 'DUP0005' });

    expect(closed.json().kind).toBe('ticket_closed');
  });

  it('never debounces an unreadable plate, and does not debounce against one', async () => {
    const first = await postEntrance({ plate: 'DUP0006', confidence: 50 });
    expect(first.json()).toEqual({ kind: 'plate_unreadable' });

    const second = await postEntrance({ plate: 'DUP0006', confidence: 50 });
    expect(second.json()).toEqual({ kind: 'plate_unreadable' });
  });

  it('processes a reading normally once the duplicate window has passed', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    const opened = await postEntrance({ plate: 'DUP0007' });

    // Backdate the entrance past the default 2-minute window instead of
    // sleeping the test for real.
    const ticket = repo.findById(opened.json().ticketId)!;
    repo.updateEntry(ticket.id, {
      entryAt: new Date(Date.now() - 130000),
      entryWeightKg: ticket.entryWeightKg,
      entryCameraId: ticket.entryCameraId,
      entryCaptureFailed: false,
    });

    nextScaleReading = { weightKg: 21000, weightCaptureFailed: false };
    const response = await postEntrance({ plate: 'DUP0007' });

    // A second genuine entrance (not a debounced duplicate) now always
    // opens its own ticket — see
    // docs/plans/2026-11-14-entrance-no-overwrite-plan.md — confirms it's
    // no longer being swallowed by the duplicate-plate debounce once the
    // window has passed.
    expect(response.json().kind).toBe('ticket_opened');
    expect(response.json().ticketId).not.toBe(opened.json().ticketId);
  });
});

// See docs/plans/2026-11-12-exit-reweigh-plan.md and master plan §5/§11.
describe('exit re-weigh', () => {
  it('prints and signals the driver again on a re-weigh, same as a normal exit close', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    await postEntrance({ plate: 'RWG0001' });

    nextScaleReading = { weightKg: 19500, weightCaptureFailed: false };
    const firstExit = await postExit({ plate: 'RWG0001' });
    expect(firstExit.json().kind).toBe('ticket_closed');

    // Backdate the close past both the post-release (15s) and
    // duplicate-plate (2min) debounce windows, but still inside the
    // default 2h re-weigh window, so this test exercises the re-weigh path
    // itself rather than getting swallowed by an unrelated debounce.
    const originalTicket = repo.findById(firstExit.json().ticketId)!;
    repo.correctExit(originalTicket.id, {
      exitAt: new Date(Date.now() - 5 * 60 * 1000),
      exitWeightKg: originalTicket.exitWeightKg,
      exitCameraId: originalTicket.exitCameraId,
      exitCaptureFailed: false,
    });

    driverSignalCalls = [];
    printCalls = 0;
    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const reweighResponse = await postExit({ plate: 'RWG0001' });

    expect(reweighResponse.json().kind).toBe('ticket_reweighed');
    expect(driverSignalCalls).toEqual(['out']);
    expect(printCalls).toBe(1);

    const reweighTicket = repo.findById(reweighResponse.json().ticketId);
    expect(reweighTicket?.status).toBe('CLOSED');
    expect(reweighTicket?.printedAt).not.toBeNull();
    expect(reweighTicket?.reweighOfTicketId).toBe(originalTicket.id);
    expect(reweighTicket?.entryWeightKg).toBe(20000);
    expect(reweighTicket?.netWeightKg).toBe(12000);

    expect(repo.findById(originalTicket.id)?.reweighedByTicketId).toBe(reweighTicket?.id);
  });
});

// See docs/plans/2026-11-18-plate-misread-deduction-plan.md and master plan §5/§11.
describe('plate-misread deduction close', () => {
  it('prints and signals the driver, closing the OPEN ticket by deduction instead of filing an ANOMALY', async () => {
    nextScaleReading = { weightKg: 68120, weightCaptureFailed: false };
    const entrance = await postEntrance({ plate: 'PDC0001' });
    expect(entrance.json().kind).toBe('ticket_opened');

    driverSignalCalls = [];
    printCalls = 0;
    nextScaleReading = { weightKg: 22640, weightCaptureFailed: false };
    const exit = await postExit({
      plate: 'PDC9001', // misread of the entrance's PDC0001 (4th character)
      confidence: 93,
      charBelieve: '99,99,99,60,99,99,99',
    });

    expect(exit.json().kind).toBe('ticket_closed_by_deduction');
    expect(driverSignalCalls).toEqual(['out']);
    expect(printCalls).toBe(1);

    const ticket = repo.findById(exit.json().ticketId);
    expect(ticket?.id).toBe(entrance.json().ticketId);
    expect(ticket?.plate).toBe('PDC0001');
    expect(ticket?.status).toBe('CLOSED');
    expect(ticket?.printedAt).not.toBeNull();
    expect(ticket?.exitWeightKg).toBe(22640);
    expect(ticket?.netWeightKg).toBe(68120 - 22640);
  });
});

// See docs/plans/2026-11-10-store-anpr-confidence-plan.md.
describe('ANPR read confidence stored in camera raw events', () => {
  const CHAR_BELIEVE = '41,98,97,99,99,99,99';
  const EXPECTED_QUALITY = { confidenceLevel: 91, plateCharBelieve: [41, 98, 97, 99, 99, 99, 99] };

  it('on a normal entrance and exit, linked to the ticket', async () => {
    await postEntrance({ plate: 'GGG8319', confidence: 91, charBelieve: CHAR_BELIEVE });
    await postExit({ plate: 'GGG8319', confidence: 91, charBelieve: CHAR_BELIEVE });

    const events = cameraRawEvents();
    expect(events.map((e) => e.source)).toEqual(['camera_entrance', 'camera_exit']);
    for (const event of events) {
      expect(event.payload).toMatchObject({ rawPlate: 'GGG8319', readPlate: 'GGG8319', ...EXPECTED_QUALITY });
    }
  });

  it('on an anomaly (exit with no open ticket)', async () => {
    await postExit({ plate: 'IGG8319', confidence: 91, charBelieve: CHAR_BELIEVE });

    expect(cameraRawEvents()[0]?.payload).toMatchObject({ readPlate: 'IGG8319', ...EXPECTED_QUALITY });
  });

  it('on an unreadable read, keeping the plate the camera actually saw', async () => {
    await postEntrance({ plate: 'GGG8319', confidence: 62, charBelieve: CHAR_BELIEVE });

    expect(cameraRawEvents()[0]?.payload).toMatchObject({
      rawPlate: '',
      readPlate: 'GGG8319',
      confidenceLevel: 62,
      plateCharBelieve: [41, 98, 97, 99, 99, 99, 99],
    });
  });

  it('on a reading discarded by the post-release debounce', async () => {
    await postEntrance({ plate: 'BOUNCE1' });
    await postExit({ plate: 'BOUNCE1' });
    await postExit({ plate: 'TRAILER9', confidence: 91, charBelieve: CHAR_BELIEVE });

    const discarded = cameraRawEvents().find((e) => e.payload.discarded === 'post_release_debounce');
    expect(discarded?.payload).toMatchObject({ readPlate: 'TRAILER9', ...EXPECTED_QUALITY });
  });

  it('on a reading discarded by scale-read preemption', async () => {
    nextScaleReading = { weightKg: null, weightCaptureFailed: true, failureReason: 'preempted', waitedMs: 10, attemptsUsed: 1 };
    await postEntrance({ plate: 'PRE0001', confidence: 91, charBelieve: CHAR_BELIEVE });

    const discarded = cameraRawEvents().find((e) => e.payload.discarded === 'preempted_by_new_plate');
    expect(discarded?.payload).toMatchObject({ readPlate: 'PRE0001', ...EXPECTED_QUALITY });
  });
});

// See docs/plans/2026-11-10-preempt-scale-read-on-new-plate-plan.md.
describe('scale read preempted by a newer plate', () => {
  function findPreemptedRawEvent() {
    return repo
      .listUnresolvedEvents({})
      .items.find((e) => (JSON.parse(e.rawPayload) as { discarded?: string }).discarded === 'preempted_by_new_plate');
  }

  it('passes the normalized plate as the scale plateKey, and an empty key for an unreadable plate', async () => {
    // Unreadable read before the exit: the exit closes a ticket, which would
    // put any later reading inside the post-release debounce window.
    await postEntrance({ plate: 'KEY0001' });
    await postEntrance({ plate: null });
    await postExit({ plate: 'KEY0001' });

    expect(scaleContexts.map((c) => c?.plateKey)).toEqual(['KEY0001', '', 'KEY0001']);
  });

  for (const direction of ['entrance', 'exit'] as const) {
    it(`discards a preempted ${direction} reading entirely: no ticket, signal or print — only a raw event`, async () => {
      if (direction === 'exit') {
        await postEntrance({ plate: 'PRE0001' });
        driverSignalCalls = [];
      }
      nextScaleReading = { weightKg: null, weightCaptureFailed: true, failureReason: 'preempted', waitedMs: 1200, attemptsUsed: 1 };

      const response = direction === 'entrance' ? await postEntrance({ plate: 'PRE0001' }) : await postExit({ plate: 'PRE0001' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ kind: 'reading_preempted' });
      expect(driverSignalCalls).toEqual([]);
      expect(printCalls).toBe(0);
      const tickets = repo.listTickets({}).items;
      if (direction === 'entrance') {
        expect(tickets).toHaveLength(0);
      } else {
        // The earlier entrance's ticket is untouched: still open, no exit leg.
        expect(tickets).toHaveLength(1);
        const ticket = repo.findById(tickets[0]!.id);
        expect(ticket?.status).toBe('OPEN');
        expect(ticket?.exitWeightKg).toBeNull();
        expect(ticket?.exitCaptureFailed).toBe(false);
      }
      const raw = findPreemptedRawEvent();
      expect(raw?.source).toBe(direction === 'entrance' ? 'camera_entrance' : 'camera_exit');
      expect(JSON.parse(raw!.rawPayload)).toMatchObject({ rawPlate: 'PRE0001', waitedMs: 1200, attemptsUsed: 1 });
    });
  }

  describe('end to end with the real TCP scale client', () => {
    let scaleServer: MockScaleServer;
    let realApp: FastifyInstance;
    let realClient: ScaleClient;
    let readCalls: number;

    beforeEach(async () => {
      scaleServer = await startMockScaleServer();
      const tcpClient = createTcpScaleClient({
        host: '127.0.0.1',
        port: scaleServer.port,
        stabilityTimeoutMs: 5000,
        stabilityRetryCount: 3,
        createParser: createPlaceholderFrameParser,
      });
      readCalls = 0;
      realClient = {
        ...tcpClient,
        readStableWeight(context) {
          readCalls += 1;
          return tcpClient.readStableWeight(context);
        },
      };
      realApp = buildApp({
        db,
        scaleClient: realClient,
        driverSignalAdapter: createFakeDriverSignalAdapter(),
        printClient: createFakePrintClient(),
        adminSessionSecret: 'a'.repeat(32),
        // Same reason as the outer beforeEach's override: this scenario posts
        // an entrance then an exit for the same plate milliseconds apart.
        ticketConfig: { reweighWindowMs: 2 * 60 * 60 * 1000, plateDeductionWindowMs: 24 * 60 * 60 * 1000, minTicketDurationMs: 0 },
      });
    });

    afterEach(async () => {
      realClient.close();
      await realApp.close();
      await scaleServer.close();
    });

    async function inject(url: '/webhooks/camera/entrance' | '/webhooks/camera/exit', plate: string) {
      const { body, contentType } = await buildMultipartBody([
        { fieldName: 'anpr.xml', content: anprXml({ plate }), contentType: 'application/xml', filename: 'anpr.xml' },
      ]);
      return realApp.inject({ method: 'POST', url, headers: { 'content-type': contentType }, payload: body });
    }

    async function waitForReadCalls(count: number) {
      const deadline = Date.now() + 3000;
      while (readCalls < count) {
        if (Date.now() > deadline) throw new Error(`scale read #${count} never started`);
        await delay(10);
      }
      // Let the read actually reach its wait on the connection.
      await delay(50);
    }

    it('MFX8B10/IRR7J60 scenario: a new entrance preempts a stalled exit, which no longer steals the new truck\'s weight', async () => {
      // MFX8B10 enters normally.
      const entering = inject('/webhooks/camera/entrance', 'MFX8B10');
      await scaleServer.waitForConnection();
      await waitForReadCalls(1);
      scaleServer.send('ST,54280');
      expect((await entering).json().kind).toBe('ticket_opened');

      // Its exit read stalls: the truck drives off, the weight never settles.
      const exiting = inject('/webhooks/camera/exit', 'MFX8B10');
      await waitForReadCalls(2);
      scaleServer.send('US,19500');
      scaleServer.send('US,0');

      // IRR7J60's entrance arrives: it takes the scale over.
      const nextEntering = inject('/webhooks/camera/entrance', 'IRR7J60');
      const exitResponse = await exiting;
      expect(exitResponse.json()).toEqual({ kind: 'reading_preempted' });

      await waitForReadCalls(3);
      scaleServer.send('ST,53300');
      const nextResponse = await nextEntering;
      expect(nextResponse.json().kind).toBe('ticket_opened');

      // MFX8B10's ticket was not closed with IRR7J60's weight.
      const mfx = repo.findOpenByPlate('MFX8B10');
      expect(mfx?.status).toBe('OPEN');
      expect(mfx?.exitWeightKg).toBeNull();
      expect(printCalls).toBe(0);
      expect(repo.findOpenByPlate('IRR7J60')?.entryWeightKg).toBe(53300);
      expect(findPreemptedRawEvent()?.source).toBe('camera_exit');
    });

    it('an unreadable plate arriving mid-capture does not preempt it', async () => {
      const entering = inject('/webhooks/camera/entrance', 'KEEP001');
      await scaleServer.waitForConnection();
      await waitForReadCalls(1);

      const unreadable = (async () => {
        const { body, contentType } = await buildMultipartBody([
          { fieldName: 'anpr.xml', content: anprXml({ plate: null }), contentType: 'application/xml', filename: 'anpr.xml' },
        ]);
        return realApp.inject({ method: 'POST', url: '/webhooks/camera/entrance', headers: { 'content-type': contentType }, payload: body });
      })();
      await waitForReadCalls(2);

      scaleServer.send('ST,21000');
      expect((await entering).json().kind).toBe('ticket_opened');
      expect(repo.findOpenByPlate('KEEP001')?.entryWeightKg).toBe(21000);

      // The queued unreadable read only starts once KEEP001's has settled.
      await delay(100);
      scaleServer.send('ST,21000');
      expect((await unreadable).json().kind).toBe('plate_unreadable');
      expect(findPreemptedRawEvent()).toBeUndefined();
    });
  });
});

describe('internal trucks (pre-registered tare)', () => {
  function registerTruckWithActiveTare(plate: string, tareWeightKg: number): void {
    const truck = truckRepo.createTruck({ plate, label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: `Conjunto ${plate}` });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg });
    truckRepo.activateTruckConjunto(assignment.id);
  }

  it('closes and prints a ticket on the entrance event alone, using the tare as the exit weight', async () => {
    registerTruckWithActiveTare('INT0001', 9000);
    nextScaleReading = { weightKg: 21000, weightCaptureFailed: false };

    const response = await postEntrance({ plate: 'INT0001' });

    expect(response.json().kind).toBe('ticket_closed_via_tare');
    const ticket = repo.findById(response.json().ticketId);
    expect(ticket?.status).toBe('CLOSED');
    expect(ticket?.entryWeightKg).toBe(21000);
    expect(ticket?.exitWeightKg).toBe(9000);
    expect(ticket?.netWeightKg).toBe(12000);
    expect(driverSignalCalls).toEqual(['in']);
    expect(printCalls).toBe(1);
    expect(ticket?.printedAt).not.toBeNull();
    // No matching exit event ever arrives for this trip.
    expect(repo.findOpenByPlate('INT0001')).toBeUndefined();
  });

  it('closes and prints a ticket on the exit event alone, using the tare as the entry weight', async () => {
    registerTruckWithActiveTare('INT0002', 9000);
    nextScaleReading = { weightKg: 23000, weightCaptureFailed: false };

    const response = await postExit({ plate: 'INT0002' });

    expect(response.json().kind).toBe('ticket_closed');
    const ticket = repo.findById(response.json().ticketId);
    expect(ticket?.status).toBe('CLOSED');
    expect(ticket?.entryWeightKg).toBe(9000);
    expect(ticket?.exitWeightKg).toBe(23000);
    expect(ticket?.netWeightKg).toBe(14000);
    expect(driverSignalCalls).toEqual(['out']);
    expect(printCalls).toBe(1);
  });

  it('does not flag an anomaly for an internal truck exiting with no prior entrance event', async () => {
    registerTruckWithActiveTare('INT0003', 9000);
    nextScaleReading = { weightKg: 23000, weightCaptureFailed: false };

    const response = await postExit({ plate: 'INT0003' });

    expect(response.json().kind).not.toBe('anomaly_flagged');
  });

  it('falls through to the normal flow for an internal truck with no active conjunto', async () => {
    truckRepo.createTruck({ plate: 'INT0004', label: 'No conjunto yet' });
    nextScaleReading = { weightKg: 18000, weightCaptureFailed: false };

    const response = await postEntrance({ plate: 'INT0004' });

    expect(response.json().kind).toBe('ticket_opened');
    expect(repo.findOpenByPlate('INT0004')?.status).toBe('OPEN');
  });

  // See docs/plans/2026-11-23-internal-truck-plate-deduction-plan.md.
  describe('plate-misread deduction (no exact-plate active tare)', () => {
    it('closes via tare, prints, and signals the driver on an entrance reading whose plate is a misread of an active-tare truck', async () => {
      registerTruckWithActiveTare('ITD0001', 9000);
      nextScaleReading = { weightKg: 21000, weightCaptureFailed: false };

      const response = await postEntrance({
        plate: 'ITD9001', // misread of ITD0001 (4th character)
        confidence: 93,
        charBelieve: '99,99,99,60,99,99,99',
      });

      expect(response.json().kind).toBe('ticket_closed_via_tare_by_deduction');
      const ticket = repo.findById(response.json().ticketId);
      expect(ticket?.plate).toBe('ITD0001');
      expect(ticket?.status).toBe('CLOSED');
      expect(ticket?.exitWeightKg).toBe(9000);
      expect(driverSignalCalls).toEqual(['in']);
      expect(printCalls).toBe(1);
      expect(ticket?.printedAt).not.toBeNull();
    });

    it('closes via tare, prints, and signals the driver on an exit reading whose plate is a misread of an active-tare truck', async () => {
      registerTruckWithActiveTare('ITD0002', 9000);
      nextScaleReading = { weightKg: 23000, weightCaptureFailed: false };

      const response = await postExit({
        plate: 'ITD9002',
        confidence: 93,
        charBelieve: '99,99,99,60,99,99,99',
      });

      expect(response.json().kind).toBe('ticket_closed_via_tare_by_deduction');
      const ticket = repo.findById(response.json().ticketId);
      expect(ticket?.plate).toBe('ITD0002');
      expect(ticket?.status).toBe('CLOSED');
      expect(ticket?.entryWeightKg).toBe(9000);
      expect(driverSignalCalls).toEqual(['out']);
      expect(printCalls).toBe(1);
      expect(ticket?.printedAt).not.toBeNull();
    });
  });
});

// A real production pair of tickets (1503/1504, same plate, entryAt/exitAt
// a second apart, entry/exit weights exactly swapped) showed this race:
// entrance and exit webhooks for the same plate landing close enough
// together that the second one's own gates (post-release/duplicate-plate
// debounce, minimum ticket duration) ran before the first had committed
// anything, so none of them caught it — see
// docs/runbooks/known-ticket-failure-patterns.md.
describe('concurrent reading for the same plate', () => {
  it('discards an exit reading that arrives while an entrance reading for the same plate is still being processed — internal truck via tare', async () => {
    const truck = truckRepo.createTruck({ plate: 'RAC0001', label: 'Race test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto RAC0001' });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg: 9000 });
    truckRepo.activateTruckConjunto(assignment.id);
    nextScaleReading = { weightKg: 21000, weightCaptureFailed: false };
    scaleReadDelayMs = 50;

    const entrancePromise = postEntrance({ plate: 'RAC0001' });
    await delay(5); // let the entrance grab the lock before its (slow) scale read resolves
    const exitResponse = await postExit({ plate: 'RAC0001' });
    const entranceResponse = await entrancePromise;

    expect(entranceResponse.json().kind).toBe('ticket_closed_via_tare');
    expect(exitResponse.json()).toEqual({ kind: 'reading_concurrent_same_plate' });

    // The race did not produce a second ticket — only the entrance's.
    const tickets = sqlite.prepare('select id from tickets where plate = ?').all('RAC0001');
    expect(tickets).toHaveLength(1);

    const discarded = cameraRawEvents().find(
      (e) =>
        e.source === 'camera_exit' &&
        (e.payload as { discarded?: string }).discarded === 'concurrent_reading_same_plate',
    );
    expect(discarded).toBeDefined();
  });

  it('discards an exit reading that arrives while an entrance reading for the same plate is still being processed — regular truck', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    scaleReadDelayMs = 50;

    const entrancePromise = postEntrance({ plate: 'RAC0002' });
    await delay(5);
    const exitResponse = await postExit({ plate: 'RAC0002' });
    const entranceResponse = await entrancePromise;

    expect(entranceResponse.json().kind).toBe('ticket_opened');
    // Caught by the concurrency lock, not by "no matching ticket" — the
    // OPEN ticket simply didn't exist yet at the moment this exit landed.
    expect(exitResponse.json()).toEqual({ kind: 'reading_concurrent_same_plate' });
    expect(repo.findOpenByPlate('RAC0002')?.status).toBe('OPEN');
  });

  it('does not lock an unreadable plate against another unreadable reading', async () => {
    scaleReadDelayMs = 50;

    const firstPromise = postEntrance({ plate: '' });
    await delay(5);
    const secondResponse = await postEntrance({ plate: '' });
    const firstResponse = await firstPromise;

    expect(firstResponse.json().kind).toBe('plate_unreadable');
    expect(secondResponse.json().kind).toBe('plate_unreadable');
  });

  it('releases the lock once the first reading finishes, so a later reading for the same plate proceeds normally', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    const first = await postEntrance({ plate: 'RAC0003' });
    const second = await postExit({ plate: 'RAC0003' });

    expect(first.json().kind).toBe('ticket_opened');
    expect(second.json().kind).toBe('ticket_closed');
  });
});

function seedRecurringPlate(plateNumber: string): void {
  const now = new Date();
  db.insert(plates).values({ plateNumber, createdAt: now, updatedAt: now }).run();
}

// domain/plate-normalization.ts wired in right after normalizeCameraPayload,
// before any debounce check or the scale read — see the bidirectional
// deduction/table-fallback design in that module's own tests.
describe('plate-normalization wired into the camera flow', () => {
  it('opens the ticket with the recurring-plates-table-corrected plate, even though the raw reading is below the 70% reliability threshold', async () => {
    seedRecurringPlate('JBA7C65');
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    // Overall confidence (50%) is well below MIN_CONFIDENCE_LEVEL (70%) —
    // under the old rule alone this would be 'plate_unreadable'. The
    // per-character confidence at idx2 (90, <= 95) is what lets the
    // fallback rescue it against the recurring-plates table.
    const response = await postEntrance({
      plate: 'JB37C65',
      confidence: 50,
      charBelieve: '99,99,90,99,99,99,99',
    });

    expect(response.json().kind).toBe('ticket_opened');
    const ticket = repo.findById(response.json().ticketId);
    expect(ticket?.plate).toBe('JBA7C65');

    // The camera's own raw event still records exactly what the camera
    // read (readPlate), not the corrected plate — only the business-logic
    // plate (rawPlate, and the ticket itself) reflects the correction.
    const event = cameraRawEvents()[0];
    expect(event?.payload).toMatchObject({ rawPlate: 'JBA7C65', readPlate: 'JB37C65', confidenceLevel: 50 });

    // A separate plate_normalization raw event records the correction
    // itself — its own item for the Admin UI timeline, never linked to a
    // ticket (there wasn't one yet when it was written).
    const normalizationEvents = plateNormalizationRawEvents();
    expect(normalizationEvents).toHaveLength(1);
    expect(normalizationEvents[0]?.linkedTicketId).toBeNull();
    expect(normalizationEvents[0]?.payload).toMatchObject({
      direction: 'entrance',
      readPlate: 'JB37C65',
      correctedPlate: 'JBA7C65',
      correctionMethod: 'recurring_table',
    });
  });

  it('leaves an entrance unreadable when the reading cannot be corrected, exactly like before the module was wired in', async () => {
    // No recurring plate seeded, and the plate matches no recognized
    // format — the fallback chain finds nothing, so the original 70%
    // reliability gate still applies.
    const response = await postEntrance({
      plate: 'JB37C65',
      confidence: 50,
      charBelieve: '99,99,90,99,99,99,99',
    });

    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
    expect(repo.listTickets({}).items).toEqual([]);
    expect(plateNormalizationRawEvents()).toEqual([]);
  });

  it('does not touch a plate that already matches a recognized format, even below the reliability threshold', async () => {
    seedRecurringPlate('JBA7C65');

    // GGG8319 already matches the Brazil-old format, so normalization
    // returns it unchanged — the 70% gate still discards it exactly as
    // before, unaffected by the seeded recurring plate above.
    const response = await postEntrance({
      plate: 'GGG8319',
      confidence: 62,
      charBelieve: '41,98,97,99,99,99,99',
    });

    expect(response.json()).toEqual({ kind: 'plate_unreadable' });
  });
});

// See docs/plans/2026-12-22-ai-plate-verification-plan.md.
describe('AI plate verification wired into the camera flow', () => {
  beforeEach(() => {
    // Overrides the outer beforeEach's app (no claudeService, threshold 0)
    // with one that has a fake Claude service and an explicit threshold —
    // every test in this block controls `nextClaudeResponse` itself.
    app = buildApp({
      db,
      scaleClient: createFakeScaleClient(),
      driverSignalAdapter: createFakeDriverSignalAdapter(),
      printClient: createFakePrintClient(),
      adminSessionSecret: 'a'.repeat(32),
      ticketConfig: { reweighWindowMs: 2 * 60 * 60 * 1000, plateDeductionWindowMs: 24 * 60 * 60 * 1000, minTicketDurationMs: 0 },
      cameraImagesDir,
      claudeService: createFakeClaudeService(),
      aiPlateVerificationConfig: { characterConfidenceThreshold: 95 },
    });
  });

  it('sends the license-plate image to Claude and corrects only the low-confidence character it reads differently, even below the 70% reliability threshold', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    nextClaudeResponse = 'IBL8C98';

    // IBC8C98 already matches the Mercosul format, so plate-normalization
    // leaves it unchanged (no correction) — which is exactly what lets
    // this check run. Overall confidence (50%) is below MIN_CONFIDENCE_LEVEL
    // (70%); only idx2 ('C') is below the 95% AI-check threshold.
    const response = await postEntrance({
      plate: 'IBC8C98',
      confidence: 50,
      charBelieve: '99,99,60,99,99,99,99',
      includeAllImages: true,
    });

    expect(response.json().kind).toBe('ticket_opened');
    const ticket = repo.findById(response.json().ticketId);
    expect(ticket?.plate).toBe('IBL8C98');

    expect(claudeSendMessageCalls).toHaveLength(1);
    expect(claudeSendMessageCalls[0]?.options).toMatchObject({ effort: 'medium' });

    const event = cameraRawEvents()[0];
    expect(event?.payload).toMatchObject({ rawPlate: 'IBL8C98', readPlate: 'IBC8C98', confidenceLevel: 50 });

    const aiEvents = aiPlateVerificationRawEvents();
    expect(aiEvents).toHaveLength(1);
    expect(aiEvents[0]?.linkedTicketId).toBeNull();
    expect(aiEvents[0]?.payload).toMatchObject({
      direction: 'entrance',
      readPlate: 'IBC8C98',
      correctedPlate: 'IBL8C98',
      corrected: true,
      aiResponse: 'IBL8C98',
    });
  });

  it('never calls Claude when plate-normalization already corrected the reading', async () => {
    seedRecurringPlate('JBA7C65');
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    const response = await postEntrance({
      plate: 'JB37C65',
      confidence: 50,
      charBelieve: '99,99,90,99,99,99,99',
      includeAllImages: true,
    });

    expect(response.json().kind).toBe('ticket_opened');
    expect(claudeSendMessageCalls).toHaveLength(0);
    expect(aiPlateVerificationRawEvents()).toEqual([]);
  });

  it('opens the ticket with the original plate, logging and continuing, when the Claude API call fails', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    nextClaudeResponse = new Error('network error');

    const response = await postEntrance({
      plate: 'ABC1234',
      confidence: 80,
      charBelieve: '99,99,60,99,99,99,99',
      includeAllImages: true,
    });

    expect(response.json().kind).toBe('ticket_opened');
    const ticket = repo.findById(response.json().ticketId);
    expect(ticket?.plate).toBe('ABC1234');
    expect(aiPlateVerificationRawEvents()).toEqual([]);
  });

  it('never calls Claude when the configured threshold is 0', async () => {
    app = buildApp({
      db,
      scaleClient: createFakeScaleClient(),
      driverSignalAdapter: createFakeDriverSignalAdapter(),
      printClient: createFakePrintClient(),
      adminSessionSecret: 'a'.repeat(32),
      ticketConfig: { reweighWindowMs: 2 * 60 * 60 * 1000, plateDeductionWindowMs: 24 * 60 * 60 * 1000, minTicketDurationMs: 0 },
      cameraImagesDir,
      claudeService: createFakeClaudeService(),
      aiPlateVerificationConfig: { characterConfidenceThreshold: 0 },
    });
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };

    const response = await postEntrance({
      plate: 'ABC1234',
      confidence: 80,
      charBelieve: '0,99,99,99,99,99,99',
      includeAllImages: true,
    });

    expect(response.json().kind).toBe('ticket_opened');
    expect(claudeSendMessageCalls).toHaveLength(0);
  });
});

// See docs/plans/2026-12-10-min-ticket-duration-plan.md and master plan §5/§11.
describe('minimum ticket duration', () => {
  beforeEach(() => {
    // Overrides the outer beforeEach's minTicketDurationMs: 0 with a
    // realistic, non-zero value — this is the one describe block that
    // actually exercises the gate; every other test in this file relies on
    // posting an entrance then an exit milliseconds apart (real wall-clock
    // time), which the production default would otherwise discard.
    app = buildApp({
      db,
      scaleClient: createFakeScaleClient(),
      driverSignalAdapter: createFakeDriverSignalAdapter(),
      printClient: createFakePrintClient(),
      adminSessionSecret: 'a'.repeat(32),
      ticketConfig: {
        reweighWindowMs: 2 * 60 * 60 * 1000,
        plateDeductionWindowMs: 24 * 60 * 60 * 1000,
        minTicketDurationMs: 2 * 60 * 1000,
      },
    });
  });

  it('discards an exit reading that would close the matching OPEN ticket less than 2 minutes after its entry', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    const entrance = await postEntrance({ plate: 'MTD0001' });
    expect(entrance.json().kind).toBe('ticket_opened');

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'MTD0001' });

    expect(exit.json()).toEqual({ kind: 'reading_too_soon_after_entry' });
    expect(driverSignalCalls).toEqual(['in']);
    expect(printCalls).toBe(0);
    expect(repo.findOpenByPlate('MTD0001')?.id).toBe(entrance.json().ticketId);
    // No second scale read for the discarded exit.
    expect(scaleContexts).toHaveLength(1);

    const discarded = repo
      .listUnresolvedEvents({})
      .items.find((e) => (JSON.parse(e.rawPayload) as { discarded?: string }).discarded === 'too_soon_after_entry');
    expect(discarded).toBeDefined();
  });

  it('closes the ticket normally once at least 2 minutes have passed since entry', async () => {
    nextScaleReading = { weightKg: 20000, weightCaptureFailed: false };
    const entrance = await postEntrance({ plate: 'MTD0002' });
    const ticket = repo.findById(entrance.json().ticketId)!;

    repo.updateEntry(ticket.id, {
      entryAt: new Date(Date.now() - 2 * 60 * 1000),
      entryWeightKg: ticket.entryWeightKg,
      entryCameraId: ticket.entryCameraId,
      entryCaptureFailed: false,
    });

    nextScaleReading = { weightKg: 8000, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'MTD0002' });

    expect(exit.json().kind).toBe('ticket_closed');
  });

  it("does not apply to an internal truck's tare-exit path, even with no elapsed time at all", async () => {
    const truck = truckRepo.createTruck({ plate: 'MTD0003', label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto MTD0003' });
    const assignment = truckRepo.assignConjuntoToTruck({
      truckId: truck.id,
      conjuntoId: conjunto.id,
      tareWeightKg: 9000,
    });
    truckRepo.activateTruckConjunto(assignment.id);

    nextScaleReading = { weightKg: 22000, weightCaptureFailed: false };
    const exit = await postExit({ plate: 'MTD0003' });

    expect(exit.json().kind).toBe('ticket_closed');
  });

  // The re-weigh and plate-misread-deduction cascade branches are exercised
  // directly at the session-service level
  // (`findExitCandidateEntryAtForMinDuration` in session-service.test.ts) —
  // reproducing them here would also require a shorter
  // `duplicatePlateDebounceMs` than `minTicketDurationMs`, since with equal
  // (default) values a re-weigh candidate can never actually be "too soon"
  // without first being caught by the existing duplicate-plate-exit
  // debounce (its reused entryAt is always at or before the backdated exit
  // that debounce requires).
});
