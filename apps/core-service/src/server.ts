import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { ClaudeService } from '@tare/shared';
import { buildApp } from './app.js';
import { createDb } from './db/client.js';
import { seedManualRecurringPlates } from './db/seed-recurring-plates.js';
import { seedNewUsers20261215 } from './db/seed-new-users-20261215.js';
import { createDgnFrameParser } from './scale/dgn-frame-parser.js';
import { createTcpScaleClient } from './scale/tcp-client.js';
import { loadScaleConfig } from './scale/config.js';
import { createHttpRelayDriverSignalAdapter } from './driver-signal/http-relay-adapter.js';
import { createHikvisionIsapiDriverSignalAdapter } from './driver-signal/hikvision-isapi-adapter.js';
import { loadDriverSignalConfig } from './driver-signal/config.js';
import { createHttpPrintClient } from './printing/print-client.js';
import { loadAdminConfig } from './admin/config.js';
import { loadLoggingConfig } from './logging/config.js';
import { loadBackupConfig } from './backup/config.js';
import { startBackupScheduler } from './backup/scheduler.js';
import { R2Client } from './cloud-backup/r2-client.js';
import { uploadDailyArtifactsToR2 } from './cloud-backup/upload.js';

const port = Number(process.env.PORT ?? 3000);
const dbPath = process.env.DB_PATH ?? './data/tare.sqlite';
const printBridgeUrl = process.env.PRINT_BRIDGE_URL ?? 'http://127.0.0.1:4000';

// Default mirrors the monorepo's own workspace layout (apps/core-service
// and apps/admin-ui are siblings) so the same relative path works in local
// dev and in the Docker image, which copies the admin-ui build into that
// same relative location — see docker/Dockerfile.core-service.
const defaultAdminUiDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../admin-ui/dist',
);
const configuredAdminUiDir = process.env.ADMIN_UI_DIR
  ? path.resolve(process.env.ADMIN_UI_DIR)
  : defaultAdminUiDir;
// Not present in plain `npm run dev` (the Admin UI runs on its own Vite dev
// server there) — only serve it when an actual build exists.
const adminUiDir = fs.existsSync(path.join(configuredAdminUiDir, 'index.html'))
  ? configuredAdminUiDir
  : undefined;

// Created up front (not by Fastify) and shared with the scale client/parser
// via loggerInstance, so a scale read and the webhook that triggered it (and
// the scale-level connect/parse events that have no HTTP request at all)
// all land in one JSON stream with one shape.
// LOG_LEVEL defaults to 'info'; set it to 'debug' on-site to also capture
// the scale client's per-frame "weight sample captured" lines (one per raw
// reading received during an active entrance/exit read) — the raw timeline
// behind a stability_timeout/retry exhaustion, otherwise only visible as
// the final pass/fail summary line.
//
// Two targets, not a single stream: stdout (destination: 1), unchanged from
// before, so `docker logs` keeps working for live debugging; and a rotating
// file under LOG_DIR (default ./data/logs — inside the same bind-mounted
// `data/` folder tare.sqlite and the camera images already live in), so log
// history survives a container restart/recreation independent of whatever
// the Docker log driver still has buffered, and gets picked up by the same
// backup process as everything else under data/. Daily rotation, capped at
// the last 30 files, so it doesn't grow unbounded between backups.
const loggingConfig = loadLoggingConfig();
const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  transport: {
    targets: [
      { target: 'pino/file', options: { destination: 1 } },
      {
        target: 'pino-roll',
        options: {
          file: path.join(loggingConfig.logDir, 'core-service.log'),
          frequency: 'daily',
          mkdir: true,
          limit: { count: 30 },
        },
      },
    ],
  },
});

const { db, sqlite } = createDb(dbPath);
seedManualRecurringPlates(db);
seedNewUsers20261215(db);

// Backup runs once a day at DB_BACKUP_TIME (local container time, default
// 03:00 — a deliberately quiet hour), via better-sqlite3's own .backup()
// API — the same one already used manually before every redeploy, see
// CLAUDE.md's "Live tare.sqlite backed up online" notes. Safe to run while
// the database keeps being read and written, no container restart needed.
// Default DB_BACKUP_DIR (./data/backups) is inside the same bind-mounted
// data/ folder as tare.sqlite/logs/camera-images; point it elsewhere the
// same way as CAMERA_IMAGES_DIR/CAMERA_IMAGES_HOST_DIR, via a dedicated
// bind mount in docker/docker-compose.yml.
//
// Missing R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET
// only disables the Cloudflare R2 upload step below — same pattern as
// ClaudeService — never blocks the local backup itself or startup.
let r2Client: R2Client | null = null;
try {
  r2Client = new R2Client();
} catch (err) {
  logger.warn({ err }, 'cloud-backup: R2Client not configured, cloud backup upload disabled');
}

const backupConfig = loadBackupConfig();
const cloudBackupLogger = logger.child({ component: 'cloud-backup' });
startBackupScheduler(sqlite, backupConfig, logger.child({ component: 'db-backup' }), async (destPath) => {
  if (!r2Client) return;
  await uploadDailyArtifactsToR2(r2Client, { backupFilePath: destPath, logDir: loggingConfig.logDir }, cloudBackupLogger);
});

const scaleConfig = loadScaleConfig();
const scaleClient = createTcpScaleClient({
  host: scaleConfig.host,
  port: scaleConfig.port,
  stabilityTimeoutMs: scaleConfig.stabilityTimeoutMs,
  connectTimeoutMs: scaleConfig.connectTimeoutMs,
  stabilityRetryCount: scaleConfig.stabilityRetryCount,
  logger: logger.child({ component: 'scale-client' }),
  createParser: () =>
    createDgnFrameParser({
      requiredMatches: scaleConfig.stabilityReadingCount,
      sampleIntervalMs: scaleConfig.stabilitySampleIntervalMs,
      minValidWeightKg: scaleConfig.minValidWeightKg,
      logger: logger.child({ component: 'dgn-frame-parser' }),
    }),
});

const driverSignalConfig = loadDriverSignalConfig();
const driverSignalOnError = (err: Error, direction: string) =>
  console.error(`driver signal (${direction}) failed:`, err);
const driverSignalAdapter =
  driverSignalConfig.adapter === 'hikvision-isapi'
    ? createHikvisionIsapiDriverSignalAdapter({
        entrance: driverSignalConfig.hikvisionEntrance,
        exit: driverSignalConfig.hikvisionExit,
        timeoutMs: driverSignalConfig.timeoutMs,
        onError: driverSignalOnError,
      })
    : createHttpRelayDriverSignalAdapter({
        entranceUrl: driverSignalConfig.entranceUrl,
        exitUrl: driverSignalConfig.exitUrl,
        timeoutMs: driverSignalConfig.timeoutMs,
        onError: driverSignalOnError,
      });

const printClient = createHttpPrintClient({ baseUrl: printBridgeUrl });

const adminConfig = loadAdminConfig();

// Missing CLAUDE_API_TOKEN/CLAUDE_MODEL only disables the AI plate-verification
// check (camera/ai-plate-verification.ts) — never blocks startup. See
// docs/plans/2026-12-22-ai-plate-verification-plan.md.
let claudeService: ClaudeService | null = null;
try {
  claudeService = new ClaudeService();
} catch (err) {
  logger.warn({ err }, 'ai-plate-verification: ClaudeService not configured, AI plate verification disabled');
}

const app = buildApp({
  db,
  scaleClient,
  driverSignalAdapter,
  printClient,
  adminSessionSecret: adminConfig.sessionSecret,
  adminUiDir,
  logger,
  claudeService,
});

app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
