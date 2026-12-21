export const loginBodySchema = {
  type: 'object',
  properties: {
    username: { type: 'string', minLength: 1 },
    password: { type: 'string', minLength: 1 },
  },
  required: ['username', 'password'],
  additionalProperties: false,
} as const;

export const ticketIdParamsSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^[0-9]+$' },
  },
  required: ['id'],
} as const;

export const ticketImageParamsSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^[0-9]+$' },
    leg: { type: 'string', enum: ['entry', 'exit'] },
  },
  required: ['id', 'leg'],
} as const;

export const ticketImageQuerySchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['licensePlate', 'feature'] },
  },
} as const;

export const listTicketsQuerySchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['OPEN', 'CLOSED', 'ANOMALY'] },
    search: { type: 'string' },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    page: { type: 'integer', minimum: 1 },
    pageSize: { type: 'integer', minimum: 1, maximum: 100 },
  },
  additionalProperties: false,
} as const;

export const listUnresolvedEventsQuerySchema = {
  type: 'object',
  properties: {
    source: { type: 'string', enum: ['camera_entrance', 'camera_exit', 'scale'] },
    page: { type: 'integer', minimum: 1 },
    pageSize: { type: 'integer', minimum: 1, maximum: 100 },
  },
  additionalProperties: false,
} as const;

/** See docs/plans/2026-11-26-unified-event-timeline-plan.md. */
export const listTimelineQuerySchema = {
  type: 'object',
  properties: {
    plate: { type: 'string' },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    page: { type: 'integer', minimum: 1 },
    pageSize: { type: 'integer', minimum: 1, maximum: 200 },
  },
  additionalProperties: false,
} as const;

export const createTicketBodySchema = {
  type: 'object',
  properties: {
    plate: { type: 'string', minLength: 1 },
    entryAt: { type: 'string', format: 'date-time' },
    entryWeightKg: { type: 'number' },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['plate', 'entryAt', 'entryWeightKg', 'reason'],
  additionalProperties: false,
} as const;

export const editEntryBodySchema = {
  type: 'object',
  properties: {
    entryAt: { type: 'string', format: 'date-time' },
    entryWeightKg: { type: 'number' },
    cameraId: { type: 'string' },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['entryAt', 'entryWeightKg', 'reason'],
  additionalProperties: false,
} as const;

export const editExitBodySchema = {
  type: 'object',
  properties: {
    exitAt: { type: 'string', format: 'date-time' },
    exitWeightKg: { type: 'number' },
    cameraId: { type: 'string' },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['exitAt', 'exitWeightKg', 'reason'],
  additionalProperties: false,
} as const;

export const editPlateBodySchema = {
  type: 'object',
  properties: {
    plate: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['plate', 'reason'],
  additionalProperties: false,
} as const;

export const truckIdParamsSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^[0-9]+$' },
  },
  required: ['id'],
} as const;

export const truckConjuntoIdParamsSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^[0-9]+$' },
  },
  required: ['id'],
} as const;

export const createTruckBodySchema = {
  type: 'object',
  properties: {
    plate: { type: 'string', minLength: 1 },
    label: { type: 'string' },
  },
  required: ['plate'],
  additionalProperties: false,
} as const;

export const editTruckPlateBodySchema = {
  type: 'object',
  properties: {
    plate: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['plate', 'reason'],
  additionalProperties: false,
} as const;

export const createConjuntoBodySchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
  },
  required: ['name'],
  additionalProperties: false,
} as const;

/**
 * Assigns a conjunto to a truck with the pair's tare. Either `conjuntoId`
 * (an existing shared conjunto) or `conjuntoName` (creates a new shared
 * conjunto inline) must be given — enforced in the route handler, not the
 * schema, matching this repo's style elsewhere for cross-field rules.
 */
export const assignConjuntoBodySchema = {
  type: 'object',
  properties: {
    conjuntoId: { type: 'integer' },
    conjuntoName: { type: 'string', minLength: 1 },
    tareWeightKg: { type: 'number' },
  },
  required: ['tareWeightKg'],
  additionalProperties: false,
} as const;

export const reprintBodySchema = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
  },
  additionalProperties: false,
} as const;

export interface LoginBody {
  username: string;
  password: string;
}

export interface TicketIdParams {
  id: string;
}

export interface TicketImageParams {
  id: string;
  leg: 'entry' | 'exit';
}

export interface TicketImageQuery {
  type?: 'licensePlate' | 'feature';
}

export interface ListTicketsQuery {
  status?: 'OPEN' | 'CLOSED' | 'ANOMALY';
  search?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface ListUnresolvedEventsQuery {
  source?: 'camera_entrance' | 'camera_exit' | 'scale';
  page?: number;
  pageSize?: number;
}

export interface ListTimelineQuery {
  plate?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface CreateTicketBody {
  plate: string;
  entryAt: string;
  entryWeightKg: number;
  reason: string;
}

export interface EditEntryBody {
  entryAt: string;
  entryWeightKg: number;
  cameraId?: string;
  reason: string;
}

export interface EditExitBody {
  exitAt: string;
  exitWeightKg: number;
  cameraId?: string;
  reason: string;
}

export interface ReprintBody {
  reason?: string;
}

export interface EditPlateBody {
  plate: string;
  reason: string;
}

export interface TruckIdParams {
  id: string;
}

export interface TruckConjuntoIdParams {
  id: string;
}

export interface CreateTruckBody {
  plate: string;
  label?: string;
}

export interface EditTruckPlateBody {
  plate: string;
  reason: string;
}

export interface CreateConjuntoBody {
  name: string;
}

export interface AssignConjuntoBody {
  conjuntoId?: number;
  conjuntoName?: string;
  tareWeightKg: number;
}

// --- Users (docs/plans/2026-11-09-user-management-plan.md) ---
// `minLength: 6` on every new password mirrors `MIN_PASSWORD_LENGTH` in
// `auth-service.ts` (JSON schemas here are `as const` literals, so the
// constant can't be interpolated without losing the literal types).

export const userIdParamsSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^[0-9]+$' },
  },
  required: ['id'],
} as const;

export const createUserBodySchema = {
  type: 'object',
  properties: {
    username: { type: 'string', pattern: '^[A-Za-z0-9._-]{3,32}$' },
    name: { type: 'string', minLength: 1 },
    role: { type: 'string', enum: ['admin', 'operator'] },
    password: { type: 'string', minLength: 6 },
  },
  required: ['username', 'name', 'role', 'password'],
  additionalProperties: false,
} as const;

export const updateUserBodySchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    role: { type: 'string', enum: ['admin', 'operator'] },
  },
  required: ['name', 'role'],
  additionalProperties: false,
} as const;

export const resetPasswordBodySchema = {
  type: 'object',
  properties: {
    password: { type: 'string', minLength: 6 },
  },
  required: ['password'],
  additionalProperties: false,
} as const;

export const changePasswordBodySchema = {
  type: 'object',
  properties: {
    currentPassword: { type: 'string', minLength: 1 },
    newPassword: { type: 'string', minLength: 6 },
  },
  required: ['currentPassword', 'newPassword'],
  additionalProperties: false,
} as const;

// --- System config (docs/plans/2026-12-01-siren-enable-config-plan.md) ---

export interface UpdateSirenConfigBody {
  sirenInEnabled?: boolean;
  sirenOutEnabled?: boolean;
}

export const updateSirenConfigBodySchema = {
  type: 'object',
  properties: {
    sirenInEnabled: { type: 'boolean' },
    sirenOutEnabled: { type: 'boolean' },
  },
  additionalProperties: false,
} as const;

export interface UserIdParams {
  id: string;
}

export interface CreateUserBody {
  username: string;
  name: string;
  role: 'admin' | 'operator';
  password: string;
}

export interface UpdateUserBody {
  name: string;
  role: 'admin' | 'operator';
}

export interface ResetPasswordBody {
  password: string;
}

export interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}
