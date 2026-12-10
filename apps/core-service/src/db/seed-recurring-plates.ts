import { eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { plates } from './schema.js';

/**
 * Recurring plates added by hand, outside the one-time bulk import
 * (scripts/plates-import-20261128.sql, origin 'planilha_recorrente') —
 * confirmed real plates the normalization module
 * (domain/plate-normalization.ts) needs in the `plates` table to correct a
 * specific known misread, but that weren't present in either spreadsheet
 * behind that import. Run from `server.ts` on every startup (not wired
 * into the drizzle migrations in `drizzle/`, since those also run inside
 * every test's own temp DB via `createDb()` — this is production data, not
 * schema) and kept idempotent so a redeploy or restart never duplicates or
 * errors on a row already there. Append new entries here for future
 * one-offs; nothing already added is ever removed by this function.
 */
const MANUAL_RECURRING_PLATES: { plateNumber: string; origin: string }[] = [
  // Confirmed real plate, misread by the camera/ANPR as RL13H28 (ticket
  // #965, master plan §11) and again as RLI3H2A/RLI3H2AA (2026-12-04
  // session) — not present in the 2026-11-28 import's source spreadsheets.
  { plateNumber: 'RLI3H28', origin: 'manual_fix' },
];

export function seedManualRecurringPlates(db: Db): void {
  const now = new Date();
  for (const { plateNumber, origin } of MANUAL_RECURRING_PLATES) {
    const existing = db.select({ plateNumber: plates.plateNumber }).from(plates).where(eq(plates.plateNumber, plateNumber)).get();
    if (existing) continue;

    db.insert(plates).values({ plateNumber, origin, createdAt: now, updatedAt: now }).run();
  }
}
