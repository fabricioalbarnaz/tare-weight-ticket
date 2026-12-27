import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyBaseLogger } from 'fastify';
import type { BackupConfig } from './config.js';

const FILE_PREFIX = 'tare-';
const FILE_SUFFIX = '.sqlite';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Takes one online snapshot of `sqlite` (via its own `.backup()` method —
 * the same SQLite backup API already used manually before every redeploy,
 * see CLAUDE.md's "Live tare.sqlite backed up online" notes) into
 * `config.backupDir`, then deletes the oldest snapshots beyond
 * `config.retentionCount`. Safe to call while the database is being read
 * and written — that's the whole point of using this API instead of a
 * plain file copy. Returns the written file's path, or `undefined` if the
 * write itself failed (logged, never thrown — pruning is skipped too in
 * that case, since there's nothing new to make room for).
 */
export async function performBackup(
  sqlite: Database.Database,
  config: Pick<BackupConfig, 'backupDir' | 'retentionCount'>,
  logger: FastifyBaseLogger,
): Promise<string | undefined> {
  await fs.mkdir(config.backupDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(config.backupDir, `${FILE_PREFIX}${timestamp}${FILE_SUFFIX}`);

  try {
    await sqlite.backup(destPath);
    logger.info({ destPath }, 'db-backup: wrote snapshot');
  } catch (err) {
    logger.error({ err, destPath }, 'db-backup: failed to write snapshot');
    return undefined;
  }

  await pruneOldBackups(config.backupDir, config.retentionCount, logger);
  return destPath;
}

async function pruneOldBackups(backupDir: string, retentionCount: number, logger: FastifyBaseLogger): Promise<void> {
  const files = (await fs.readdir(backupDir))
    .filter((file) => file.startsWith(FILE_PREFIX) && file.endsWith(FILE_SUFFIX))
    .sort();

  const excess = files.length - retentionCount;
  if (excess <= 0) return;

  for (const file of files.slice(0, excess)) {
    await fs.unlink(path.join(backupDir, file)).catch((err) => {
      logger.warn({ err, file }, 'db-backup: failed to delete old snapshot');
    });
  }
}

/**
 * The next moment `scheduledTime` ("HH:mm", the container's own local time
 * zone) occurs at or after `now` — today if it hasn't happened yet, else
 * tomorrow. Exported for the scheduling-sanity check in
 * `startBackupScheduler` and for direct testing.
 */
export function getNextRunAt(scheduledTime: string, now: Date = new Date()): Date {
  const hours = Number(scheduledTime.slice(0, 2));
  const minutes = Number(scheduledTime.slice(3, 5));

  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

export interface BackupScheduler {
  stop(): void;
  /** The next moment a backup is scheduled to run — see `getNextRunAt`. */
  getNextRunAt(): Date;
}

/**
 * Schedules one backup a day at `config.scheduledTime`, recurring until
 * `stop()` is called — no backup runs immediately on startup; the first
 * one happens at the next occurrence of that time. Every time this
 * function runs (on service startup, and again each time a backup
 * completes and the following day's run is scheduled), it validates that
 * the computed next run is actually in the future and no more than 24h
 * away, and logs it — so a broken schedule is loud (a thrown error at
 * startup, or in the logs after a bug), not a silent no-op, per the
 * user's explicit request to verify the schedule on every startup.
 *
 * `onBackupWritten`, when given, is called with the new snapshot's path
 * after each successful run (skipped entirely if the write failed) — used
 * by `server.ts` to also push that file to R2 (`cloud-backup/upload.ts`)
 * without this module needing to know anything about that.
 */
export function startBackupScheduler(
  sqlite: Database.Database,
  config: BackupConfig,
  logger: FastifyBaseLogger,
  onBackupWritten?: (destPath: string) => void | Promise<void>,
): BackupScheduler {
  let timer: NodeJS.Timeout;
  let nextRunAt: Date;

  const scheduleNext = (): void => {
    const now = new Date();
    const candidate = getNextRunAt(config.scheduledTime, now);
    const delayMs = candidate.getTime() - now.getTime();

    if (delayMs <= 0 || delayMs > ONE_DAY_MS) {
      throw new Error(
        `db-backup: computed an invalid next run time (${candidate.toISOString()}) for scheduledTime ` +
          `"${config.scheduledTime}" — refusing to schedule`,
      );
    }

    nextRunAt = candidate;
    logger.info(
      { scheduledTime: config.scheduledTime, nextRunAt: nextRunAt.toISOString() },
      'db-backup: schedule confirmed',
    );
    timer = setTimeout(runThenReschedule, delayMs);
  };

  function runThenReschedule(): void {
    performBackup(sqlite, config, logger)
      .then((destPath) => {
        if (destPath) return onBackupWritten?.(destPath);
      })
      .catch((err) => {
        logger.error({ err }, 'db-backup: unexpected error running scheduled backup');
      })
      .finally(scheduleNext);
  }

  scheduleNext();

  return {
    stop: () => clearTimeout(timer),
    getNextRunAt: () => nextRunAt,
  };
}
