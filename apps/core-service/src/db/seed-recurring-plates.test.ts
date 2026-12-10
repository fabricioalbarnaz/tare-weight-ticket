import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { plates } from './schema.js';
import { seedManualRecurringPlates } from './seed-recurring-plates.js';

let dbPath: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-seed-recurring-plates-test-${randomUUID()}.sqlite`);
  const created = createDb(dbPath);
  db = created.db;
  sqlite = created.sqlite;
});

afterEach(() => {
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
});

describe('seedManualRecurringPlates', () => {
  it('inserts RLI3H28 with origin manual_fix, distinct from the bulk-import origin', () => {
    seedManualRecurringPlates(db);

    const row = db.select().from(plates).where(eq(plates.plateNumber, 'RLI3H28')).get();
    expect(row).toBeDefined();
    expect(row!.origin).toBe('manual_fix');
  });

  it('is idempotent: running it again does not duplicate or error', () => {
    seedManualRecurringPlates(db);
    seedManualRecurringPlates(db);

    const rows = db.select().from(plates).where(eq(plates.plateNumber, 'RLI3H28')).all();
    expect(rows).toHaveLength(1);
  });

  it('does not touch a plate that already exists under a different origin', () => {
    const now = new Date();
    db.insert(plates).values({ plateNumber: 'RLI3H28', origin: 'planilha_recorrente', createdAt: now, updatedAt: now }).run();

    seedManualRecurringPlates(db);

    const row = db.select().from(plates).where(eq(plates.plateNumber, 'RLI3H28')).get();
    expect(row!.origin).toBe('planilha_recorrente');
  });
});
