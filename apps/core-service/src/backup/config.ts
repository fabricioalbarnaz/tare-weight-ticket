import { parsePositiveInt, parseTimeOfDay } from '../config/env.js';

export interface BackupConfig {
  /**
   * Where periodic `tare.sqlite` snapshots are written — see
   * `backup/scheduler.ts`. Always a path inside the core-service
   * container; reaching a folder outside the container (e.g. on the
   * Windows host) requires a matching bind mount in
   * `docker/docker-compose.yml`, the same two-variable pattern as
   * `CAMERA_IMAGES_DIR`/`CAMERA_IMAGES_HOST_DIR`.
   */
  backupDir: string;
  /**
   * Time of day (24h `HH:mm`) the daily backup should run, in the
   * container's own local time zone (UTC unless `TZ` is set — see
   * `docker/docker-compose.yml`). Default `03:00`, a deliberately quiet
   * hour for this system's truck-weighing traffic.
   */
  scheduledTime: string;
  /** How many snapshots to keep before pruning the oldest. Default 14 (two weeks of daily backups). */
  retentionCount: number;
}

export function loadBackupConfig(env: NodeJS.ProcessEnv = process.env): BackupConfig {
  return {
    backupDir: env.DB_BACKUP_DIR ?? './data/backups',
    scheduledTime: parseTimeOfDay('DB_BACKUP_TIME', env.DB_BACKUP_TIME, '03:00'),
    retentionCount: parsePositiveInt('DB_BACKUP_RETENTION_COUNT', env.DB_BACKUP_RETENTION_COUNT, 14),
  };
}
