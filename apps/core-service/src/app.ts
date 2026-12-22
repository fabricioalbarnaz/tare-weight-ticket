import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { Db } from './db/client.js';
import { createTicketRepository } from './tickets/repository.js';
import { createSessionService } from './tickets/session-service.js';
import { createTruckRepository } from './trucks/repository.js';
import { createTicketEvents } from './tickets/ticket-events.js';
import { createUserRepository } from './users/repository.js';
import { createSystemConfigRepository } from './system-config/repository.js';
import { createWeighingEvents } from './camera/weighing-events.js';
import type { ScaleClient } from './scale/types.js';
import type { DriverSignalAdapter } from './driver-signal/types.js';
import type { PrintClient } from './printing/print-client.js';
import { createPrintService } from './printing/print-service.js';
import { registerCameraRoutes } from './camera/routes.js';
import { loadCameraConfig } from './camera/config.js';
import { loadAiPlateVerificationConfig, type AiPlateVerificationConfig } from './camera/ai-plate-verification-config.js';
import type { AiImageClient } from './camera/ai-plate-verification.js';
import { loadPlateNormalizationConfig } from './domain/plate-normalization-config.js';
import { loadTicketConfig, type TicketConfig } from './tickets/config.js';
import { registerPrintRoutes } from './printing/routes.js';
import { registerAdminRoutes } from './admin/routes.js';

export interface BuildAppOptions {
  db: Db;
  scaleClient: ScaleClient;
  driverSignalAdapter: DriverSignalAdapter;
  printClient: PrintClient;
  /** Signs the Admin UI's session cookie. Must be at least 32 characters. */
  adminSessionSecret: string;
  /**
   * Absolute path to the built Admin UI (`apps/admin-ui`'s `vite build`
   * output). When set, Core Service serves it directly and falls back to
   * `index.html` for unmatched GET routes (client-side routing). Omit to
   * run the API only (e.g. local dev, where the Admin UI runs on its own
   * Vite dev server).
   */
  adminUiDir?: string;
  /**
   * Shares one pino instance with the rest of the process (scale client,
   * frame parser) so every log line — HTTP access logs included — lands in
   * the same stream with the same JSON shape. Falls back to Fastify's own
   * default logger when omitted (e.g. in tests that don't care about log
   * output).
   */
  logger?: FastifyBaseLogger;
  /**
   * Overrides the ticket business-rule windows (re-weigh, plate-deduction,
   * minimum ticket duration) instead of reading them from the environment
   * via `loadTicketConfig()`. Mainly for tests: the real wall-clock gap
   * between an automated test's entrance and exit webhook calls is only
   * ever milliseconds, far under production's 2-minute
   * `minTicketDurationMs` default — see
   * docs/plans/2026-12-10-min-ticket-duration-plan.md.
   */
  ticketConfig?: TicketConfig;
  /**
   * Overrides where the three camera JPEGs get saved (`camera/image-storage.ts`)
   * instead of reading `CAMERA_IMAGES_DIR` via `loadCameraConfig()`. Mainly
   * for tests, which otherwise have no other way to point this at a
   * disposable temp directory.
   */
  cameraImagesDir?: string;
  /**
   * `@tare/shared`'s `ClaudeService` instance for the AI plate-verification
   * check (`camera/ai-plate-verification.ts`), or `null` when it wasn't
   * configured at startup (missing `CLAUDE_API_TOKEN`/`CLAUDE_MODEL`) — see
   * `server.ts`. Omitted (undefined) is treated the same as `null`; mainly
   * for tests, which inject a fake one to assert on its calls.
   */
  claudeService?: AiImageClient | null;
  /**
   * Overrides the AI plate-verification threshold instead of reading
   * `CONFIABILITY_CHARACTER_TO_ACTIVATE_AI` via
   * `loadAiPlateVerificationConfig()`. Mainly for tests.
   */
  aiPlateVerificationConfig?: AiPlateVerificationConfig;
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = options.logger ? Fastify({ loggerInstance: options.logger }) : Fastify({ logger: true });

  // Fastify's default JSON parser 400s on Content-Type: application/json
  // with an empty body (FST_ERR_CTP_EMPTY_JSON_BODY) — the admin-ui fetch
  // client sent that combination on every bodyless POST (activate,
  // logout), so every such call failed even though no route here actually
  // requires a body for them. Treat an empty body as "no body" instead.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    if (body === '') {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const truckRepo = createTruckRepository(options.db);
  const userRepo = createUserRepository(options.db);
  const systemConfigRepo = createSystemConfigRepository(options.db);
  const ticketEvents = createTicketEvents();
  const weighingEvents = createWeighingEvents();
  const repo = createTicketRepository(options.db, ticketEvents);
  const ticketConfig = options.ticketConfig ?? loadTicketConfig();
  const sessionService = createSessionService(repo, truckRepo, ticketConfig);
  const printService = createPrintService(repo, options.printClient);

  // Generous fileSize limit: the camera's ANPR push carries three JPEGs
  // alongside the anpr.xml part this system actually reads (see
  // docs/plans master plan §7 item 3) — they're drained and discarded,
  // but the limit still needs to be big enough that draining a real JPEG
  // never errors.
  app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });

  app.get('/health', async () => ({ status: 'ok' }));

  const cameraConfig = loadCameraConfig();
  const plateNormalizationConfig = loadPlateNormalizationConfig();
  const aiPlateVerificationConfig = options.aiPlateVerificationConfig ?? loadAiPlateVerificationConfig();
  const imagesDir = options.cameraImagesDir ?? cameraConfig.imagesDir;

  registerCameraRoutes(app, {
    db: options.db,
    plateNormalizationConfig,
    sessionService,
    scaleClient: options.scaleClient,
    driverSignalAdapter: options.driverSignalAdapter,
    systemConfigRepository: systemConfigRepo,
    printService,
    claudeService: options.claudeService ?? null,
    characterConfidenceThreshold: aiPlateVerificationConfig.characterConfidenceThreshold,
    getMostRecentExitAt: () => repo.findMostRecentExitAt(),
    postReleaseDebounceMs: cameraConfig.postReleaseDebounceMs,
    getMostRecentEntryAtByPlate: (plate) => repo.findMostRecentEntryAtByPlate(plate),
    getMostRecentExitAtByPlate: (plate) => repo.findMostRecentExitAtByPlate(plate),
    duplicatePlateDebounceMs: cameraConfig.duplicatePlateDebounceMs,
    minTicketDurationMs: ticketConfig.minTicketDurationMs,
    imagesDir,
    recordRawEvent: (source, payload) => repo.recordRawEvent(source, payload),
    weighingEvents,
  });

  registerPrintRoutes(app, { printService });

  registerAdminRoutes(app, {
    repo,
    truckRepo,
    userRepo,
    systemConfigRepo,
    printService,
    scaleClient: options.scaleClient,
    driverSignalAdapter: options.driverSignalAdapter,
    printClient: options.printClient,
    sessionSecret: options.adminSessionSecret,
    ticketEvents,
    weighingEvents,
    imagesDir,
  });

  if (options.adminUiDir) {
    const adminUiDir = options.adminUiDir;
    app.register(fastifyStatic, { root: adminUiDir });

    // Registered after every API route above, so it only ever catches
    // genuinely unmatched requests — client-side routes like `/tickets/42`
    // that the Admin UI's React Router handles, not `/api/*`, `/health`,
    // `/webhooks/*`, or print routes, which are already real routes by now.
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        reply.sendFile('index.html');
        return;
      }
      reply.code(404).send({ error: 'not_found' });
    });
  }

  return app;
}
