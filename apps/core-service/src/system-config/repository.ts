import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { systemConfig } from '../db/schema.js';

const SIREN_IN_KEY = 'siren_in_enabled';
const SIREN_OUT_KEY = 'siren_out_enabled';

export interface SirenConfig {
  sirenInEnabled: boolean;
  sirenOutEnabled: boolean;
}

/**
 * Generic runtime config (see `db/schema.ts`'s `systemConfig` doc comment),
 * narrowed here to the two siren on/off flags this system has today. A
 * missing row defaults to `false` (disabled) — a deliberate
 * production-behavior change confirmed with the user, not an oversight.
 * See docs/plans/2026-12-01-siren-enable-config-plan.md and master plan
 * §11.
 */
export interface SystemConfigRepository {
  getSirenConfig(): SirenConfig;
  updateSirenConfig(patch: Partial<SirenConfig>): SirenConfig;
}

function readBoolean(db: Db, key: string): boolean {
  const row = db.select().from(systemConfig).where(eq(systemConfig.key, key)).get();
  return row?.value === 'true';
}

function writeBoolean(db: Db, key: string, value: boolean): void {
  db.insert(systemConfig)
    .values({ key, value: String(value), updatedAt: new Date() })
    .onConflictDoUpdate({ target: systemConfig.key, set: { value: String(value), updatedAt: new Date() } })
    .run();
}

export function createSystemConfigRepository(db: Db): SystemConfigRepository {
  function getSirenConfig(): SirenConfig {
    return {
      sirenInEnabled: readBoolean(db, SIREN_IN_KEY),
      sirenOutEnabled: readBoolean(db, SIREN_OUT_KEY),
    };
  }

  return {
    getSirenConfig,

    updateSirenConfig(patch) {
      if (patch.sirenInEnabled !== undefined) writeBoolean(db, SIREN_IN_KEY, patch.sirenInEnabled);
      if (patch.sirenOutEnabled !== undefined) writeBoolean(db, SIREN_OUT_KEY, patch.sirenOutEnabled);
      return getSirenConfig();
    },
  };
}
