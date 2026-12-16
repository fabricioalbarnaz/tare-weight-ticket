import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { adminUsers, type UserRole } from './schema.js';

const BCRYPT_ROUNDS = 10;

/**
 * One-time batch of real Admin UI users, requested by the user on
 * 2026-12-15 (list of names/emails/profiles pasted in chat — emails are
 * not stored, there's no email column on `admin_users`). Each password is
 * a random temporary one; every row is created with
 * `mustChangePassword: true`, so whoever receives it is forced to pick
 * their own on first login, same as any other admin-created user. Run
 * from `server.ts` on every startup (same placement as
 * `seedManualRecurringPlates`) and kept idempotent — a username that
 * already exists (e.g. created by hand before this deploy, or after a
 * redeploy re-runs this) is left completely untouched, including its
 * password, so this never clobbers a password someone already changed.
 */
const NEW_USERS: { username: string; name: string; role: UserRole; password: string }[] = [
  { username: 'alex.correa', name: 'Alex C. Correa', role: 'admin', password: 'Tr8@kVmZ' },
  { username: 'humberto.bertoi', name: 'Humberto Bertoi', role: 'operator', password: 'Qp3#xLdW' },
  { username: 'carlos.rodrigues', name: 'Carlos Rodrigues', role: 'operator', password: 'Jf6!mRtY' },
  { username: 'mariana.vannucci', name: 'Mariana Vannucci', role: 'operator', password: 'Nx2$wKpL' },
  { username: 'igor.lopes', name: 'Igor Lopes', role: 'operator', password: 'Zv9%bQsH' },
  { username: 'eduardo.salvian', name: 'Eduardo Salvian', role: 'operator', password: 'Rk4&tMvD' },
  { username: 'cassio.valerio', name: 'Cassio Alves Valério', role: 'operator', password: 'Wc7*pNfX' },
];

export function seedNewUsers20261215(db: Db): void {
  const now = new Date();
  for (const { username, name, role, password } of NEW_USERS) {
    const existing = db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.username, username)).get();
    if (existing) continue;

    db.insert(adminUsers)
      .values({
        username,
        name,
        role,
        passwordHash: bcrypt.hashSync(password, BCRYPT_ROUNDS),
        mustChangePassword: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
}
