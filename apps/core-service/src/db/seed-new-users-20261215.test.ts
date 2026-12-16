import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { adminUsers } from './schema.js';
import { seedNewUsers20261215 } from './seed-new-users-20261215.js';

let dbPath: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-seed-new-users-test-${randomUUID()}.sqlite`);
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

describe('seedNewUsers20261215', () => {
  it('creates all 7 users with the right roles, active, and must-change-password set', () => {
    seedNewUsers20261215(db);

    const rows = db.select().from(adminUsers).all();
    expect(rows).toHaveLength(7);

    const alex = rows.find((r) => r.username === 'alex.correa');
    expect(alex).toBeDefined();
    expect(alex!.role).toBe('admin');
    expect(alex!.name).toBe('Alex C. Correa');

    const operators = rows.filter((r) => r.username !== 'alex.correa');
    expect(operators).toHaveLength(6);
    for (const row of rows) {
      expect(row.role === 'admin' || row.role === 'operator').toBe(true);
      expect(row.active).toBe(true);
      expect(row.mustChangePassword).toBe(true);
    }
  });

  it('hashes the temporary password so it verifies with bcrypt', () => {
    seedNewUsers20261215(db);

    const row = db.select().from(adminUsers).where(eq(adminUsers.username, 'igor.lopes')).get();
    expect(row).toBeDefined();
    expect(bcrypt.compareSync('Zv9%bQsH', row!.passwordHash)).toBe(true);
  });

  it('is idempotent: running it again does not duplicate any user', () => {
    seedNewUsers20261215(db);
    seedNewUsers20261215(db);

    const rows = db.select().from(adminUsers).all();
    expect(rows).toHaveLength(7);
  });

  it('never touches a username that already exists, even with a different password', () => {
    const now = new Date();
    db.insert(adminUsers)
      .values({
        username: 'alex.correa',
        name: 'Alex Correa (already set up)',
        role: 'operator',
        passwordHash: bcrypt.hashSync('already-changed-password', 10),
        active: true,
        mustChangePassword: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    seedNewUsers20261215(db);

    const rows = db.select().from(adminUsers).where(eq(adminUsers.username, 'alex.correa')).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Alex Correa (already set up)');
    expect(rows[0].role).toBe('operator');
    expect(rows[0].mustChangePassword).toBe(false);
  });
});
