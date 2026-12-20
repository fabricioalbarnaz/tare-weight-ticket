import { and, count, desc, eq, gte, inArray, isNotNull, isNull, like, lte, ne, or, sql } from 'drizzle-orm';
import {
  tickets,
  ticketAuditLog,
  rawEvents,
  type RawEventSource,
  type TicketStatus,
} from '../db/schema.js';
import type { Db } from '../db/client.js';
import { calculateNetWeightKg } from '../domain/net-weight.js';
import { createTicketEvents, type TicketEvents } from './ticket-events.js';

export type Ticket = typeof tickets.$inferSelect;
export type TicketAuditLogEntry = typeof ticketAuditLog.$inferSelect;
export type RawEvent = typeof rawEvents.$inferSelect;

/**
 * A ticket as returned by `listTickets`, flagged when any of its audit log
 * entries recorded a scale read that needed more than one attempt — see
 * docs/plans/2026-10-31-scale-weight-attribution-fix-plan.md. Not a
 * confirmed error, just worth a human glance: a truck can legitimately take
 * a couple of retries to settle.
 */
export interface TicketListItem extends Ticket {
  suspectWeight: boolean;
  /** True when this ticket was closed by the plate-misread deduction match instead of a normal exit — see docs/plans/2026-11-18-plate-misread-deduction-plan.md. */
  closedByDeduction: boolean;
  /** True when this ticket's entry or exit leg was resolved via an internal truck's tare by plate-misread deduction, not an exact plate match — see docs/plans/2026-11-23-internal-truck-plate-deduction-plan.md. */
  closedViaTareByDeduction: boolean;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ListTicketsQuery {
  status?: TicketStatus;
  search?: string;
  from?: Date;
  to?: Date;
  page?: number;
  pageSize?: number;
}

export interface ListUnresolvedEventsQuery {
  source?: RawEventSource;
  page?: number;
  pageSize?: number;
}

export interface ListTimelineEventsQuery {
  /** Substring match (case-insensitive), against either the linked ticket's plate or a discarded event's own payload plate. */
  plate?: string;
  from?: Date;
  to?: Date;
  page?: number;
  pageSize?: number;
}

/**
 * One row of the unified entrance/exit timeline (see
 * docs/plans/2026-11-26-unified-event-timeline-plan.md) — either a raw
 * camera/scale event (accepted or discarded) or a business decision from
 * `ticket_audit_log`. `rawPayload`/`payload` are left as the raw JSON
 * string, matching `RawEvent`/`TicketAuditLogEntry` — parsed only at
 * serialize time, same as everywhere else in this file.
 */
export type TimelineEntry =
  | {
      kind: 'raw_event';
      id: number;
      timestamp: Date;
      source: RawEventSource;
      rawPayload: string;
      ticketId: number | null;
      plate: string | null;
    }
  | {
      kind: 'audit_log';
      id: number;
      timestamp: Date;
      action: string;
      actor: string;
      payload: string | null;
      ticketId: number;
      plate: string | null;
    };

const DEFAULT_PAGE_SIZE = 20;

/**
 * Best-effort plate for a raw event with no linked ticket (a discarded
 * camera read never gets one) — `cameraRawPayload`/`checkPostReleaseDebounce`
 * et al. all write either a corrected `plate` or the original `rawPlate`.
 * A `scale`-source payload has neither (see `session-service.ts`'s
 * `recordRawEvent('scale', ...)` calls) and returns null here — those rows
 * are always linked to a ticket in practice, so their plate comes from the
 * join instead.
 */
function extractPlateFromRawPayload(rawPayload: string): string | null {
  try {
    const parsed = JSON.parse(rawPayload) as { plate?: unknown; rawPlate?: unknown };
    const plate = typeof parsed.plate === 'string' ? parsed.plate : undefined;
    const rawPlate = typeof parsed.rawPlate === 'string' ? parsed.rawPlate : undefined;
    return plate || rawPlate || null;
  } catch {
    return null;
  }
}

export interface CreateTicketInput {
  plate: string;
  entryAt: Date;
  entryWeightKg: number | null;
  entryCameraId: string | null;
  entryCaptureFailed: boolean;
  /** True for tickets created from scratch by an admin (master plan §3.4 manual-create flow). Defaults to false. */
  createdByAdmin?: boolean;
  /** Set when this ticket is a re-weigh correction reusing another CLOSED ticket's entry — see master plan §5/§11 "Exit re-weigh". */
  reweighOfTicketId?: number | null;
  /**
   * The entrance camera read's own confidence, stored so a later exit
   * reading's plate-misread deduction can compare both sides — see
   * docs/plans/2026-11-24-bidirectional-plate-deduction-plan.md.
   */
  entryConfidenceLevel?: number | null;
  entryPlateCharBelieve?: number[] | null;
}

export interface UpdateEntryInput {
  entryAt: Date;
  entryWeightKg: number | null;
  entryCameraId: string | null;
  entryCaptureFailed: boolean;
}

export interface CloseTicketInput {
  exitAt: Date;
  exitWeightKg: number | null;
  exitCameraId: string | null;
  exitCaptureFailed: boolean;
  /**
   * Overrides the ticket's stored plate when provided — used by the
   * plate-misread deduction close when the entrance turns out to be the
   * side that misread, not the exit (master plan §5/§11, see
   * docs/plans/2026-11-24-bidirectional-plate-deduction-plan.md). Omitted
   * (or undefined) by every other caller, leaving the plate unchanged.
   */
  plate?: string;
}

export interface FlagAnomalyInput {
  plate: string;
  exitAt: Date;
  exitWeightKg: number | null;
  exitCameraId: string | null;
  exitCaptureFailed: boolean;
}

export interface TicketRepository {
  /**
   * The most recently opened `OPEN` ticket for a plate. More than one `OPEN`
   * ticket can exist for the same plate (each entrance reading opens a new
   * one — see docs/plans/2026-11-14-entrance-no-overwrite-plan.md) — an exit
   * always resolves against the latest, leaving any earlier one `OPEN`
   * until an admin resolves it.
   */
  findOpenByPlate(plate: string): Ticket | undefined;
  findById(ticketId: number): Ticket | undefined;
  listTickets(query: ListTicketsQuery): Paginated<TicketListItem>;
  listUnresolvedEvents(query: ListUnresolvedEventsQuery): Paginated<RawEvent>;
  /**
   * The unified entrance/exit timeline (master plan §11, see
   * docs/plans/2026-11-26-unified-event-timeline-plan.md): raw camera/scale
   * events (accepted and discarded) interleaved with business-decision
   * audit log entries, newest first. Bounded by `from`/`to` when given —
   * callers (the admin route) are expected to default that to a single day
   * rather than querying unbounded history.
   */
  listTimelineEvents(query: ListTimelineEventsQuery): Paginated<TimelineEntry>;
  findAuditLogByTicketId(ticketId: number): TicketAuditLogEntry[];
  /**
   * Every raw event linked to this ticket (`camera_entrance`/`camera_exit`/
   * `scale`), oldest first. Used by the Admin UI's ticket detail page to
   * find the camera images (`raw_payload.imagePaths`) saved for this
   * ticket's entry/exit leg — see `camera/image-storage.ts`.
   */
  findRawEventsByTicketId(ticketId: number): RawEvent[];
  /** Timestamp of the most recent raw event received from this source, or null if none ever arrived. */
  findLastEventTimestamp(source: RawEventSource): Date | null;
  /**
   * `exitAt` of the most recently closed ticket (any closing path,
   * including an internal truck's tare-based close), or null if no ticket
   * has ever closed. Deliberately not scoped by plate — anchors the camera
   * post-release debounce (see
   * docs/plans/2026-11-03-camera-post-release-debounce-plan.md), which
   * exists precisely because a truck rollback can trigger a camera reading
   * the *other* plate of the same articulated rig (tractor vs. trailer).
   */
  findMostRecentExitAt(): Date | null;
  /**
   * `entryAt`/`exitAt` of the most recent ticket for this specific plate
   * (any ticket, not just a still-open one), or null if that plate has
   * none. Scoped by plate and direction, unlike `findMostRecentExitAt` —
   * anchors the same-plate duplicate camera read debounce (see
   * docs/plans/2026-11-12-camera-duplicate-plate-debounce-plan.md), which
   * is a different check from the post-release debounce above.
   */
  findMostRecentEntryAtByPlate(plate: string): Date | null;
  findMostRecentExitAtByPlate(plate: string): Date | null;
  /**
   * The most recently CLOSED ticket for this plate (by `exitAt desc`), or
   * undefined if none — anchors the exit re-weigh rule (master plan §5/§11,
   * docs/plans/2026-11-12-exit-reweigh-plan.md): an exit reading with no
   * OPEN ticket for the plate can reuse this ticket's entry weight/time
   * instead of being flagged ANOMALY, provided it's within the configured
   * window. Ordering by `exitAt desc` also naturally picks a prior re-weigh
   * ticket over the one it superseded, so chained re-weighs just work.
   */
  findMostRecentClosedTicketByPlate(plate: string): Ticket | undefined;
  /**
   * `OPEN` tickets whose `entryAt` is at or after `cutoff`, newest first —
   * anchors the plate-misread deduction close (master plan §5/§11,
   * docs/plans/2026-11-18-plate-misread-deduction-plan.md): an exit read
   * with no exact-plate `OPEN` ticket can still close a same-length,
   * single-character-different `OPEN` ticket within this age window
   * instead of being flagged `ANOMALY`. Expected to return at most a
   * handful of rows at a time, given this system's volume.
   */
  findOpenTicketsEnteredAfter(cutoff: Date): Ticket[];
  create(input: CreateTicketInput): Ticket;
  updateEntry(ticketId: number, input: UpdateEntryInput): Ticket;
  /** Plain plate update, any status — the manual ticket-plate-edit feature (docs/plans/2026-12-09-ticket-plate-edit-plan.md). No business-rule side effects. */
  updatePlate(ticketId: number, plate: string): Ticket;
  close(ticketId: number, input: CloseTicketInput): Ticket;
  /** Corrects exit data on an already-CLOSED ticket (admin fix-after-the-fact), recomputing net weight. Does not change status. */
  correctExit(ticketId: number, input: CloseTicketInput): Ticket;
  markPrinted(ticketId: number, printedAt: Date): Ticket;
  flagAnomaly(input: FlagAnomalyInput): Ticket;
  /** Marks `originalTicketId` as superseded by `newTicketId` (the re-weigh ticket) — the inverse side of `CreateTicketInput.reweighOfTicketId`. */
  linkReweigh(originalTicketId: number, newTicketId: number): void;
  appendAuditLog(ticketId: number, actor: string, action: string, payload?: unknown): void;
  recordRawEvent(source: RawEventSource, rawPayload: unknown, linkedTicketId?: number): void;
  /**
   * Runs `fn` inside a single SQLite transaction: all repository calls made
   * inside it (via this same repository instance) commit together, or roll
   * back together if `fn` throws. Synchronous, matching better-sqlite3.
   */
  transaction<T>(fn: () => T): T;
}

export function createTicketRepository(db: Db, events: TicketEvents = createTicketEvents()): TicketRepository {
  function nextTicketNumber(): number {
    const row = db.get<{ maxNumber: number | null }>(
      sql`SELECT MAX(${tickets.ticketNumber}) as maxNumber FROM ${tickets}`,
    );
    return (row?.maxNumber ?? 0) + 1;
  }

  function requireById(ticketId: number): Ticket {
    const ticket = db.select().from(tickets).where(eq(tickets.id, ticketId)).get();
    if (!ticket) {
      throw new Error(`Ticket ${ticketId} not found`);
    }
    return ticket;
  }

  /**
   * Ticket ids among `ticketIds` with at least one audit log entry whose
   * payload recorded `attemptsUsed > 1` (a scale read that only resolved
   * after a retry — see docs/plans/2026-10-31-scale-weight-attribution-fix-plan.md).
   * Payload is a loosely-typed JSON blob (`appendAuditLog`'s `payload?: unknown`),
   * so this parses defensively rather than relying on a DB-level JSON query.
   */
  function findSuspectTicketIds(ticketIds: number[]): Set<number> {
    const entries = db
      .select({ ticketId: ticketAuditLog.ticketId, payload: ticketAuditLog.payload })
      .from(ticketAuditLog)
      .where(inArray(ticketAuditLog.ticketId, ticketIds))
      .all();

    const suspectIds = new Set<number>();
    for (const entry of entries) {
      if (!entry.payload) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(entry.payload);
      } catch {
        continue;
      }
      const attemptsUsed = (parsed as { attemptsUsed?: unknown } | null)?.attemptsUsed;
      if (typeof attemptsUsed === 'number' && attemptsUsed > 1) {
        suspectIds.add(entry.ticketId);
      }
    }
    return suspectIds;
  }

  /**
   * Ticket ids among `ticketIds` with a `closed_by_plate_deduction` audit
   * log entry — see docs/plans/2026-11-18-plate-misread-deduction-plan.md.
   * Unlike `findSuspectTicketIds`, this only needs the action name, not the
   * payload.
   */
  function findDeductionClosedTicketIds(ticketIds: number[]): Set<number> {
    const entries = db
      .select({ ticketId: ticketAuditLog.ticketId })
      .from(ticketAuditLog)
      .where(and(inArray(ticketAuditLog.ticketId, ticketIds), eq(ticketAuditLog.action, 'closed_by_plate_deduction')))
      .all();
    return new Set(entries.map((entry) => entry.ticketId));
  }

  /**
   * Ticket ids among `ticketIds` with an `internal_truck_entry_via_tare_by_deduction`
   * or `internal_truck_exit_via_tare_by_deduction` audit log entry — see
   * docs/plans/2026-11-23-internal-truck-plate-deduction-plan.md. Same
   * shape as `findDeductionClosedTicketIds`, just a different pair of
   * action names.
   */
  function findTareDeductionTicketIds(ticketIds: number[]): Set<number> {
    const entries = db
      .select({ ticketId: ticketAuditLog.ticketId })
      .from(ticketAuditLog)
      .where(
        and(
          inArray(ticketAuditLog.ticketId, ticketIds),
          inArray(ticketAuditLog.action, [
            'internal_truck_entry_via_tare_by_deduction',
            'internal_truck_exit_via_tare_by_deduction',
          ]),
        ),
      )
      .all();
    return new Set(entries.map((entry) => entry.ticketId));
  }

  return {
    findOpenByPlate(plate) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.plate, plate), eq(tickets.status, 'OPEN')))
        .orderBy(desc(tickets.entryAt), desc(tickets.id))
        .limit(1)
        .get();
    },

    findById(ticketId) {
      return db.select().from(tickets).where(eq(tickets.id, ticketId)).get();
    },

    listTickets(query) {
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;

      const conditions = [];
      if (query.status) {
        conditions.push(eq(tickets.status, query.status));
      }
      if (query.search) {
        conditions.push(like(sql`upper(${tickets.plate})`, `%${query.search.toUpperCase()}%`));
      }
      if (query.from) {
        conditions.push(gte(tickets.createdAt, query.from));
      }
      if (query.to) {
        conditions.push(lte(tickets.createdAt, query.to));
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const items = db
        .select()
        .from(tickets)
        .where(where)
        .orderBy(desc(tickets.updatedAt), desc(tickets.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .all();

      const { total } = db.select({ total: count() }).from(tickets).where(where).get() ?? {
        total: 0,
      };

      const ticketIds = items.map((t) => t.id);
      const suspectTicketIds = items.length > 0 ? findSuspectTicketIds(ticketIds) : new Set<number>();
      const deductionClosedTicketIds = items.length > 0 ? findDeductionClosedTicketIds(ticketIds) : new Set<number>();
      const tareDeductionTicketIds = items.length > 0 ? findTareDeductionTicketIds(ticketIds) : new Set<number>();
      const itemsWithFlags = items.map((item) => ({
        ...item,
        suspectWeight: suspectTicketIds.has(item.id),
        closedByDeduction: deductionClosedTicketIds.has(item.id),
        closedViaTareByDeduction: tareDeductionTicketIds.has(item.id),
      }));

      return { items: itemsWithFlags, total, page, pageSize };
    },

    listUnresolvedEvents(query) {
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;

      // plate_normalization rows are informational (a correction already
      // applied before any ticket existed) — never "unresolved" in the
      // sense this list means, and never linked to a ticket by design, so
      // excluded here unconditionally rather than just by the default
      // query. Shows up in the unified timeline instead.
      const conditions = [isNull(rawEvents.linkedTicketId), ne(rawEvents.source, 'plate_normalization')];
      if (query.source) {
        conditions.push(eq(rawEvents.source, query.source));
      }
      const where = and(...conditions);

      const items = db
        .select()
        .from(rawEvents)
        .where(where)
        .orderBy(desc(rawEvents.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .all();

      const { total } = db.select({ total: count() }).from(rawEvents).where(where).get() ?? {
        total: 0,
      };

      return { items, total, page, pageSize };
    },

    listTimelineEvents(query) {
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
      const plateUpper = query.plate ? query.plate.toUpperCase() : undefined;

      const rawConditions = [];
      if (query.from) rawConditions.push(gte(rawEvents.receivedAt, query.from));
      if (query.to) rawConditions.push(lte(rawEvents.receivedAt, query.to));
      // A raw event's plate comes from its linked ticket when there is one;
      // a discarded event (no linked ticket) only has its own payload, so
      // both sides are checked — see `extractPlateFromRawPayload`.
      if (plateUpper) {
        rawConditions.push(
          or(
            like(sql`upper(${tickets.plate})`, `%${plateUpper}%`),
            like(sql`upper(${rawEvents.rawPayload})`, `%${plateUpper}%`),
          ),
        );
      }
      const rawRows = db
        .select({
          id: rawEvents.id,
          source: rawEvents.source,
          rawPayload: rawEvents.rawPayload,
          receivedAt: rawEvents.receivedAt,
          linkedTicketId: rawEvents.linkedTicketId,
          ticketPlate: tickets.plate,
        })
        .from(rawEvents)
        .leftJoin(tickets, eq(rawEvents.linkedTicketId, tickets.id))
        .where(rawConditions.length > 0 ? and(...rawConditions) : undefined)
        .all();

      const auditConditions = [];
      if (query.from) auditConditions.push(gte(ticketAuditLog.createdAt, query.from));
      if (query.to) auditConditions.push(lte(ticketAuditLog.createdAt, query.to));
      if (plateUpper) auditConditions.push(like(sql`upper(${tickets.plate})`, `%${plateUpper}%`));
      const auditRows = db
        .select({
          id: ticketAuditLog.id,
          ticketId: ticketAuditLog.ticketId,
          actor: ticketAuditLog.actor,
          action: ticketAuditLog.action,
          payload: ticketAuditLog.payload,
          createdAt: ticketAuditLog.createdAt,
          plate: tickets.plate,
        })
        .from(ticketAuditLog)
        .innerJoin(tickets, eq(ticketAuditLog.ticketId, tickets.id))
        .where(auditConditions.length > 0 ? and(...auditConditions) : undefined)
        .all();

      const entries: TimelineEntry[] = [
        ...rawRows.map((row): TimelineEntry => ({
          kind: 'raw_event',
          id: row.id,
          timestamp: row.receivedAt,
          source: row.source,
          rawPayload: row.rawPayload,
          ticketId: row.linkedTicketId,
          plate: row.ticketPlate ?? extractPlateFromRawPayload(row.rawPayload),
        })),
        ...auditRows.map((row): TimelineEntry => ({
          kind: 'audit_log',
          id: row.id,
          timestamp: row.createdAt,
          action: row.action,
          actor: row.actor,
          payload: row.payload,
          ticketId: row.ticketId,
          plate: row.plate,
        })),
      ];
      entries.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime() || b.id - a.id);

      const total = entries.length;
      const start = (page - 1) * pageSize;
      const items = entries.slice(start, start + pageSize);

      return { items, total, page, pageSize };
    },

    findAuditLogByTicketId(ticketId) {
      return db
        .select()
        .from(ticketAuditLog)
        .where(eq(ticketAuditLog.ticketId, ticketId))
        .orderBy(desc(ticketAuditLog.id))
        .all();
    },

    findRawEventsByTicketId(ticketId) {
      return db.select().from(rawEvents).where(eq(rawEvents.linkedTicketId, ticketId)).orderBy(rawEvents.id).all();
    },

    findMostRecentExitAt() {
      const row = db
        .select({ exitAt: tickets.exitAt })
        .from(tickets)
        .where(isNotNull(tickets.exitAt))
        .orderBy(desc(tickets.exitAt))
        .limit(1)
        .get();
      return row?.exitAt ?? null;
    },

    findMostRecentEntryAtByPlate(plate) {
      const row = db
        .select({ entryAt: tickets.entryAt })
        .from(tickets)
        .where(and(eq(tickets.plate, plate), isNotNull(tickets.entryAt)))
        .orderBy(desc(tickets.entryAt))
        .limit(1)
        .get();
      return row?.entryAt ?? null;
    },

    findMostRecentExitAtByPlate(plate) {
      const row = db
        .select({ exitAt: tickets.exitAt })
        .from(tickets)
        .where(and(eq(tickets.plate, plate), isNotNull(tickets.exitAt)))
        .orderBy(desc(tickets.exitAt))
        .limit(1)
        .get();
      return row?.exitAt ?? null;
    },

    findMostRecentClosedTicketByPlate(plate) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.plate, plate), eq(tickets.status, 'CLOSED'), isNotNull(tickets.exitAt)))
        .orderBy(desc(tickets.exitAt))
        .limit(1)
        .get();
    },

    findOpenTicketsEnteredAfter(cutoff) {
      return db
        .select()
        .from(tickets)
        .where(and(eq(tickets.status, 'OPEN'), isNotNull(tickets.entryAt), gte(tickets.entryAt, cutoff)))
        .orderBy(desc(tickets.entryAt), desc(tickets.id))
        .all();
    },

    findLastEventTimestamp(source) {
      const row = db
        .select()
        .from(rawEvents)
        .where(eq(rawEvents.source, source))
        .orderBy(desc(rawEvents.id))
        .limit(1)
        .get();
      return row?.receivedAt ?? null;
    },

    create(input) {
      const now = new Date();
      const created = db
        .insert(tickets)
        .values({
          ticketNumber: nextTicketNumber(),
          plate: input.plate,
          status: 'OPEN',
          entryAt: input.entryAt,
          entryWeightKg: input.entryWeightKg,
          entryCameraId: input.entryCameraId,
          entryCaptureFailed: input.entryCaptureFailed,
          createdByAdmin: input.createdByAdmin ?? false,
          reweighOfTicketId: input.reweighOfTicketId ?? null,
          entryConfidenceLevel: input.entryConfidenceLevel ?? null,
          entryPlateCharBelieve: input.entryPlateCharBelieve ? JSON.stringify(input.entryPlateCharBelieve) : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      events.emitChanged(created);
      return created;
    },

    updateEntry(ticketId, input) {
      const updated = db
        .update(tickets)
        .set({
          entryAt: input.entryAt,
          entryWeightKg: input.entryWeightKg,
          entryCameraId: input.entryCameraId,
          entryCaptureFailed: input.entryCaptureFailed,
          updatedAt: new Date(),
        })
        .where(and(eq(tickets.id, ticketId), eq(tickets.status, 'OPEN')))
        .returning()
        .get();

      if (!updated) {
        throw new Error(`Cannot update entry for ticket ${ticketId}: not found or not OPEN`);
      }
      events.emitChanged(updated);
      return updated;
    },

    updatePlate(ticketId, plate) {
      const updated = db
        .update(tickets)
        .set({ plate, updatedAt: new Date() })
        .where(eq(tickets.id, ticketId))
        .returning()
        .get();

      if (!updated) {
        throw new Error(`Cannot update plate for ticket ${ticketId}: not found`);
      }
      events.emitChanged(updated);
      return updated;
    },

    close(ticketId, input) {
      const current = requireById(ticketId);
      const netWeightKg =
        current.entryWeightKg !== null && input.exitWeightKg !== null
          ? calculateNetWeightKg(current.entryWeightKg, input.exitWeightKg)
          : null;

      const closed = db
        .update(tickets)
        .set({
          status: 'CLOSED',
          plate: input.plate ?? current.plate,
          exitAt: input.exitAt,
          exitWeightKg: input.exitWeightKg,
          exitCameraId: input.exitCameraId,
          exitCaptureFailed: input.exitCaptureFailed,
          netWeightKg,
          updatedAt: new Date(),
        })
        .where(and(eq(tickets.id, ticketId), eq(tickets.status, 'OPEN')))
        .returning()
        .get();

      if (!closed) {
        throw new Error(`Cannot close ticket ${ticketId}: not found or not OPEN`);
      }
      events.emitChanged(closed);
      return closed;
    },

    correctExit(ticketId, input) {
      const current = requireById(ticketId);
      if (current.status !== 'CLOSED') {
        throw new Error(`Cannot correct exit for ticket ${ticketId}: not found or not CLOSED`);
      }

      const netWeightKg =
        current.entryWeightKg !== null && input.exitWeightKg !== null
          ? calculateNetWeightKg(current.entryWeightKg, input.exitWeightKg)
          : null;

      const corrected = db
        .update(tickets)
        .set({
          exitAt: input.exitAt,
          exitWeightKg: input.exitWeightKg,
          exitCameraId: input.exitCameraId,
          exitCaptureFailed: input.exitCaptureFailed,
          netWeightKg,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, ticketId))
        .returning()
        .get()!;
      events.emitChanged(corrected);
      return corrected;
    },

    markPrinted(ticketId, printedAt) {
      const updated = db
        .update(tickets)
        .set({ printedAt, updatedAt: new Date() })
        .where(and(eq(tickets.id, ticketId), eq(tickets.status, 'CLOSED')))
        .returning()
        .get();

      if (!updated) {
        throw new Error(`Cannot mark ticket ${ticketId} as printed: not found or not CLOSED`);
      }
      events.emitChanged(updated);
      return updated;
    },

    flagAnomaly(input) {
      const now = new Date();
      const flagged = db
        .insert(tickets)
        .values({
          ticketNumber: nextTicketNumber(),
          plate: input.plate,
          status: 'ANOMALY',
          exitAt: input.exitAt,
          exitWeightKg: input.exitWeightKg,
          exitCameraId: input.exitCameraId,
          exitCaptureFailed: input.exitCaptureFailed,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      events.emitChanged(flagged);
      return flagged;
    },

    linkReweigh(originalTicketId, newTicketId) {
      const updated = db
        .update(tickets)
        .set({ reweighedByTicketId: newTicketId, updatedAt: new Date() })
        .where(eq(tickets.id, originalTicketId))
        .returning()
        .get();

      if (!updated) {
        throw new Error(`Cannot link re-weigh: ticket ${originalTicketId} not found`);
      }
      events.emitChanged(updated);
    },

    appendAuditLog(ticketId, actor, action, payload) {
      db.insert(ticketAuditLog)
        .values({
          ticketId,
          actor,
          action,
          payload: payload !== undefined ? JSON.stringify(payload) : null,
          createdAt: new Date(),
        })
        .run();
    },

    recordRawEvent(source, rawPayload, linkedTicketId) {
      db.insert(rawEvents)
        .values({
          source,
          rawPayload: JSON.stringify(rawPayload),
          receivedAt: new Date(),
          linkedTicketId: linkedTicketId ?? null,
        })
        .run();
    },

    transaction(fn) {
      return db.transaction(() => fn());
    },
  };
}
