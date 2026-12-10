/**
 * Admin REST API contract this app is built against. The real routes are
 * implemented server-side in `apps/core-service` (a parallel, not-yet-merged
 * effort) — see `docs/plans/2026-10-10-phase6-admin-ui-frontend-plan.md` for
 * the full contract write-up. Field names deliberately mirror
 * `apps/core-service/src/db/schema.ts` so wiring up the real backend later
 * is a rename-free integration.
 */

export const TICKET_STATUSES = ['OPEN', 'CLOSED', 'ANOMALY'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const RAW_EVENT_SOURCES = ['camera_entrance', 'camera_exit', 'scale', 'plate_normalization'] as const;
export type RawEventSource = (typeof RAW_EVENT_SOURCES)[number];

export interface Ticket {
  id: number;
  ticketNumber: number;
  plate: string;
  status: TicketStatus;

  entryAt: string | null;
  entryWeightKg: number | null;
  entryCameraId: string | null;
  entryCaptureFailed: boolean;

  exitAt: string | null;
  exitWeightKg: number | null;
  exitCameraId: string | null;
  exitCaptureFailed: boolean;

  netWeightKg: number | null;
  printedAt: string | null;
  createdByAdmin: boolean;
  notes: string | null;

  /** Set when this ticket is a re-weigh correction — points at the original CLOSED ticket whose entry it reused. See master plan §5/§11 "Exit re-weigh". */
  reweighOfTicketId: number | null;
  /** Set on the original ticket once a re-weigh ticket supersedes it — the inverse of `reweighOfTicketId`. */
  reweighedByTicketId: number | null;

  createdAt: string;
  updatedAt: string;

  /**
   * True when a scale read on this ticket only resolved after a retry —
   * worth a human glance, not a confirmed error. Only present on tickets
   * returned by `listTickets` (see
   * docs/plans/2026-10-31-scale-weight-attribution-fix-plan.md).
   */
  suspectWeight?: boolean;

  /**
   * True when this ticket was closed by the plate-misread deduction match
   * instead of a normal exit — see
   * docs/plans/2026-11-18-plate-misread-deduction-plan.md. Only present on
   * tickets returned by `listTickets`, same as `suspectWeight`.
   */
  closedByDeduction?: boolean;

  /**
   * True when this ticket's entry or exit leg was resolved via an
   * internal truck's tare by plate-misread deduction, not an exact plate
   * match — see docs/plans/2026-11-23-internal-truck-plate-deduction-plan.md.
   * Only present on tickets returned by `listTickets`, same as
   * `closedByDeduction`.
   */
  closedViaTareByDeduction?: boolean;
}

export interface AuditLogEntry {
  id: number;
  ticketId: number;
  actor: string;
  action: string;
  payload: unknown;
  createdAt: string;
}

export interface RawEvent {
  id: number;
  source: RawEventSource;
  rawPayload: unknown;
  receivedAt: string;
  linkedTicketId: number | null;
}

/**
 * One row of the unified entrance/exit timeline (see
 * docs/plans/2026-11-26-unified-event-timeline-plan.md). `id` is composite
 * (`"raw-123"`/`"audit-456"`) — raw-event and audit-log ids aren't unique
 * across the two source tables they come from.
 */
export interface TimelineEntry {
  id: string;
  kind: 'raw_event' | 'audit_log';
  timestamp: string;
  plate: string | null;
  ticketId: number | null;
  source?: RawEventSource;
  discarded?: string;
  action?: string;
  actor?: string;
  payload: unknown;
}

export interface TimelineQuery {
  plate?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TicketListQuery {
  status?: TicketStatus;
  search?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface TicketDetail {
  ticket: Ticket;
  auditLog: AuditLogEntry[];
}

export interface CreateTicketPayload {
  plate: string;
  entryAt: string;
  entryWeightKg: number;
  reason: string;
}

export interface EditEntryPayload {
  entryAt: string;
  entryWeightKg: number;
  cameraId?: string;
  reason: string;
}

export interface EditExitPayload {
  exitAt: string;
  exitWeightKg: number;
  cameraId?: string;
  reason: string;
}

export interface EditPlatePayload {
  plate: string;
  reason: string;
}

export interface ReprintPayload {
  reason?: string;
}

export interface HardwareComponentStatus {
  reachable: boolean;
  lastSeenAt: string | null;
}

export interface HardwareStatus {
  cameraEntrance: HardwareComponentStatus;
  cameraExit: HardwareComponentStatus;
  scale: HardwareComponentStatus;
  printBridge: HardwareComponentStatus;
  relay: HardwareComponentStatus;
}

/**
 * Siren (driver-signal) on/off switches — docs/plans/2026-12-01-siren-enable-config-plan.md.
 * Defaults to both `false` server-side when never set.
 */
export interface SirenConfig {
  sirenInEnabled: boolean;
  sirenOutEnabled: boolean;
}

export type UpdateSirenConfigPayload = Partial<SirenConfig>;

/**
 * Admin UI users (docs/plans/2026-11-09-user-management-plan.md). An
 * `operator` can only use the Operação screen; everything else is
 * `admin`-only, enforced server-side too.
 */
export const USER_ROLES = ['admin', 'operator'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Mirrors `MIN_PASSWORD_LENGTH` in `apps/core-service/src/admin/auth-service.ts`. */
export const MIN_PASSWORD_LENGTH = 6;

export interface CurrentUser {
  id: number;
  username: string;
  name: string;
  role: UserRole;
  /** True right after an admin set this user's password — every screen redirects to the change-password page until it's done. */
  mustChangePassword: boolean;
}

export interface User extends CurrentUser {
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserPayload {
  username: string;
  name: string;
  role: UserRole;
  password: string;
}

export interface UpdateUserPayload {
  name: string;
  role: UserRole;
}

export interface ResetPasswordPayload {
  password: string;
}

export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
}

/**
 * Internal trucks / conjuntos (master plan §11): a company-owned truck with
 * a pre-registered tare. A camera read for a registered plate closes a
 * ticket from a single event, using the active conjunto assignment's tare
 * for the leg that didn't fire.
 *
 * A conjunto is a shared rig/trailer type (e.g. "Vanderleia", "Bitrem
 * Bicaçamba") — the same conjunto can be assigned to many trucks, each with
 * its own tare, confirmed against the company's real paper registry.
 */
export interface Conjunto {
  id: number;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** One (truck, conjunto) assignment, carrying that pair's tare. */
export interface TruckConjunto {
  id: number;
  truckId: number;
  conjuntoId: number;
  conjuntoName: string;
  tareWeightKg: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Truck {
  id: number;
  plate: string;
  label: string | null;
  createdAt: string;
  updatedAt: string;
  conjuntos: TruckConjunto[];
}

export interface TruckAuditLogEntry {
  id: number;
  truckId: number;
  actor: string;
  action: string;
  payload: unknown;
  createdAt: string;
}

export interface TruckDetail {
  truck: Truck;
  auditLog: TruckAuditLogEntry[];
}

export interface CreateTruckPayload {
  plate: string;
  label?: string;
}

export interface EditTruckPlatePayload {
  plate: string;
  reason: string;
}

export interface CreateConjuntoPayload {
  name: string;
}

/** Either `conjuntoId` (assign an existing conjunto) or `conjuntoName` (create one inline) must be set. */
export interface AssignConjuntoPayload {
  conjuntoId?: number;
  conjuntoName?: string;
  tareWeightKg: number;
}

export interface LoginPayload {
  username: string;
  password: string;
}
