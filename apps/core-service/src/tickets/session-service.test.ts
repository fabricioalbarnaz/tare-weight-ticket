import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db/client.js';
import { ticketAuditLog, rawEvents } from '../db/schema.js';
import { createTruckRepository, type TruckRepository } from '../trucks/repository.js';
import { createTicketRepository, type TicketRepository } from './repository.js';
import { createSessionService, type SessionService } from './session-service.js';

let dbPath: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;
let repo: TicketRepository;
let truckRepo: TruckRepository;
let service: SessionService;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-session-test-${randomUUID()}.sqlite`);
  const created = createDb(dbPath);
  db = created.db;
  sqlite = created.sqlite;
  repo = createTicketRepository(db);
  truckRepo = createTruckRepository(db);
  service = createSessionService(repo, truckRepo, {
    reweighWindowMs: 2 * 60 * 60 * 1000,
    plateDeductionWindowMs: 24 * 60 * 60 * 1000,
    minTicketDurationMs: 2 * 60 * 1000,
  });
});

afterEach(() => {
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
});

function auditActionsFor(ticketId: number): string[] {
  return db
    .select()
    .from(ticketAuditLog)
    .where(eq(ticketAuditLog.ticketId, ticketId))
    .all()
    .map((row) => row.action);
}

function auditLogPayloadsFor(ticketId: number): Array<{ action: string; payload: Record<string, unknown> | null }> {
  return db
    .select()
    .from(ticketAuditLog)
    .where(eq(ticketAuditLog.ticketId, ticketId))
    .all()
    .map((row) => ({
      action: row.action,
      payload: row.payload === null ? null : (JSON.parse(row.payload) as Record<string, unknown>),
    }));
}

function rawEventCount(): number {
  return db.select().from(rawEvents).all().length;
}

function scaleRawEventsFor(ticketId: number): Array<Record<string, unknown>> {
  return db
    .select()
    .from(rawEvents)
    .where(eq(rawEvents.linkedTicketId, ticketId))
    .all()
    .filter((row) => row.source === 'scale')
    .map((row) => JSON.parse(row.rawPayload) as Record<string, unknown>);
}

describe('SessionService — entrance', () => {
  it('opens a new ticket on the first entrance reading for a plate', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'abc-1234',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });

    expect(result.kind).toBe('ticket_opened');
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');
    expect(result.ticket.plate).toBe('ABC1234');
    expect(result.ticket.status).toBe('OPEN');
    expect(result.ticket.entryWeightKg).toBe(20000);
    expect(auditActionsFor(result.ticket.id)).toEqual(['entry_captured']);
  });

  it('uses the weighing-finished time, not the camera-reported time, for entryAt', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'SRVTIME1',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2020-01-01T00:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });

    if (result.kind !== 'ticket_opened') throw new Error('unreachable');
    expect(result.ticket.entryAt).toEqual(new Date('2026-01-01T08:00:01Z'));
  });

  it('opens a second ticket on a second entrance for the same plate, leaving the first OPEN', () => {
    const first = service.handleEntranceReading({
      rawPlate: 'RET1234',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 19000,
      weightCaptureFailed: false,
    });
    if (first.kind !== 'ticket_opened') throw new Error('unreachable');

    const second = service.handleEntranceReading({
      rawPlate: 'RET1234',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:05Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:05Z'),
      weightKg: 19500,
      weightCaptureFailed: false,
    });

    expect(second.kind).toBe('ticket_opened');
    if (second.kind !== 'ticket_opened') throw new Error('unreachable');
    expect(second.ticket.id).not.toBe(first.ticket.id);
    expect(second.ticket.entryWeightKg).toBe(19500);
    expect(repo.findById(first.ticket.id)?.status).toBe('OPEN');
    expect(repo.findOpenByPlate('RET1234')?.id).toBe(second.ticket.id);
    expect(auditActionsFor(first.ticket.id)).toEqual(['entry_captured']);
    expect(auditActionsFor(second.ticket.id)).toEqual(['entry_captured']);
  });

  it('closes the most recently opened ticket on exit when two are OPEN for the same plate, leaving the older one OPEN', () => {
    const first = service.handleEntranceReading({
      rawPlate: 'STACK001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 19000,
      weightCaptureFailed: false,
    });
    if (first.kind !== 'ticket_opened') throw new Error('unreachable');

    const second = service.handleEntranceReading({
      rawPlate: 'STACK001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:05:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:05:00Z'),
      weightKg: 19500,
      weightCaptureFailed: false,
    });
    if (second.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'STACK001',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T09:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
      weightKg: 8000,
      weightCaptureFailed: false,
    });

    if (exit.kind !== 'ticket_closed') throw new Error('unreachable');
    expect(exit.ticket.id).toBe(second.ticket.id);
    expect(repo.findById(first.ticket.id)?.status).toBe('OPEN');
    expect(repo.findById(second.ticket.id)?.status).toBe('CLOSED');
  });

  it('flags entry_capture_failed and stores a null weight on a scale timeout', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'TIME0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
    });

    if (result.kind !== 'ticket_opened') throw new Error('unreachable');
    expect(result.ticket.entryWeightKg).toBeNull();
    expect(result.ticket.entryCaptureFailed).toBe(true);
    expect(auditActionsFor(result.ticket.id)).toEqual(['entry_capture_failed']);
  });

  it('creates no ticket and logs a raw event when the plate is unreadable', () => {
    const result = service.handleEntranceReading({
      rawPlate: '   ',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 18000,
      weightCaptureFailed: false,
    });

    expect(result).toEqual({ kind: 'plate_unreadable' });
    expect(rawEventCount()).toBe(1);
  });

  it('records a scale raw event linked to the ticket on a successful entrance capture', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'SCALE001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 20000,
      weightCaptureFailed: false,
      waitedMs: 1234,
    });
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');

    const scaleEvents = scaleRawEventsFor(result.ticket.id);
    expect(scaleEvents).toEqual([
      { direction: 'entrance', weightKg: 20000, weightCaptureFailed: false, waitedMs: 1234 },
    ]);
  });

  it('records the failure reason in the scale raw event on an entrance scale timeout', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'SCALE002',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
      failureReason: 'stability_timeout',
      waitedMs: 15000,
    });
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');

    const scaleEvents = scaleRawEventsFor(result.ticket.id);
    expect(scaleEvents).toEqual([
      {
        direction: 'entrance',
        weightKg: null,
        weightCaptureFailed: true,
        failureReason: 'stability_timeout',
        waitedMs: 15000,
      },
    ]);
  });

  it('records attemptsUsed in the audit log payload for a successful entrance capture', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'ATMP0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 20000,
      weightCaptureFailed: false,
      attemptsUsed: 2,
    });
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');

    expect(auditLogPayloadsFor(result.ticket.id)).toEqual([
      {
        action: 'entry_captured',
        payload: { weightKg: 20000, cameraId: 'cam-entrance-1', attemptsUsed: 2 },
      },
    ]);
  });

  it('records attemptsUsed in the audit log payload on an entrance capture failure', () => {
    const result = service.handleEntranceReading({
      rawPlate: 'ATMP0002',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
      attemptsUsed: 3,
    });
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');

    expect(auditLogPayloadsFor(result.ticket.id)).toEqual([
      {
        action: 'entry_capture_failed',
        payload: { weightKg: null, cameraId: 'cam-entrance-1', attemptsUsed: 3 },
      },
    ]);
  });

  it('records attemptsUsed in the audit log payload on each of two entrances for the same plate', () => {
    const first = service.handleEntranceReading({
      rawPlate: 'ATMP0003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 19000,
      weightCaptureFailed: false,
      attemptsUsed: 1,
    });
    if (first.kind !== 'ticket_opened') throw new Error('unreachable');

    const second = service.handleEntranceReading({
      rawPlate: 'ATMP0003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 19500,
      weightCaptureFailed: false,
      attemptsUsed: 2,
    });
    if (second.kind !== 'ticket_opened') throw new Error('unreachable');

    expect(auditLogPayloadsFor(first.ticket.id)).toEqual([
      {
        action: 'entry_captured',
        payload: { weightKg: 19000, cameraId: 'cam-entrance-1', attemptsUsed: 1 },
      },
    ]);
    expect(auditLogPayloadsFor(second.ticket.id)).toEqual([
      {
        action: 'entry_captured',
        payload: { weightKg: 19500, cameraId: 'cam-entrance-1', attemptsUsed: 2 },
      },
    ]);
  });
});

describe('SessionService — exit', () => {
  it('closes an open ticket and computes net weight (arrive loaded, leave empty)', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'LOAD0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'LOAD0001',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T09:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T09:00:01Z'),
      weightKg: 8000,
      weightCaptureFailed: false,
    });

    expect(exit.kind).toBe('ticket_closed');
    if (exit.kind !== 'ticket_closed') throw new Error('unreachable');
    expect(exit.ticket.id).toBe(entrance.ticket.id);
    expect(exit.ticket.status).toBe('CLOSED');
    expect(exit.ticket.netWeightKg).toBe(12000);
    expect(exit.ticket.exitAt).toEqual(new Date('2026-01-01T09:00:01Z'));
    expect(repo.findOpenByPlate('LOAD0001')).toBeUndefined();
    expect(auditActionsFor(exit.ticket.id)).toEqual(['entry_captured', 'exit_captured']);
  });

  it('closes an open ticket and computes net weight (arrive empty, leave loaded)', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'LOAD0002',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 8000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'LOAD0002',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T09:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });

    if (exit.kind !== 'ticket_closed') throw new Error('unreachable');
    expect(exit.ticket.netWeightKg).toBe(12000);
  });

  it('flags an anomaly when the exit plate has no matching open ticket', () => {
    const result = service.handleExitReading({
      rawPlate: 'NOENTRY1',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 9000,
      weightCaptureFailed: false,
    });

    expect(result.kind).toBe('anomaly_flagged');
    if (result.kind !== 'anomaly_flagged') throw new Error('unreachable');
    expect(result.ticket.status).toBe('ANOMALY');
    expect(result.ticket.entryAt).toBeNull();
    expect(auditActionsFor(result.ticket.id)).toEqual(['anomaly_flagged']);
  });

  describe('exit re-weigh (master plan §5/§11)', () => {
    it('reuses the entry of a plate\'s most recently CLOSED ticket when a later exit has no OPEN ticket, within the window', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'RWG0001',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 20000,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

      const firstExit = service.handleExitReading({
        rawPlate: 'RWG0001',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 19500, // under-loaded — this is the ticket that needs correcting
        weightCaptureFailed: false,
      });
      if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

      // Truck re-enters through another gate (no entrance webhook/weighing)
      // and re-weighs exit only, 30 minutes later — well within the
      // default 2h window.
      const reweigh = service.handleExitReading({
        rawPlate: 'RWG0001',
        cameraId: 'cam-exit-2',
        timestamp: new Date('2026-01-01T09:30:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:30:00Z'),
        weightKg: 8000,
        weightCaptureFailed: false,
      });

      expect(reweigh.kind).toBe('ticket_reweighed');
      if (reweigh.kind !== 'ticket_reweighed') throw new Error('unreachable');
      expect(reweigh.originalTicketId).toBe(firstExit.ticket.id);
      expect(reweigh.ticket.id).not.toBe(firstExit.ticket.id);
      expect(reweigh.ticket.status).toBe('CLOSED');
      expect(reweigh.ticket.entryAt).toEqual(firstExit.ticket.entryAt);
      expect(reweigh.ticket.entryWeightKg).toBe(20000);
      expect(reweigh.ticket.exitWeightKg).toBe(8000);
      expect(reweigh.ticket.netWeightKg).toBe(12000);
      expect(reweigh.ticket.reweighOfTicketId).toBe(firstExit.ticket.id);
      expect(auditActionsFor(reweigh.ticket.id)).toEqual(['reweigh_ticket_created']);

      const original = repo.findById(firstExit.ticket.id);
      expect(original?.reweighedByTicketId).toBe(reweigh.ticket.id);
      expect(auditActionsFor(firstExit.ticket.id)).toEqual(['entry_captured', 'exit_captured', 'ticket_reweighed']);
    });

    it('flags an anomaly instead when the most recent CLOSED ticket for the plate is outside the re-weigh window', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'RWG0002',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 20000,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

      const firstExit = service.handleExitReading({
        rawPlate: 'RWG0002',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 19500,
        weightCaptureFailed: false,
      });
      if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

      // 3 hours later — past the default 2h window.
      const tooLate = service.handleExitReading({
        rawPlate: 'RWG0002',
        cameraId: 'cam-exit-2',
        timestamp: new Date('2026-01-01T12:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T12:00:00Z'),
        weightKg: 8000,
        weightCaptureFailed: false,
      });

      expect(tooLate.kind).toBe('anomaly_flagged');
      if (tooLate.kind !== 'anomaly_flagged') throw new Error('unreachable');
      expect(tooLate.ticket.entryAt).toBeNull();

      const original = repo.findById(firstExit.ticket.id);
      expect(original?.reweighedByTicketId).toBeNull();
    });

    it('never re-weighs off a failed capture (falls through to anomaly instead)', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'RWG0003',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 20000,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

      const firstExit = service.handleExitReading({
        rawPlate: 'RWG0003',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 19500,
        weightCaptureFailed: false,
      });
      if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

      const failedReweigh = service.handleExitReading({
        rawPlate: 'RWG0003',
        cameraId: 'cam-exit-2',
        timestamp: new Date('2026-01-01T09:30:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:30:00Z'),
        weightKg: null,
        weightCaptureFailed: true,
      });

      expect(failedReweigh.kind).toBe('anomaly_flagged');
    });

    it('chains re-weighs: a second re-weigh picks the most recent (the first re-weigh), not the original', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'RWG0004',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 20000,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

      const firstExit = service.handleExitReading({
        rawPlate: 'RWG0004',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 19500,
        weightCaptureFailed: false,
      });
      if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

      const firstReweigh = service.handleExitReading({
        rawPlate: 'RWG0004',
        cameraId: 'cam-exit-2',
        timestamp: new Date('2026-01-01T09:30:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:30:00Z'),
        weightKg: 9000,
        weightCaptureFailed: false,
      });
      if (firstReweigh.kind !== 'ticket_reweighed') throw new Error('unreachable');

      const secondReweigh = service.handleExitReading({
        rawPlate: 'RWG0004',
        cameraId: 'cam-exit-3',
        timestamp: new Date('2026-01-01T10:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T10:00:00Z'),
        weightKg: 8000,
        weightCaptureFailed: false,
      });

      expect(secondReweigh.kind).toBe('ticket_reweighed');
      if (secondReweigh.kind !== 'ticket_reweighed') throw new Error('unreachable');
      expect(secondReweigh.originalTicketId).toBe(firstReweigh.ticket.id);

      // The original's reweighedByTicketId still points to the first
      // re-weigh (set when that one was created) — only the first
      // re-weigh's own reweighedByTicketId advances to the second.
      const original = repo.findById(firstExit.ticket.id);
      expect(original?.reweighedByTicketId).toBe(firstReweigh.ticket.id);
      const firstReweighReloaded = repo.findById(firstReweigh.ticket.id);
      expect(firstReweighReloaded?.reweighedByTicketId).toBe(secondReweigh.ticket.id);
    });
  });

  describe('plate-misread deduction close (master plan §5/§11)', () => {
    it('closes the single-character-different OPEN ticket when its diff character is anomalously low-confidence', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'PDC0001',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');
      expect(entrance.ticket.plate).toBe('PDC0001');

      // Exit camera misreads the plate's 4th character ('0' -> '9').
      const exit = service.handleExitReading({
        rawPlate: 'PDC9001',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        readQuality: {
          readPlate: 'PDC9001',
          confidenceLevel: 96,
          plateCharBelieve: [99, 99, 99, 60, 99, 99, 99],
        },
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 22640,
        weightCaptureFailed: false,
      });

      expect(exit.kind).toBe('ticket_closed_by_deduction');
      if (exit.kind !== 'ticket_closed_by_deduction') throw new Error('unreachable');
      expect(exit.misreadPlate).toBe('PDC9001');
      expect(exit.ticket.id).toBe(entrance.ticket.id);
      expect(exit.ticket.plate).toBe('PDC0001');
      expect(exit.ticket.status).toBe('CLOSED');
      expect(exit.ticket.exitWeightKg).toBe(22640);
      expect(exit.ticket.netWeightKg).toBe(68120 - 22640);
      expect(auditActionsFor(exit.ticket.id)).toEqual(['entry_captured', 'closed_by_plate_deduction']);

      const payloads = auditLogPayloadsFor(exit.ticket.id);
      const deductionPayload = payloads.find((entry) => entry.action === 'closed_by_plate_deduction')?.payload;
      expect(deductionPayload).toMatchObject({
        misreadPlate: 'PDC9001',
        diffIndex: 3,
        matchedBy: 'fallback',
        entryCharConfidence: null,
        exitCharConfidence: 60,
      });
    });

    it('corrects the ticket\'s own plate when the entrance (not the exit) turns out to be the misread side (2026-11-24 bidirectional deduction, shape of the real ticket #965 incident)', () => {
      // RL13H28 is not a valid plate format (digit where Mercosul needs a
      // letter); RLI3H28 is. Confidence alone would favor the entrance's
      // own reading here (99% vs. the exit's 10% at the differing
      // character), but plate-format validity overrides confidence, so
      // the exit reading is trusted and the ticket's stored plate gets
      // corrected to it.
      const entrance = service.handleEntranceReading({
        rawPlate: 'RL13H28',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        readQuality: {
          readPlate: 'RL13H28',
          confidenceLevel: 90,
          plateCharBelieve: [99, 98, 99, 98, 90, 90, 77],
        },
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');
      expect(entrance.ticket.plate).toBe('RL13H28');

      const exit = service.handleExitReading({
        rawPlate: 'RLI3H28',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        readQuality: {
          readPlate: 'RLI3H28',
          confidenceLevel: 99,
          plateCharBelieve: [99, 99, 10, 99, 99, 99, 97],
        },
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 22640,
        weightCaptureFailed: false,
      });

      expect(exit.kind).toBe('ticket_closed_by_deduction');
      if (exit.kind !== 'ticket_closed_by_deduction') throw new Error('unreachable');
      expect(exit.ticket.id).toBe(entrance.ticket.id);
      expect(exit.ticket.plate).toBe('RLI3H28');
      expect(exit.ticket.status).toBe('CLOSED');
      expect(auditActionsFor(exit.ticket.id)).toEqual(['entry_captured', 'closed_by_plate_deduction']);

      const payloads = auditLogPayloadsFor(exit.ticket.id);
      const deductionPayload = payloads.find((entry) => entry.action === 'closed_by_plate_deduction')?.payload;
      expect(deductionPayload).toMatchObject({
        misreadPlate: 'RLI3H28',
        diffIndex: 2,
        matchedBy: 'format',
        entryCharConfidence: 99,
        exitCharConfidence: 10,
        correctedFromPlate: 'RL13H28',
        correctedToPlate: 'RLI3H28',
      });
    });

    it('falls through to ANOMALY when the OPEN ticket is outside the deduction window', () => {
      const entrance = service.handleEntranceReading({
        rawPlate: 'PDC0002',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });
      if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

      // 25 hours later — past the default 24h window.
      const exit = service.handleExitReading({
        rawPlate: 'PDC9002',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-02T09:00:00Z'),
        readQuality: {
          readPlate: 'PDC9002',
          confidenceLevel: 96,
          plateCharBelieve: [99, 99, 99, 60, 99, 99, 99],
        },
        weighingFinishedAt: new Date('2026-01-02T09:00:00Z'),
        weightKg: 22640,
        weightCaptureFailed: false,
      });

      expect(exit.kind).toBe('anomaly_flagged');
    });

    it('falls through to ANOMALY when two OPEN tickets are equally plausible matches (ambiguous)', () => {
      service.handleEntranceReading({
        rawPlate: 'PDC0003',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });
      service.handleEntranceReading({
        rawPlate: 'PDC1003', // also a single-character diff from the exit's PDC9003
        cameraId: 'cam-entrance-2',
        timestamp: new Date('2026-01-01T08:05:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:05:00Z'),
        weightKg: 70000,
        weightCaptureFailed: false,
      });

      const exit = service.handleExitReading({
        rawPlate: 'PDC9003',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        readQuality: {
          readPlate: 'PDC9003',
          confidenceLevel: 96,
          plateCharBelieve: [99, 99, 99, 60, 99, 99, 99],
        },
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 22640,
        weightCaptureFailed: false,
      });

      expect(exit.kind).toBe('anomaly_flagged');
    });

    it('never deduces a match from a failed capture (falls through to ANOMALY instead)', () => {
      service.handleEntranceReading({
        rawPlate: 'PDC0004',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });

      const exit = service.handleExitReading({
        rawPlate: 'PDC9004',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        readQuality: {
          readPlate: 'PDC9004',
          confidenceLevel: 96,
          plateCharBelieve: [99, 99, 99, 60, 99, 99, 99],
        },
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: null,
        weightCaptureFailed: true,
      });

      expect(exit.kind).toBe('anomaly_flagged');
    });

    it('falls through to ANOMALY when there is no plateCharBelieve data (predates the confidence feature)', () => {
      service.handleEntranceReading({
        rawPlate: 'PDC0005',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
        weightKg: 68120,
        weightCaptureFailed: false,
      });

      const exit = service.handleExitReading({
        rawPlate: 'PDC9005',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T09:00:00Z'),
        weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
        weightKg: 22640,
        weightCaptureFailed: false,
      });

      expect(exit.kind).toBe('anomaly_flagged');
    });
  });

  it('leaves the ticket OPEN (never closes without a captured weight) on an exit scale timeout', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'EXITFAIL',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 15000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'EXITFAIL',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
    });

    if (exit.kind !== 'exit_capture_pending') throw new Error('unreachable');
    expect(exit.ticket.status).toBe('OPEN');
    expect(exit.ticket.exitCaptureFailed).toBe(false);
    expect(exit.ticket.exitWeightKg).toBeNull();
    expect(exit.ticket.netWeightKg).toBeNull();
    expect(auditActionsFor(exit.ticket.id)).toEqual(['entry_captured', 'exit_capture_failed']);
  });

  it('closes a ticket that previously had a pending exit capture once a later exit read succeeds', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'RETRYOK1',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 15000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const failedExit = service.handleExitReading({
      rawPlate: 'RETRYOK1',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
    });
    if (failedExit.kind !== 'exit_capture_pending') throw new Error('unreachable');

    const retriedExit = service.handleExitReading({
      rawPlate: 'RETRYOK1',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 8000,
      weightCaptureFailed: false,
    });

    if (retriedExit.kind !== 'ticket_closed') throw new Error('unreachable');
    expect(retriedExit.ticket.id).toBe(entrance.ticket.id);
    expect(retriedExit.ticket.status).toBe('CLOSED');
    expect(retriedExit.ticket.netWeightKg).toBe(7000);
  });

  it('creates no ticket and logs a raw event when the exit plate is unreadable', () => {
    const result = service.handleExitReading({
      rawPlate: '',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 9000,
      weightCaptureFailed: false,
    });

    expect(result).toEqual({ kind: 'plate_unreadable' });
    expect(rawEventCount()).toBe(1);
  });

  it('records a scale raw event linked to the ticket when closing', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'SCALE003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'SCALE003',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T09:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
      weightKg: 8000,
      weightCaptureFailed: false,
      waitedMs: 2000,
    });
    if (exit.kind !== 'ticket_closed') throw new Error('unreachable');

    const scaleEvents = scaleRawEventsFor(exit.ticket.id);
    expect(scaleEvents).toEqual([
      { direction: 'entrance', weightKg: 20000, weightCaptureFailed: false },
      { direction: 'exit', weightKg: 8000, weightCaptureFailed: false, waitedMs: 2000 },
    ]);
  });

  it('records the failure reason in the scale raw event on an exit scale timeout', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'SCALE004',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 15000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'SCALE004',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
      failureReason: 'socket_error',
      waitedMs: 500,
    });
    if (exit.kind !== 'exit_capture_pending') throw new Error('unreachable');

    const scaleEvents = scaleRawEventsFor(exit.ticket.id).filter((e) => e.direction === 'exit');
    expect(scaleEvents).toEqual([
      {
        direction: 'exit',
        weightKg: null,
        weightCaptureFailed: true,
        failureReason: 'socket_error',
        waitedMs: 500,
      },
    ]);
  });

  it('records a scale raw event when flagging an anomaly', () => {
    const result = service.handleExitReading({
      rawPlate: 'SCALE005',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 9000,
      weightCaptureFailed: false,
    });
    if (result.kind !== 'anomaly_flagged') throw new Error('unreachable');

    const scaleEvents = scaleRawEventsFor(result.ticket.id);
    expect(scaleEvents).toEqual([{ direction: 'exit', weightKg: 9000, weightCaptureFailed: false }]);
  });

  it('records attemptsUsed in the audit log payload when closing on exit', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'ATMP0004',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'ATMP0004',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 8000,
      weightCaptureFailed: false,
      attemptsUsed: 3,
    });
    if (exit.kind !== 'ticket_closed') throw new Error('unreachable');

    expect(auditLogPayloadsFor(exit.ticket.id)).toEqual([
      expect.anything(),
      {
        action: 'exit_captured',
        payload: { weightKg: 8000, cameraId: 'cam-exit-1', attemptsUsed: 3 },
      },
    ]);
  });

  it('records attemptsUsed in the audit log payload on an exit capture failure (pending exit)', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'ATMP0005',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 15000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const exit = service.handleExitReading({
      rawPlate: 'ATMP0005',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
      attemptsUsed: 3,
    });
    if (exit.kind !== 'exit_capture_pending') throw new Error('unreachable');

    expect(auditLogPayloadsFor(exit.ticket.id)).toEqual([
      expect.anything(),
      {
        action: 'exit_capture_failed',
        payload: { weightKg: null, cameraId: 'cam-exit-1', attemptsUsed: 3 },
      },
    ]);
  });

  it('records attemptsUsed in the audit log payload when flagging an anomaly', () => {
    const result = service.handleExitReading({
      rawPlate: 'ATMP0006',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 9000,
      weightCaptureFailed: false,
      attemptsUsed: 2,
    });
    if (result.kind !== 'anomaly_flagged') throw new Error('unreachable');

    expect(auditLogPayloadsFor(result.ticket.id)).toEqual([
      {
        action: 'anomaly_flagged',
        payload: { weightKg: 9000, cameraId: 'cam-exit-1', attemptsUsed: 2 },
      },
    ]);
  });
});

// See docs/plans/2026-11-23-exit-no-ticket-discard-plan.md and master plan §5/§11.
describe('hasResolvableExitCandidate (master plan §5/§11)', () => {
  it('returns false when there is no OPEN ticket, re-weigh candidate, or deduction candidate for the plate', () => {
    expect(service.hasResolvableExitCandidate('NORES01', undefined, new Date('2026-01-01T09:00:00Z'))).toBe(false);
  });

  it('returns true for an empty/unreadable plate — not this check\'s concern', () => {
    expect(service.hasResolvableExitCandidate('', undefined, new Date('2026-01-01T09:00:00Z'))).toBe(true);
  });

  it('returns true when an exact OPEN ticket exists for the plate', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'HRC0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    expect(service.hasResolvableExitCandidate('HRC0001', undefined, new Date('2026-01-01T09:00:00Z'))).toBe(true);
  });

  it('returns true when a recently CLOSED ticket qualifies as a re-weigh candidate, false once outside the window', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'HRC0002',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');
    const firstExit = service.handleExitReading({
      rawPlate: 'HRC0002',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T09:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T09:00:00Z'),
      weightKg: 19500,
      weightCaptureFailed: false,
    });
    if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

    // 30 minutes later — within the default 2h re-weigh window.
    expect(service.hasResolvableExitCandidate('HRC0002', undefined, new Date('2026-01-01T09:30:00Z'))).toBe(true);
    // 3 hours later — past the default 2h window.
    expect(service.hasResolvableExitCandidate('HRC0002', undefined, new Date('2026-01-01T12:00:00Z'))).toBe(false);
  });

  it('returns true when a single-character-different OPEN ticket is a confirmed plate-misread candidate', () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'HRC0003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 68120,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const readQuality = { readPlate: 'HRC9003', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] };
    expect(
      service.hasResolvableExitCandidate('HRC9003', readQuality, new Date('2026-01-01T09:00:00Z')),
    ).toBe(true);
  });

  it('returns false when two OPEN tickets are equally plausible deduction matches (ambiguous)', () => {
    service.handleEntranceReading({
      rawPlate: 'HRC0004',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 68120,
      weightCaptureFailed: false,
    });
    service.handleEntranceReading({
      rawPlate: 'HRC1004', // also a single-character diff from the exit's HRC9004
      cameraId: 'cam-entrance-2',
      timestamp: new Date('2026-01-01T08:05:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:05:00Z'),
      weightKg: 51000,
      weightCaptureFailed: false,
    });

    const readQuality = { readPlate: 'HRC9004', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] };
    expect(
      service.hasResolvableExitCandidate('HRC9004', readQuality, new Date('2026-01-01T09:00:00Z')),
    ).toBe(false);
  });

  it('returns true for an active internal-truck tare even with no OPEN ticket for the plate', () => {
    const truck = truckRepo.createTruck({ plate: 'HRC0005', label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto HRC0005' });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg: 9000 });
    truckRepo.activateTruckConjunto(assignment.id);

    expect(service.hasResolvableExitCandidate('HRC0005', undefined, new Date('2026-01-01T09:00:00Z'))).toBe(true);
  });

  it('returns true for an active internal-truck tare found by plate-misread deduction', () => {
    const truck = truckRepo.createTruck({ plate: 'HRC0006', label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto HRC0006' });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg: 9000 });
    truckRepo.activateTruckConjunto(assignment.id);

    const readQuality = { readPlate: 'HRC9006', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] };
    expect(
      service.hasResolvableExitCandidate('HRC9006', readQuality, new Date('2026-01-01T09:00:00Z')),
    ).toBe(true);
  });
});

// See docs/plans/2026-12-10-min-ticket-duration-plan.md and master plan §5/§11.
describe('findExitCandidateEntryAtForMinDuration (master plan §5/§11)', () => {
  it('returns null for an empty/unreadable plate', () => {
    expect(
      service.findExitCandidateEntryAtForMinDuration('', undefined, new Date('2026-01-01T09:00:00Z')),
    ).toBeNull();
  });

  it('returns null when there is no candidate at all', () => {
    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC0000', undefined, new Date('2026-01-01T09:00:00Z')),
    ).toBeNull();
  });

  it("returns the exact OPEN ticket's own entryAt", () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'FEC0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC0001', undefined, new Date('2026-01-01T09:00:00Z')),
    ).toEqual(new Date('2026-01-01T08:00:00Z'));
  });

  it("returns the re-weigh candidate's original entryAt, not its exitAt", () => {
    service.handleEntranceReading({
      rawPlate: 'FEC0002',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 20000,
      weightCaptureFailed: false,
    });
    const firstExit = service.handleExitReading({
      rawPlate: 'FEC0002',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T08:30:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:30:00Z'),
      weightKg: 19500,
      weightCaptureFailed: false,
    });
    if (firstExit.kind !== 'ticket_closed') throw new Error('unreachable');

    // 30 minutes after the close — within the default 2h re-weigh window,
    // and no OPEN ticket exists any more.
    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC0002', undefined, new Date('2026-01-01T09:00:00Z')),
    ).toEqual(new Date('2026-01-01T08:00:00Z'));
  });

  it("returns the deduction-matched OPEN ticket's entryAt", () => {
    const entrance = service.handleEntranceReading({
      rawPlate: 'FEC0003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:00Z'),
      weightKg: 68120,
      weightCaptureFailed: false,
    });
    if (entrance.kind !== 'ticket_opened') throw new Error('unreachable');

    const readQuality = { readPlate: 'FEC9003', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] };
    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC9003', readQuality, new Date('2026-01-01T09:00:00Z')),
    ).toEqual(new Date('2026-01-01T08:00:00Z'));
  });

  it('returns null for an exact active internal-truck tare', () => {
    const truck = truckRepo.createTruck({ plate: 'FEC0004', label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto FEC0004' });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg: 9000 });
    truckRepo.activateTruckConjunto(assignment.id);

    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC0004', undefined, new Date('2026-01-01T09:00:00Z')),
    ).toBeNull();
  });

  it('returns null for an active internal-truck tare found by plate-misread deduction', () => {
    const truck = truckRepo.createTruck({ plate: 'FEC0005', label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: 'Conjunto FEC0005' });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg: 9000 });
    truckRepo.activateTruckConjunto(assignment.id);

    const readQuality = { readPlate: 'FEC9005', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] };
    expect(
      service.findExitCandidateEntryAtForMinDuration('FEC9005', readQuality, new Date('2026-01-01T09:00:00Z')),
    ).toBeNull();
  });
});

describe('SessionService — internal trucks (pre-registered tare)', () => {
  function registerTruckWithActiveTare(plate: string, tareWeightKg: number): void {
    const truck = truckRepo.createTruck({ plate, label: 'Test truck' });
    const conjunto = truckRepo.createConjunto({ name: `Conjunto ${plate}` });
    const assignment = truckRepo.assignConjuntoToTruck({ truckId: truck.id, conjuntoId: conjunto.id, tareWeightKg });
    truckRepo.activateTruckConjunto(assignment.id);
  }

  it('closes the ticket immediately on an entrance reading, using the active tare as the exit weight', () => {
    registerTruckWithActiveTare('INT0001', 9000);

    const result = service.handleEntranceReading({
      rawPlate: 'int0001',
      cameraId: 'cam-entrance-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
      weightKg: 21000,
      weightCaptureFailed: false,
    });

    expect(result.kind).toBe('ticket_closed_via_tare');
    if (result.kind !== 'ticket_closed_via_tare') throw new Error('unreachable');
    expect(result.ticket.status).toBe('CLOSED');
    expect(result.ticket.entryWeightKg).toBe(21000);
    expect(result.ticket.entryCameraId).toBe('cam-entrance-1');
    expect(result.ticket.exitWeightKg).toBe(9000);
    expect(result.ticket.exitCameraId).toBeNull();
    expect(result.ticket.netWeightKg).toBe(12000);
    expect(auditActionsFor(result.ticket.id)).toEqual([
      'entry_captured',
      'internal_truck_exit_via_tare',
    ]);
  });

  it('closes the ticket immediately on an exit reading, using the active tare as the entry weight', () => {
    registerTruckWithActiveTare('INT0002', 9000);

    const result = service.handleExitReading({
      rawPlate: 'int0002',
      cameraId: 'cam-exit-1',
      timestamp: new Date('2026-01-01T08:00:00Z'),
      weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
      weightKg: 23000,
      weightCaptureFailed: false,
    });

    expect(result.kind).toBe('ticket_closed');
    if (result.kind !== 'ticket_closed') throw new Error('unreachable');
    expect(result.ticket.status).toBe('CLOSED');
    expect(result.ticket.entryWeightKg).toBe(9000);
    expect(result.ticket.entryCameraId).toBeNull();
    expect(result.ticket.exitWeightKg).toBe(23000);
    expect(result.ticket.exitCameraId).toBe('cam-exit-1');
    expect(result.ticket.netWeightKg).toBe(14000);
    expect(auditActionsFor(result.ticket.id)).toEqual([
      'internal_truck_entry_via_tare',
      'exit_captured',
    ]);
  });

  it('still closes via tare when the real leg scale capture fails, leaving net weight null', () => {
    registerTruckWithActiveTare('INT0003', 9000);

    const result = service.handleEntranceReading({
      rawPlate: 'INT0003',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: null,
      weightCaptureFailed: true,
    });

    expect(result.kind).toBe('ticket_closed_via_tare');
    if (result.kind !== 'ticket_closed_via_tare') throw new Error('unreachable');
    expect(result.ticket.entryWeightKg).toBeNull();
    expect(result.ticket.entryCaptureFailed).toBe(true);
    expect(result.ticket.exitWeightKg).toBe(9000);
    expect(result.ticket.netWeightKg).toBeNull();
    expect(auditActionsFor(result.ticket.id)).toEqual([
      'entry_capture_failed',
      'internal_truck_exit_via_tare',
    ]);
  });

  it('falls through to the normal external-truck flow when the internal truck has no active conjunto', () => {
    truckRepo.createTruck({ plate: 'INT0004', label: 'No conjunto yet' });

    const result = service.handleEntranceReading({
      rawPlate: 'INT0004',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 18000,
      weightCaptureFailed: false,
    });

    expect(result.kind).toBe('ticket_opened');
    if (result.kind !== 'ticket_opened') throw new Error('unreachable');
    expect(result.ticket.status).toBe('OPEN');
    expect(auditActionsFor(result.ticket.id)).toEqual(['entry_captured']);
  });

  it('only ever creates one ticket per internal-truck event, never leaving one OPEN', () => {
    registerTruckWithActiveTare('INT0005', 9000);

    service.handleExitReading({
      rawPlate: 'INT0005',
      cameraId: 'cam-exit-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 20000,
      weightCaptureFailed: false,
    });

    expect(repo.findOpenByPlate('INT0005')).toBeUndefined();
  });

  it('records attemptsUsed for the real (scale) leg, but not for the via-tare leg', () => {
    registerTruckWithActiveTare('INT0006', 9000);

    const result = service.handleEntranceReading({
      rawPlate: 'INT0006',
      cameraId: 'cam-entrance-1',
      timestamp: new Date(),
      weighingFinishedAt: new Date(),
      weightKg: 21000,
      weightCaptureFailed: false,
      attemptsUsed: 2,
    });
    if (result.kind !== 'ticket_closed_via_tare') throw new Error('unreachable');

    expect(auditLogPayloadsFor(result.ticket.id)).toEqual([
      {
        action: 'entry_captured',
        payload: { weightKg: 21000, cameraId: 'cam-entrance-1', attemptsUsed: 2 },
      },
      {
        action: 'internal_truck_exit_via_tare',
        payload: { truckConjuntoId: expect.any(Number), tareWeightKg: 9000 },
      },
    ]);
  });

  // See docs/plans/2026-11-23-internal-truck-plate-deduction-plan.md.
  describe('plate-misread deduction (no exact-plate active tare)', () => {
    it('closes via tare on an entrance reading whose plate is a one-character misread of an active-tare truck', () => {
      registerTruckWithActiveTare('ITD0001', 9000);

      const result = service.handleEntranceReading({
        rawPlate: 'ITD9001', // misread of ITD0001 (4th character)
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        readQuality: { readPlate: 'ITD9001', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] },
        weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
        weightKg: 21000,
        weightCaptureFailed: false,
      });

      expect(result.kind).toBe('ticket_closed_via_tare_by_deduction');
      if (result.kind !== 'ticket_closed_via_tare_by_deduction') throw new Error('unreachable');
      expect(result.misreadPlate).toBe('ITD9001');
      // The ticket itself uses the truck's real registered plate, never the misread one.
      expect(result.ticket.plate).toBe('ITD0001');
      expect(result.ticket.status).toBe('CLOSED');
      expect(result.ticket.exitWeightKg).toBe(9000);
      expect(auditActionsFor(result.ticket.id)).toEqual([
        'entry_captured',
        'internal_truck_exit_via_tare_by_deduction',
      ]);
      const payload = auditLogPayloadsFor(result.ticket.id).find(
        (entry) => entry.action === 'internal_truck_exit_via_tare_by_deduction',
      )?.payload;
      expect(payload).toMatchObject({
        misreadPlate: 'ITD9001',
        diffIndex: 3,
        matchedBy: 'confidence',
        entryCharConfidence: 100,
        exitCharConfidence: 60,
      });
    });

    it('closes via tare on an exit reading whose plate is a one-character misread of an active-tare truck', () => {
      registerTruckWithActiveTare('ITD0002', 9000);

      const result = service.handleExitReading({
        rawPlate: 'ITD9002',
        cameraId: 'cam-exit-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        readQuality: { readPlate: 'ITD9002', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] },
        weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
        weightKg: 23000,
        weightCaptureFailed: false,
      });

      expect(result.kind).toBe('ticket_closed_via_tare_by_deduction');
      if (result.kind !== 'ticket_closed_via_tare_by_deduction') throw new Error('unreachable');
      expect(result.misreadPlate).toBe('ITD9002');
      expect(result.ticket.plate).toBe('ITD0002');
      expect(result.ticket.status).toBe('CLOSED');
      expect(result.ticket.entryWeightKg).toBe(9000);
      expect(auditActionsFor(result.ticket.id)).toEqual([
        'internal_truck_entry_via_tare_by_deduction',
        'exit_captured',
      ]);
    });

    it('falls through to the normal external-truck flow when two active-tare trucks are equally plausible matches (ambiguous)', () => {
      registerTruckWithActiveTare('ITD0003', 9000);
      registerTruckWithActiveTare('ITD1003', 8500); // also a single-character diff from ITD9003

      const result = service.handleEntranceReading({
        rawPlate: 'ITD9003',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        readQuality: { readPlate: 'ITD9003', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] },
        weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
        weightKg: 18000,
        weightCaptureFailed: false,
      });

      expect(result.kind).toBe('ticket_opened');
      if (result.kind !== 'ticket_opened') throw new Error('unreachable');
      expect(result.ticket.plate).toBe('ITD9003');
    });

    it('never matches a truck whose tare was never activated', () => {
      truckRepo.createTruck({ plate: 'ITD0004', label: 'No active tare' });

      const result = service.handleEntranceReading({
        rawPlate: 'ITD9004',
        cameraId: 'cam-entrance-1',
        timestamp: new Date('2026-01-01T08:00:00Z'),
        readQuality: { readPlate: 'ITD9004', confidenceLevel: 96, plateCharBelieve: [99, 99, 99, 60, 99, 99, 99] },
        weighingFinishedAt: new Date('2026-01-01T08:00:01Z'),
        weightKg: 18000,
        weightCaptureFailed: false,
      });

      expect(result.kind).toBe('ticket_opened');
    });
  });
});
