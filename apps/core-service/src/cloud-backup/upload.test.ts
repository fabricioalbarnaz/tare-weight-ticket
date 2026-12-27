import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { R2UploadClient } from './r2-client.js';
import { uploadDailyArtifactsToR2 } from './upload.js';

const silentLogger = pino({ enabled: false });

let backupFilePath: string | undefined;
let logDir: string | undefined;

afterEach(async () => {
  if (backupFilePath) {
    await fs.rm(backupFilePath, { force: true });
    backupFilePath = undefined;
  }
  if (logDir) {
    await fs.rm(logDir, { recursive: true, force: true });
    logDir = undefined;
  }
});

async function makeBackupFile(): Promise<string> {
  backupFilePath = path.join(os.tmpdir(), `upload-test-backup-${randomUUID()}.sqlite`);
  await fs.writeFile(backupFilePath, 'fake backup content');
  return backupFilePath;
}

async function makeLogDir(files: Record<string, string>): Promise<string> {
  logDir = path.join(os.tmpdir(), `upload-test-logs-${randomUUID()}`);
  await fs.mkdir(logDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(logDir, name), content);
  }
  return logDir;
}

describe('uploadDailyArtifactsToR2', () => {
  it('uploads the backup file under backups/<filename> and every log file under logs/<filename>', async () => {
    const backup = await makeBackupFile();
    const logs = await makeLogDir({ 'core-service.log': 'a', 'core-service.1.log': 'b' });
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const fakeClient: R2UploadClient = { uploadFile };

    await uploadDailyArtifactsToR2(fakeClient, { backupFilePath: backup, logDir: logs }, silentLogger);

    expect(uploadFile).toHaveBeenCalledWith(backup, `backups/${path.basename(backup)}`);
    expect(uploadFile).toHaveBeenCalledWith(path.join(logs, 'core-service.log'), 'logs/core-service.log');
    expect(uploadFile).toHaveBeenCalledWith(path.join(logs, 'core-service.1.log'), 'logs/core-service.1.log');
    expect(uploadFile).toHaveBeenCalledTimes(3);
  });

  it('keeps uploading the remaining files when one upload fails', async () => {
    const backup = await makeBackupFile();
    const logs = await makeLogDir({ 'core-service.log': 'a', 'core-service.1.log': 'b' });
    const uploadFile = vi.fn().mockImplementation((localPath: string) => {
      if (localPath === backup) return Promise.reject(new Error('network error'));
      return Promise.resolve();
    });
    const fakeClient: R2UploadClient = { uploadFile };

    await expect(
      uploadDailyArtifactsToR2(fakeClient, { backupFilePath: backup, logDir: logs }, silentLogger),
    ).resolves.toBeUndefined();

    expect(uploadFile).toHaveBeenCalledTimes(3);
  });

  it('does nothing for logs when logDir does not exist yet, without throwing', async () => {
    const backup = await makeBackupFile();
    const missingLogDir = path.join(os.tmpdir(), `upload-test-missing-${randomUUID()}`);
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const fakeClient: R2UploadClient = { uploadFile };

    await uploadDailyArtifactsToR2(fakeClient, { backupFilePath: backup, logDir: missingLogDir }, silentLogger);

    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledWith(backup, `backups/${path.basename(backup)}`);
  });
});
