import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { createDb, type Db } from '../db/client.js';
import { getNextRunAt, performBackup, startBackupScheduler } from './scheduler.js';

const silentLogger = pino({ enabled: false });
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

let dbPath: string | undefined;
let openSqlite: ReturnType<typeof createDb>['sqlite'] | undefined;
let backupDir: string | undefined;

afterEach(async () => {
  vi.useRealTimers();
  openSqlite?.close();
  openSqlite = undefined;
  if (dbPath) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      await fs.rm(dbPath + suffix, { force: true });
    }
    dbPath = undefined;
  }
  if (backupDir) {
    await fs.rm(backupDir, { recursive: true, force: true });
    backupDir = undefined;
  }
});

function openTempDb(): Db {
  dbPath = path.join(os.tmpdir(), `tare-backup-test-db-${randomUUID()}.sqlite`);
  const { db, sqlite } = createDb(dbPath);
  openSqlite = sqlite;
  return db;
}

function tempBackupDir(): string {
  backupDir = path.join(os.tmpdir(), `tare-backup-test-dir-${randomUUID()}`);
  return backupDir;
}

// Matches performBackup's own pruning filter (scheduler.ts) — excludes the
// transient `-journal` sidecar SQLite's own backup API can leave next to
// the destination file while it's mid-write.
async function listBackupFiles(dir: string): Promise<string[]> {
  const files = await fs.readdir(dir).catch(() => []);
  return files.filter((file) => file.startsWith('tare-') && file.endsWith('.sqlite')).sort();
}

/**
 * `vi.advanceTimersByTimeAsync` fires fake timers and flushes the
 * microtask queue, but `performBackup`'s real, genuinely-asynchronous I/O
 * (fs, `sqlite.backup()`'s own background thread, each gated behind its
 * own further real `await`) needs the real event loop to get more turns
 * to actually finish — a fixed number of zero-length advances is a guess
 * that can come up short, so instead poll (via zero-length advances, which
 * are effectively free) until the scheduler has actually rescheduled,
 * i.e. its `getNextRunAt()` changed from what it was before the run.
 */
async function waitForReschedule(
  scheduler: Pick<ReturnType<typeof startBackupScheduler>, 'getNextRunAt'>,
  previousNextRunAt: Date,
  maxTicks = 500,
): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (scheduler.getNextRunAt().getTime() !== previousNextRunAt.getTime()) return;
    await vi.advanceTimersByTimeAsync(0);
  }
  throw new Error('waitForReschedule: scheduler never rescheduled');
}

describe('getNextRunAt', () => {
  it("returns today's occurrence when the scheduled time hasn't passed yet", () => {
    const now = new Date(2026, 0, 1, 1, 0, 0, 0);
    expect(getNextRunAt('03:00', now)).toEqual(new Date(2026, 0, 1, 3, 0, 0, 0));
  });

  it('rolls over to tomorrow when the scheduled time already passed today', () => {
    const now = new Date(2026, 0, 1, 5, 0, 0, 0);
    expect(getNextRunAt('03:00', now)).toEqual(new Date(2026, 0, 2, 3, 0, 0, 0));
  });

  it('rolls over to tomorrow when now is exactly the scheduled time', () => {
    const now = new Date(2026, 0, 1, 3, 0, 0, 0);
    expect(getNextRunAt('03:00', now)).toEqual(new Date(2026, 0, 2, 3, 0, 0, 0));
  });
});

describe('performBackup', () => {
  it('writes one snapshot file into backupDir, creating it if missing, and returns its path', async () => {
    openTempDb();
    const dir = tempBackupDir();

    const destPath = await performBackup(openSqlite!, { backupDir: dir, retentionCount: 14 }, silentLogger);

    const files = await listBackupFiles(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^tare-.*\.sqlite$/);
    expect(destPath).toBe(path.join(dir, files[0]));

    const stat = await fs.stat(path.join(dir, files[0]));
    expect(stat.size).toBeGreaterThan(0);
  });

  it('prunes the oldest snapshots beyond retentionCount', async () => {
    openTempDb();
    const dir = tempBackupDir();
    await fs.mkdir(dir, { recursive: true });

    await fs.writeFile(path.join(dir, 'tare-2000-01-01T00-00-00-000Z.sqlite'), 'old-1');
    await fs.writeFile(path.join(dir, 'tare-2000-01-02T00-00-00-000Z.sqlite'), 'old-2');
    await fs.writeFile(path.join(dir, 'tare-2000-01-03T00-00-00-000Z.sqlite'), 'old-3');

    await performBackup(openSqlite!, { backupDir: dir, retentionCount: 2 }, silentLogger);

    const files = await listBackupFiles(dir);
    expect(files).toHaveLength(2);
    expect(files).not.toContain('tare-2000-01-01T00-00-00-000Z.sqlite');
    expect(files).not.toContain('tare-2000-01-02T00-00-00-000Z.sqlite');
    expect(files).toContain('tare-2000-01-03T00-00-00-000Z.sqlite');
  });
});

// Scoped to exactly the globals scheduler.ts itself uses (Date, setTimeout,
// clearTimeout) — the unscoped vi.useFakeTimers() also fakes setImmediate,
// which better-sqlite3's own async .backup() relies on internally to
// deliver its completion callback; faking it left performBackup's promise
// never resolving at all under these tests, no matter how long advanced.
describe('startBackupScheduler', () => {
  it('schedules the next run at the configured time, without backing up immediately', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 0, 1, 1, 0, 0, 0));

    openTempDb();
    const dir = tempBackupDir();
    const scheduler = startBackupScheduler(
      openSqlite!,
      { backupDir: dir, scheduledTime: '03:00', retentionCount: 14 },
      silentLogger,
    );

    expect(scheduler.getNextRunAt()).toEqual(new Date(2026, 0, 1, 3, 0, 0, 0));
    expect(await listBackupFiles(dir)).toHaveLength(0);

    scheduler.stop();
  });

  it('runs the backup at the scheduled time and reschedules for the following day', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 0, 1, 1, 0, 0, 0));

    openTempDb();
    const dir = tempBackupDir();
    const scheduler = startBackupScheduler(
      openSqlite!,
      { backupDir: dir, scheduledTime: '03:00', retentionCount: 14 },
      silentLogger,
    );

    const firstRunAt = scheduler.getNextRunAt();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000); // to 03:00
    await waitForReschedule(scheduler, firstRunAt);
    expect(await listBackupFiles(dir)).toHaveLength(1);
    expect(scheduler.getNextRunAt()).toEqual(new Date(2026, 0, 2, 3, 0, 0, 0));

    const secondRunAt = scheduler.getNextRunAt();
    await vi.advanceTimersByTimeAsync(ONE_DAY_MS); // to the next day's 03:00
    await waitForReschedule(scheduler, secondRunAt);
    expect(await listBackupFiles(dir)).toHaveLength(2);

    scheduler.stop();
  });

  it('calls onBackupWritten with the new snapshot path after a successful run', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 0, 1, 1, 0, 0, 0));

    openTempDb();
    const dir = tempBackupDir();
    const onBackupWritten = vi.fn();
    const scheduler = startBackupScheduler(
      openSqlite!,
      { backupDir: dir, scheduledTime: '03:00', retentionCount: 14 },
      silentLogger,
      onBackupWritten,
    );

    const firstRunAt = scheduler.getNextRunAt();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000); // to 03:00
    await waitForReschedule(scheduler, firstRunAt);

    const files = await listBackupFiles(dir);
    expect(onBackupWritten).toHaveBeenCalledWith(path.join(dir, files[0]));

    scheduler.stop();
  });

  it('stop() cancels the pending scheduled run', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 0, 1, 1, 0, 0, 0));

    openTempDb();
    const dir = tempBackupDir();
    const scheduler = startBackupScheduler(
      openSqlite!,
      { backupDir: dir, scheduledTime: '03:00', retentionCount: 14 },
      silentLogger,
    );
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(await listBackupFiles(dir)).toHaveLength(0);
  });
});
