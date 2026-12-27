import { describe, expect, it } from 'vitest';
import { loadBackupConfig } from './config.js';

describe('loadBackupConfig', () => {
  it('falls back to defaults when no env var is set', () => {
    expect(loadBackupConfig({})).toEqual({
      backupDir: './data/backups',
      scheduledTime: '03:00',
      retentionCount: 14,
    });
  });

  it('reads DB_BACKUP_DIR/DB_BACKUP_TIME/DB_BACKUP_RETENTION_COUNT from the given env', () => {
    expect(
      loadBackupConfig({
        DB_BACKUP_DIR: '/app/db-backups',
        DB_BACKUP_TIME: '23:30',
        DB_BACKUP_RETENTION_COUNT: '5',
      }),
    ).toEqual({
      backupDir: '/app/db-backups',
      scheduledTime: '23:30',
      retentionCount: 5,
    });
  });

  it('rejects a malformed DB_BACKUP_TIME', () => {
    expect(() => loadBackupConfig({ DB_BACKUP_TIME: '25:00' })).toThrow();
  });
});
