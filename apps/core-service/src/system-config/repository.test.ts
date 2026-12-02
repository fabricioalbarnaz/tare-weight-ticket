import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db/client.js';
import { createSystemConfigRepository, type SystemConfigRepository } from './repository.js';

let dbPath: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;
let repo: SystemConfigRepository;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-system-config-repo-test-${randomUUID()}.sqlite`);
  const created = createDb(dbPath);
  db = created.db;
  sqlite = created.sqlite;
  repo = createSystemConfigRepository(db);
});

afterEach(() => {
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
});

describe('SystemConfigRepository', () => {
  it('defaults both siren flags to false when the table is empty', () => {
    expect(repo.getSirenConfig()).toEqual({ sirenInEnabled: false, sirenOutEnabled: false });
  });

  it('round-trips a value that was set', () => {
    repo.updateSirenConfig({ sirenInEnabled: true });

    expect(repo.getSirenConfig()).toEqual({ sirenInEnabled: true, sirenOutEnabled: false });
  });

  it('updating one flag does not touch the other', () => {
    repo.updateSirenConfig({ sirenInEnabled: true, sirenOutEnabled: true });
    repo.updateSirenConfig({ sirenInEnabled: false });

    expect(repo.getSirenConfig()).toEqual({ sirenInEnabled: false, sirenOutEnabled: true });
  });

  it('setting a flag back to false after it was true persists the change', () => {
    repo.updateSirenConfig({ sirenOutEnabled: true });
    repo.updateSirenConfig({ sirenOutEnabled: false });

    expect(repo.getSirenConfig()).toEqual({ sirenInEnabled: false, sirenOutEnabled: false });
  });
});
