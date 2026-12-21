import fs from 'node:fs/promises';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifySession from '@fastify/session';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { normalizePlate } from '../domain/plate.js';
import type { DriverSignalAdapter } from '../driver-signal/types.js';
import type { PrintClient } from '../printing/print-client.js';
import type { PrintService } from '../printing/print-service.js';
import type { ScaleClient } from '../scale/types.js';
import type { SystemConfigRepository } from '../system-config/repository.js';
import type { TicketRepository } from '../tickets/repository.js';
import type { TicketEvents } from '../tickets/ticket-events.js';
import type { WeighingEvents } from '../camera/weighing-events.js';
import type { TruckRepository } from '../trucks/repository.js';
import type { AdminUser, UserRepository } from '../users/repository.js';
import { createAdminAuthService } from './auth-service.js';
import { getHardwareStatus } from './hardware-status.js';
import {
  assignConjuntoBodySchema,
  changePasswordBodySchema,
  createConjuntoBodySchema,
  createTicketBodySchema,
  createTruckBodySchema,
  createUserBodySchema,
  editEntryBodySchema,
  editExitBodySchema,
  editPlateBodySchema,
  editTruckPlateBodySchema,
  listTicketsQuerySchema,
  listTimelineQuerySchema,
  listUnresolvedEventsQuerySchema,
  loginBodySchema,
  reprintBodySchema,
  resetPasswordBodySchema,
  ticketIdParamsSchema,
  ticketImageParamsSchema,
  ticketImageQuerySchema,
  truckConjuntoIdParamsSchema,
  truckIdParamsSchema,
  updateSirenConfigBodySchema,
  updateUserBodySchema,
  userIdParamsSchema,
  type AssignConjuntoBody,
  type ChangePasswordBody,
  type CreateConjuntoBody,
  type CreateTicketBody,
  type CreateTruckBody,
  type CreateUserBody,
  type EditEntryBody,
  type EditExitBody,
  type EditPlateBody,
  type EditTruckPlateBody,
  type ListTicketsQuery,
  type ListTimelineQuery,
  type ListUnresolvedEventsQuery,
  type LoginBody,
  type ReprintBody,
  type ResetPasswordBody,
  type TicketIdParams,
  type TicketImageParams,
  type TicketImageQuery,
  type TruckConjuntoIdParams,
  type TruckIdParams,
  type UpdateSirenConfigBody,
  type UpdateUserBody,
  type UserIdParams,
} from './schemas.js';
import {
  serializeAuditLogEntry,
  serializeConjunto,
  serializeCurrentUser,
  serializeRawEvent,
  serializeTicket,
  serializeTimelineEntry,
  serializeTruck,
  serializeTruckAuditLogEntry,
  serializeUser,
} from './serialize.js';
import './session.js';

export interface AdminRoutesOptions {
  repo: TicketRepository;
  truckRepo: TruckRepository;
  userRepo: UserRepository;
  systemConfigRepo: SystemConfigRepository;
  printService: PrintService;
  scaleClient: ScaleClient;
  driverSignalAdapter: DriverSignalAdapter;
  printClient: PrintClient;
  /** Must be at least 32 characters (enforced by `admin/config.ts`'s `loadAdminConfig`). */
  sessionSecret: string;
  ticketEvents: TicketEvents;
  weighingEvents: WeighingEvents;
  /** Base folder camera images are saved under — see `camera/image-storage.ts`. Used to serve a ticket's license-plate photo and to guard against serving a path outside it. */
  imagesDir: string;
}

/** How often the SSE ticket stream writes a comment-only keepalive line, so idle LAN connections/proxies don't time it out. */
const STREAM_HEARTBEAT_MS = 25_000;

const AUDIT_ACTIONS = {
  TICKET_CREATED: 'ticket_created_by_admin',
  ENTRY_EDITED: 'entry_edited',
  EXIT_EDITED: 'exit_edited',
  // Distinct from TRUCK_AUDIT_ACTIONS.PLATE_EDITED below — that one is the
  // internal-truck-registry plate edit, a different table/feature.
  TICKET_PLATE_EDITED: 'ticket_plate_edited',
  REPRINT_REQUESTED: 'reprint_requested',
} as const;

/**
 * Response bodies for user/auth business errors — machine-readable codes,
 * not prose, because the Admin UI maps each one to a translated message.
 */
const USER_ERRORS = {
  PASSWORD_CHANGE_REQUIRED: 'password_change_required',
  ADMIN_REQUIRED: 'admin_required',
  WRONG_CURRENT_PASSWORD: 'wrong_current_password',
  SAME_PASSWORD: 'same_password',
  USERNAME_TAKEN: 'username_taken',
  CANNOT_CHANGE_OWN_ROLE: 'cannot_change_own_role',
  CANNOT_RESET_OWN_PASSWORD: 'cannot_reset_own_password',
  CANNOT_DEACTIVATE_SELF: 'cannot_deactivate_self',
  LAST_ACTIVE_ADMIN: 'last_active_admin',
} as const;

const TRUCK_AUDIT_ACTIONS = {
  TRUCK_CREATED: 'truck_created',
  PLATE_EDITED: 'plate_edited',
  CONJUNTO_ASSIGNED: 'conjunto_assigned',
  CONJUNTO_ACTIVATED: 'conjunto_activated',
} as const;

/**
 * `/timeline`'s default date window when neither `from`/`to` nor `plate`
 * narrow the query — see docs/plans/2026-11-26-unified-event-timeline-plan.md.
 * Local server time, same as every other entry/exit timestamp in this
 * system.
 */
function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}
function endOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

/**
 * Admin API for the Admin UI (master plan §3.4, §9 Phase 6, §11). Mounted
 * under `/api/admin`; the exact contract mirrors
 * `apps/admin-ui/src/api/types.ts` field-for-field. Session/cookie plugins
 * are registered only inside this encapsulated context, so the camera
 * webhook and print-bridge routes stay untouched by them.
 */
export function registerAdminRoutes(app: FastifyInstance, options: AdminRoutesOptions): void {
  app.register(
    async (instance) => {
      await instance.register(fastifyCookie);
      await instance.register(fastifySession, {
        secret: options.sessionSecret,
        // Plain HTTP on a closed LAN (master plan §3.4/§7) — no TLS to require `secure` cookies for.
        cookie: { secure: false, httpOnly: true, sameSite: 'lax' },
      });

      const authService = createAdminAuthService(options.userRepo);
      instance.decorateRequest('adminUser', null);

      /**
       * Re-reads the session's user on every request instead of trusting
       * anything cached in the session, so deactivating a user or changing
       * their profile takes effect on their very next request. A session
       * whose user is gone or inactive is destroyed.
       */
      async function loadSessionUser(request: FastifyRequest): Promise<AdminUser | null> {
        const userId = request.session.adminUserId;
        if (userId === undefined) return null;
        const user = options.userRepo.findUserById(userId);
        if (!user || !user.active) {
          await request.session.destroy();
          return null;
        }
        return user;
      }

      async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        const user = await loadSessionUser(request);
        if (!user) {
          reply.code(401).send('Not authenticated');
          return;
        }
        // Enforced here, not just by the UI redirect: until an admin-set
        // password is replaced, only /auth/me, /auth/logout and
        // /auth/change-password (none of which use this preHandler) work.
        if (user.mustChangePassword) {
          reply.code(403).send(USER_ERRORS.PASSWORD_CHANGE_REQUIRED);
          return;
        }
        request.adminUser = user;
      }

      async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        await requireAuth(request, reply);
        if (reply.sent) return;
        if (request.adminUser!.role !== 'admin') {
          reply.code(403).send(USER_ERRORS.ADMIN_REQUIRED);
        }
      }

      // --- Auth ---

      instance.post<{ Body: LoginBody }>(
        '/auth/login',
        { schema: { body: loginBodySchema } },
        async (request, reply) => {
          const user = authService.verifyCredentials(request.body.username, request.body.password);
          if (!user) {
            reply.code(401).send('Invalid credentials');
            return;
          }
          request.session.adminUserId = user.id;
          reply.send(serializeCurrentUser(user));
        },
      );

      instance.post('/auth/logout', async (request, reply) => {
        await request.session.destroy();
        reply.code(204).send();
      });

      instance.get('/auth/me', async (request, reply) => {
        const user = await loadSessionUser(request);
        if (!user) {
          reply.code(401).send('Not authenticated');
          return;
        }
        reply.send(serializeCurrentUser(user));
      });

      instance.post<{ Body: ChangePasswordBody }>(
        '/auth/change-password',
        { schema: { body: changePasswordBodySchema } },
        async (request, reply) => {
          const user = await loadSessionUser(request);
          if (!user) {
            reply.code(401).send('Not authenticated');
            return;
          }
          const { currentPassword, newPassword } = request.body;
          if (!authService.verifyPassword(user, currentPassword)) {
            reply.code(400).send(USER_ERRORS.WRONG_CURRENT_PASSWORD);
            return;
          }
          if (newPassword === currentPassword) {
            reply.code(400).send(USER_ERRORS.SAME_PASSWORD);
            return;
          }
          const updated = options.userRepo.setPassword(
            user.id,
            authService.hashPassword(newPassword),
            false,
          );
          reply.send(serializeCurrentUser(updated));
        },
      );

      // --- Tickets ---

      instance.get<{ Querystring: ListTicketsQuery }>(
        '/tickets',
        { schema: { querystring: listTicketsQuerySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const { status, search, from, to, page, pageSize } = request.query;
          const result = options.repo.listTickets({
            status,
            search,
            from: from ? new Date(from) : undefined,
            to: to ? new Date(to) : undefined,
            page,
            pageSize,
          });
          reply.send({
            items: result.items.map((item) => ({
              ...serializeTicket(item),
              suspectWeight: item.suspectWeight,
              closedByDeduction: item.closedByDeduction,
              closedViaTareByDeduction: item.closedViaTareByDeduction,
            })),
            total: result.total,
            page: result.page,
            pageSize: result.pageSize,
          });
        },
      );

      instance.get<{ Params: TicketIdParams }>(
        '/tickets/:id',
        { schema: { params: ticketIdParamsSchema }, preHandler: requireAuth },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const ticket = options.repo.findById(ticketId);
          if (!ticket) {
            reply.code(404).send('Ticket not found');
            return;
          }
          const auditLog = options.repo.findAuditLogByTicketId(ticketId);
          reply.send({ ticket: serializeTicket(ticket), auditLog: auditLog.map(serializeAuditLogEntry) });
        },
      );

      // Serves one of the camera images (see camera/image-storage.ts)
      // saved for this ticket's entry or exit leg, if any — the
      // license-plate photo by default, or the feature photo via
      // `?type=feature`. 404 covers every "nothing to show" case alike (no
      // ticket, no linked camera event for that leg, no image saved for
      // it, or the file missing on disk) — the Admin UI just hides the
      // <img> on a failed load, so the exact reason doesn't need its own
      // response shape.
      instance.get<{ Params: TicketImageParams; Querystring: TicketImageQuery }>(
        '/tickets/:id/images/:leg',
        {
          schema: { params: ticketImageParamsSchema, querystring: ticketImageQuerySchema },
          preHandler: requireAuth,
        },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const source = request.params.leg === 'entry' ? 'camera_entrance' : 'camera_exit';
          const rawEvent = options.repo.findRawEventsByTicketId(ticketId).find((e) => e.source === source);
          const imagePaths = rawEvent ? (JSON.parse(rawEvent.rawPayload) as { imagePaths?: Record<string, string> }).imagePaths : null;
          const imageKey = request.query.type === 'feature' ? 'featurePicture' : 'licensePlatePicture';
          const imagePath = imagePaths?.[imageKey];
          if (!imagePath) {
            reply.code(404).send();
            return;
          }

          // Defense in depth: the path is always one this server itself
          // wrote (never user input), but confirm it's still inside
          // imagesDir before reading it from disk.
          const resolvedImagesDir = path.resolve(options.imagesDir);
          const resolvedImagePath = path.resolve(imagePath);
          if (
            resolvedImagePath !== resolvedImagesDir &&
            !resolvedImagePath.startsWith(resolvedImagesDir + path.sep)
          ) {
            reply.code(404).send();
            return;
          }

          try {
            const bytes = await fs.readFile(resolvedImagePath);
            reply.header('Content-Type', 'image/jpeg').send(bytes);
          } catch {
            reply.code(404).send();
          }
        },
      );

      instance.post<{ Body: CreateTicketBody }>(
        '/tickets',
        { schema: { body: createTicketBodySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const { plate, entryAt, entryWeightKg, reason } = request.body;
          const actor = request.adminUser!.username;

          const ticket = options.repo.transaction(() => {
            const created = options.repo.create({
              plate,
              entryAt: new Date(entryAt),
              entryWeightKg,
              entryCameraId: null,
              entryCaptureFailed: false,
              createdByAdmin: true,
            });
            options.repo.appendAuditLog(created.id, actor, AUDIT_ACTIONS.TICKET_CREATED, {
              reason,
              plate,
              entryAt,
              entryWeightKg,
            });
            return created;
          });

          reply.code(201).send({ ticket: serializeTicket(ticket) });
        },
      );

      instance.patch<{ Params: TicketIdParams; Body: EditEntryBody }>(
        '/tickets/:id/entry',
        { schema: { params: ticketIdParamsSchema, body: editEntryBodySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const existing = options.repo.findById(ticketId);
          if (!existing) {
            reply.code(404).send('Ticket not found');
            return;
          }
          if (existing.status !== 'OPEN') {
            reply.code(409).send('Ticket is not OPEN');
            return;
          }

          const { entryAt, entryWeightKg, cameraId, reason } = request.body;
          const actor = request.adminUser!.username;

          const updated = options.repo.transaction(() => {
            const result = options.repo.updateEntry(ticketId, {
              entryAt: new Date(entryAt),
              entryWeightKg,
              entryCameraId: cameraId ?? existing.entryCameraId,
              entryCaptureFailed: false,
            });
            options.repo.appendAuditLog(ticketId, actor, AUDIT_ACTIONS.ENTRY_EDITED, {
              reason,
              before: { entryAt: existing.entryAt, entryWeightKg: existing.entryWeightKg },
              after: { entryAt, entryWeightKg },
            });
            return result;
          });

          reply.send({ ticket: serializeTicket(updated) });
        },
      );

      instance.patch<{ Params: TicketIdParams; Body: EditExitBody }>(
        '/tickets/:id/exit',
        { schema: { params: ticketIdParamsSchema, body: editExitBodySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const existing = options.repo.findById(ticketId);
          if (!existing) {
            reply.code(404).send('Ticket not found');
            return;
          }
          // ANOMALY tickets are missing entry data, not exit data — the documented
          // correction path is creating a new ticket (Admin UI's "unresolved events"
          // view pre-fills POST /tickets from one), not editing this ticket's exit.
          if (existing.status === 'ANOMALY') {
            reply.code(409).send('Cannot edit exit data on an ANOMALY ticket; create a new ticket instead');
            return;
          }

          const { exitAt, exitWeightKg, cameraId, reason } = request.body;
          const actor = request.adminUser!.username;
          const exitInput = {
            exitAt: new Date(exitAt),
            exitWeightKg,
            exitCameraId: cameraId ?? existing.exitCameraId,
            exitCaptureFailed: false,
          };

          const updated = options.repo.transaction(() => {
            const result =
              existing.status === 'OPEN'
                ? options.repo.close(ticketId, exitInput)
                : options.repo.correctExit(ticketId, exitInput);
            options.repo.appendAuditLog(ticketId, actor, AUDIT_ACTIONS.EXIT_EDITED, {
              reason,
              before: { exitAt: existing.exitAt, exitWeightKg: existing.exitWeightKg },
              after: { exitAt, exitWeightKg },
            });
            return result;
          });

          // No-op if already printed (e.g. the correction-on-a-CLOSED-ticket path) —
          // single-print guarantee from master plan §5, enforced by printIfNeeded itself.
          await options.printService.printIfNeeded(updated);

          reply.send({ ticket: serializeTicket(options.repo.findById(ticketId)!) });
        },
      );

      // Plate edit (docs/plans/2026-12-09-ticket-plate-edit-plan.md) — a
      // dedicated endpoint, deliberately not folded into the entry/exit
      // edit endpoints above: those have status rules (OPEN-only,
      // ANOMALY-blocked respectively) that would have made plate editing
      // unreachable on most real tickets. No status restriction here —
      // plate is editable on OPEN, CLOSED, and ANOMALY tickets alike.
      instance.patch<{ Params: TicketIdParams; Body: EditPlateBody }>(
        '/tickets/:id/plate',
        { schema: { params: ticketIdParamsSchema, body: editPlateBodySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const existing = options.repo.findById(ticketId);
          if (!existing) {
            reply.code(404).send('Ticket not found');
            return;
          }

          const { plate, reason } = request.body;
          const actor = request.adminUser!.username;

          const updated = options.repo.transaction(() => {
            const result = options.repo.updatePlate(ticketId, plate);
            options.repo.appendAuditLog(ticketId, actor, AUDIT_ACTIONS.TICKET_PLATE_EDITED, {
              reason,
              before: { plate: existing.plate },
              after: { plate },
            });
            return result;
          });

          reply.send({ ticket: serializeTicket(updated) });
        },
      );

      instance.post<{ Params: TicketIdParams; Body: ReprintBody }>(
        '/tickets/:id/reprint',
        { schema: { params: ticketIdParamsSchema, body: reprintBodySchema }, preHandler: requireAuth },
        async (request, reply) => {
          const ticketId = Number(request.params.id);
          const existing = options.repo.findById(ticketId);
          if (!existing) {
            reply.code(404).send('Ticket not found');
            return;
          }
          if (existing.status !== 'CLOSED') {
            reply.code(409).send('Ticket is not CLOSED');
            return;
          }

          if (request.body.reason) {
            options.repo.appendAuditLog(ticketId, request.adminUser!.username, AUDIT_ACTIONS.REPRINT_REQUESTED, {
              reason: request.body.reason,
            });
          }

          const result = await options.printService.reprint(ticketId);
          if (!result.success) {
            reply.code(502).send(result.error ?? 'Print failed');
            return;
          }

          reply.code(202).send({ ticket: serializeTicket(options.repo.findById(ticketId)!) });
        },
      );

      // --- Ticket stream (SSE) ---

      // Pushes a `ticket-changed` event (no payload — just a "something
      // changed, refetch" signal) whenever any ticket is created or
      // updated, so the Admin UI's listings can stay live without polling.
      // Uses `reply.hijack()` because this handler owns the raw response
      // for the life of the connection instead of calling `reply.send()`.
      instance.get('/tickets/stream', { preHandler: requireAuth }, (request, reply) => {
        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        reply.raw.write(':ok\n\n');

        const sendChanged = () => {
          reply.raw.write('event: ticket-changed\ndata: {}\n\n');
        };
        options.ticketEvents.onChanged(sendChanged);

        // Narrates each reading live for the Operação screen's weighing
        // panel — see docs/plans/2026-11-05-operator-live-weighing-panel.md.
        // Unlike `ticket-changed` above, these two carry an actual payload.
        const sendPlateReceived = (event: Parameters<typeof options.weighingEvents.emitPlateReceived>[0]) => {
          reply.raw.write(`event: weighing-plate-received\ndata: ${JSON.stringify(event)}\n\n`);
        };
        options.weighingEvents.onPlateReceived(sendPlateReceived);

        const sendWeighingResult = (event: Parameters<typeof options.weighingEvents.emitWeighingResult>[0]) => {
          const payload = { ...event, ticket: event.ticket ? serializeTicket(event.ticket) : undefined };
          reply.raw.write(`event: weighing-result\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        options.weighingEvents.onWeighingResult(sendWeighingResult);

        const heartbeat = setInterval(() => {
          reply.raw.write(':ping\n\n');
        }, STREAM_HEARTBEAT_MS);

        request.raw.on('close', () => {
          clearInterval(heartbeat);
          options.ticketEvents.offChanged(sendChanged);
          options.weighingEvents.offPlateReceived(sendPlateReceived);
          options.weighingEvents.offWeighingResult(sendWeighingResult);
          reply.raw.end();
        });
      });

      // --- Unresolved events ---

      instance.get<{ Querystring: ListUnresolvedEventsQuery }>(
        '/unresolved-events',
        { schema: { querystring: listUnresolvedEventsQuerySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const result = options.repo.listUnresolvedEvents(request.query);
          reply.send({
            items: result.items.map(serializeRawEvent),
            total: result.total,
            page: result.page,
            pageSize: result.pageSize,
          });
        },
      );

      // --- Timeline (docs/plans/2026-11-26-unified-event-timeline-plan.md) ---

      instance.get<{ Querystring: ListTimelineQuery }>(
        '/timeline',
        { schema: { querystring: listTimelineQuerySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const { plate, from, to, page, pageSize } = request.query;
          // Default to "today" only when nothing else narrows the query —
          // an explicit plate search is left unbounded by date, and an
          // explicit from/to is used exactly as given (not padded to a
          // full day on the other side).
          const noBoundsGiven = !from && !to;
          const now = new Date();
          const defaultFrom = noBoundsGiven && !plate ? startOfDay(now) : undefined;
          const defaultTo = noBoundsGiven && !plate ? endOfDay(now) : undefined;

          const result = options.repo.listTimelineEvents({
            plate,
            from: from ? new Date(from) : defaultFrom,
            to: to ? new Date(to) : defaultTo,
            page,
            pageSize,
          });
          reply.send({
            items: result.items.map(serializeTimelineEntry),
            total: result.total,
            page: result.page,
            pageSize: result.pageSize,
          });
        },
      );

      // --- Internal trucks / conjuntos (master plan §11) ---
      // A conjunto is a shared rig/trailer type (many trucks can use the
      // same one); the tare belongs to the (truck, conjunto) assignment,
      // not the conjunto itself — confirmed against the real paper
      // registry the company uses today.

      instance.get('/conjuntos', { preHandler: requireAdmin }, async (_request, reply) => {
        reply.send(options.truckRepo.listConjuntos().map(serializeConjunto));
      });

      instance.get('/trucks', { preHandler: requireAdmin }, async (_request, reply) => {
        const trucks = options.truckRepo.listTrucks();
        reply.send(trucks.map((truck) => serializeTruck(truck, options.truckRepo.listTruckConjuntos(truck.id))));
      });

      instance.get<{ Params: TruckIdParams }>(
        '/trucks/:id',
        { schema: { params: truckIdParamsSchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const truckId = Number(request.params.id);
          const truck = options.truckRepo.findTruckById(truckId);
          if (!truck) {
            reply.code(404).send('Truck not found');
            return;
          }
          reply.send({
            truck: serializeTruck(truck, options.truckRepo.listTruckConjuntos(truckId)),
            auditLog: options.truckRepo.findAuditLogByTruckId(truckId).map(serializeTruckAuditLogEntry),
          });
        },
      );

      instance.post<{ Body: CreateTruckBody }>(
        '/trucks',
        { schema: { body: createTruckBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const { label } = request.body;
          // Must match how camera reads are normalized, or findActiveTareByPlate never hits.
          const plate = normalizePlate(request.body.plate);
          if (!plate) {
            reply.code(400).send('Plate is empty after normalization');
            return;
          }
          if (options.truckRepo.findTruckByPlate(plate)) {
            reply.code(409).send('Another truck already uses this plate');
            return;
          }
          const actor = request.adminUser!.username;

          const truck = options.truckRepo.transaction(() => {
            const created = options.truckRepo.createTruck({ plate, label });
            options.truckRepo.appendAuditLog(created.id, actor, TRUCK_AUDIT_ACTIONS.TRUCK_CREATED, {
              plate,
              label,
            });
            return created;
          });

          reply.code(201).send({ truck: serializeTruck(truck, []) });
        },
      );

      instance.patch<{ Params: TruckIdParams; Body: EditTruckPlateBody }>(
        '/trucks/:id/plate',
        { schema: { params: truckIdParamsSchema, body: editTruckPlateBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const truckId = Number(request.params.id);
          const existing = options.truckRepo.findTruckById(truckId);
          if (!existing) {
            reply.code(404).send('Truck not found');
            return;
          }

          const { reason } = request.body;
          // Must match how camera reads are normalized, or findActiveTareByPlate never hits.
          const plate = normalizePlate(request.body.plate);
          if (!plate) {
            reply.code(400).send('Plate is empty after normalization');
            return;
          }
          const duplicate = options.truckRepo.findTruckByPlate(plate);
          if (duplicate && duplicate.id !== truckId) {
            reply.code(409).send('Another truck already uses this plate');
            return;
          }

          const actor = request.adminUser!.username;
          const truck = options.truckRepo.transaction(() => {
            const updated = options.truckRepo.updateTruckPlate(truckId, plate);
            options.truckRepo.appendAuditLog(truckId, actor, TRUCK_AUDIT_ACTIONS.PLATE_EDITED, {
              reason,
              before: { plate: existing.plate },
              after: { plate },
            });
            return updated;
          });

          reply.send({ truck: serializeTruck(truck, options.truckRepo.listTruckConjuntos(truckId)) });
        },
      );

      instance.post<{ Body: CreateConjuntoBody }>(
        '/conjuntos',
        { schema: { body: createConjuntoBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const existing = options.truckRepo.findConjuntoByName(request.body.name);
          if (existing) {
            reply.code(409).send('A conjunto with this name already exists');
            return;
          }
          const conjunto = options.truckRepo.createConjunto({ name: request.body.name });
          reply.code(201).send({ conjunto: serializeConjunto(conjunto) });
        },
      );

      instance.post<{ Params: TruckIdParams; Body: AssignConjuntoBody }>(
        '/trucks/:id/conjuntos',
        { schema: { params: truckIdParamsSchema, body: assignConjuntoBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const truckId = Number(request.params.id);
          const truck = options.truckRepo.findTruckById(truckId);
          if (!truck) {
            reply.code(404).send('Truck not found');
            return;
          }

          const { conjuntoId, conjuntoName, tareWeightKg } = request.body;
          if (!conjuntoId && !conjuntoName) {
            reply.code(400).send('Either conjuntoId or conjuntoName is required');
            return;
          }
          const actor = request.adminUser!.username;

          options.truckRepo.transaction(() => {
            const conjunto = conjuntoId
              ? options.truckRepo.findConjuntoById(conjuntoId)
              : (options.truckRepo.findConjuntoByName(conjuntoName!) ??
                options.truckRepo.createConjunto({ name: conjuntoName! }));
            if (!conjunto) {
              throw new Error(`Conjunto ${conjuntoId} not found`);
            }

            const assignment = options.truckRepo.assignConjuntoToTruck({
              truckId,
              conjuntoId: conjunto.id,
              tareWeightKg,
            });
            options.truckRepo.appendAuditLog(truckId, actor, TRUCK_AUDIT_ACTIONS.CONJUNTO_ASSIGNED, {
              truckConjuntoId: assignment.id,
              conjuntoName: conjunto.name,
              tareWeightKg,
            });
          });

          reply.code(201).send({ truck: serializeTruck(truck, options.truckRepo.listTruckConjuntos(truckId)) });
        },
      );

      instance.post<{ Params: TruckConjuntoIdParams }>(
        '/truck-conjuntos/:id/activate',
        { schema: { params: truckConjuntoIdParamsSchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const truckConjuntoId = Number(request.params.id);
          const existing = options.truckRepo.findTruckConjuntoById(truckConjuntoId);
          if (!existing) {
            reply.code(404).send('Truck conjunto assignment not found');
            return;
          }

          const actor = request.adminUser!.username;
          const truckId = existing.truckId;

          options.truckRepo.transaction(() => {
            options.truckRepo.activateTruckConjunto(truckConjuntoId);
            options.truckRepo.appendAuditLog(truckId, actor, TRUCK_AUDIT_ACTIONS.CONJUNTO_ACTIVATED, {
              truckConjuntoId,
              tareWeightKg: existing.tareWeightKg,
            });
          });

          const truck = options.truckRepo.findTruckById(truckId)!;
          reply.send({ truck: serializeTruck(truck, options.truckRepo.listTruckConjuntos(truckId)) });
        },
      );

      // --- Hardware status ---

      instance.get('/status', { preHandler: requireAdmin }, async (_request, reply) => {
        const status = await getHardwareStatus({
          repo: options.repo,
          scaleClient: options.scaleClient,
          driverSignalAdapter: options.driverSignalAdapter,
          printClient: options.printClient,
        });
        reply.send(status);
      });

      // --- System config (docs/plans/2026-12-01-siren-enable-config-plan.md) ---

      instance.get('/config', { preHandler: requireAdmin }, async (_request, reply) => {
        reply.send(options.systemConfigRepo.getSirenConfig());
      });

      instance.patch<{ Body: UpdateSirenConfigBody }>(
        '/config',
        { schema: { body: updateSirenConfigBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          reply.send(options.systemConfigRepo.updateSirenConfig(request.body));
        },
      );

      // --- Users (docs/plans/2026-11-09-user-management-plan.md) ---
      // Users are deactivated, never deleted, and `username` never changes
      // after creation — it's the `actor` already written to audit logs.

      /** True if applying this change to `target` would leave no active admin at all. */
      function wouldLeaveNoActiveAdmin(target: AdminUser): boolean {
        return (
          target.role === 'admin' && target.active && options.userRepo.countActiveAdmins() <= 1
        );
      }

      instance.get('/users', { preHandler: requireAdmin }, async (_request, reply) => {
        reply.send(options.userRepo.listUsers().map(serializeUser));
      });

      instance.post<{ Body: CreateUserBody }>(
        '/users',
        { schema: { body: createUserBodySchema }, preHandler: requireAdmin },
        async (request, reply) => {
          const { username, role, password } = request.body;
          const name = request.body.name.trim();
          if (!name) {
            reply.code(400).send('Name is empty');
            return;
          }
          if (options.userRepo.findUserByUsername(username)) {
            reply.code(409).send(USER_ERRORS.USERNAME_TAKEN);
            return;
          }
          const user = options.userRepo.createUser({
            username,
            name,
            role,
            passwordHash: authService.hashPassword(password),
            mustChangePassword: true,
          });
          reply.code(201).send({ user: serializeUser(user) });
        },
      );

      instance.patch<{ Params: UserIdParams; Body: UpdateUserBody }>(
        '/users/:id',
        {
          schema: { params: userIdParamsSchema, body: updateUserBodySchema },
          preHandler: requireAdmin,
        },
        async (request, reply) => {
          const userId = Number(request.params.id);
          const existing = options.userRepo.findUserById(userId);
          if (!existing) {
            reply.code(404).send('User not found');
            return;
          }
          const { role } = request.body;
          const name = request.body.name.trim();
          if (!name) {
            reply.code(400).send('Name is empty');
            return;
          }
          if (role !== existing.role) {
            if (userId === request.adminUser!.id) {
              reply.code(400).send(USER_ERRORS.CANNOT_CHANGE_OWN_ROLE);
              return;
            }
            if (wouldLeaveNoActiveAdmin(existing)) {
              reply.code(409).send(USER_ERRORS.LAST_ACTIVE_ADMIN);
              return;
            }
          }
          const user = options.userRepo.updateUser(userId, { name, role });
          reply.send({ user: serializeUser(user) });
        },
      );

      instance.post<{ Params: UserIdParams; Body: ResetPasswordBody }>(
        '/users/:id/reset-password',
        {
          schema: { params: userIdParamsSchema, body: resetPasswordBodySchema },
          preHandler: requireAdmin,
        },
        async (request, reply) => {
          const userId = Number(request.params.id);
          if (!options.userRepo.findUserById(userId)) {
            reply.code(404).send('User not found');
            return;
          }
          // An admin changes their own password via /auth/change-password,
          // which also checks the current one.
          if (userId === request.adminUser!.id) {
            reply.code(400).send(USER_ERRORS.CANNOT_RESET_OWN_PASSWORD);
            return;
          }
          const user = options.userRepo.setPassword(
            userId,
            authService.hashPassword(request.body.password),
            true,
          );
          reply.send({ user: serializeUser(user) });
        },
      );

      for (const action of ['activate', 'deactivate'] as const) {
        instance.post<{ Params: UserIdParams }>(
          `/users/:id/${action}`,
          { schema: { params: userIdParamsSchema }, preHandler: requireAdmin },
          async (request, reply) => {
            const userId = Number(request.params.id);
            const existing = options.userRepo.findUserById(userId);
            if (!existing) {
              reply.code(404).send('User not found');
              return;
            }
            if (action === 'deactivate') {
              if (userId === request.adminUser!.id) {
                reply.code(400).send(USER_ERRORS.CANNOT_DEACTIVATE_SELF);
                return;
              }
              if (wouldLeaveNoActiveAdmin(existing)) {
                reply.code(409).send(USER_ERRORS.LAST_ACTIVE_ADMIN);
                return;
              }
            }
            // Takes effect on the user's open sessions immediately: `requireAuth`
            // re-reads the user on every request and rejects inactive ones.
            const user = options.userRepo.setActive(userId, action === 'activate');
            reply.send({ user: serializeUser(user) });
          },
        );
      }
    },
    { prefix: '/api/admin' },
  );
}
