import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { R2UploadClient } from './r2-client.js';

export interface UploadDailyArtifactsOptions {
  /** The sqlite snapshot `backup/scheduler.ts`'s `performBackup` just wrote. */
  backupFilePath: string;
  /** Where core-service's log files live — see `logging/config.ts`. */
  logDir: string;
}

/**
 * Uploads the day's local artifacts to R2: the sqlite snapshot
 * `performBackup` just wrote, plus every file currently under `logDir`
 * (the active pino-roll log file, and any already-rotated ones still kept
 * locally). Deliberately simple "base structure": it doesn't try to track
 * which rotated log file belongs to which calendar day — every run just
 * re-uploads whatever is currently on disk, overwriting the same R2 key
 * while a file (the active log) keeps changing, and becoming a harmless
 * no-op once a file (a rotated-out log, or an old backup past local
 * retention) stops changing. Never throws — a failed upload (network,
 * credentials, bucket) is logged and skipped per file; it must never
 * block the local backup it rides along with.
 */
export async function uploadDailyArtifactsToR2(
  r2Client: R2UploadClient,
  options: UploadDailyArtifactsOptions,
  logger: FastifyBaseLogger,
): Promise<void> {
  await uploadOne(r2Client, options.backupFilePath, `backups/${path.basename(options.backupFilePath)}`, logger);

  const logFiles = await fs.readdir(options.logDir).catch(() => []);
  for (const file of logFiles) {
    await uploadOne(r2Client, path.join(options.logDir, file), `logs/${file}`, logger);
  }
}

async function uploadOne(
  r2Client: R2UploadClient,
  localPath: string,
  key: string,
  logger: FastifyBaseLogger,
): Promise<void> {
  try {
    await r2Client.uploadFile(localPath, key);
    logger.info({ localPath, key }, 'cloud-backup: uploaded to R2');
  } catch (err) {
    logger.error({ err, localPath, key }, 'cloud-backup: failed to upload to R2');
  }
}
