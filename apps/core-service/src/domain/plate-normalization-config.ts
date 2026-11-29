import { parseBoolean } from '../config/env.js';

export interface PlateNormalizationConfig {
  /**
   * Master switch for the entire module. When `false`, `normalizePlateReading`
   * is a complete no-op — returns the read plate unchanged, never queries
   * the recurring-plates table, never logs — exactly as if the module
   * were never wired into the camera flow. Enabled by default; set to
   * `false` to fall back to the pre-normalization behavior instantly
   * (e.g. the 70%-confidence gate alone deciding readability again)
   * without a code change, if the module ever needs to be pulled from
   * production. Separate from `confusionTableFallbackEnabled` below, which
   * only turns off that one, more speculative fallback stage while
   * leaving the rest of the module running.
   */
  enabled: boolean;
  /**
   * Last-resort fallback in `normalizePlateReading`: when the format
   * check, the direct recurring-plates table match, and the format-based
   * OCR-confusion fallback all fail to resolve a read, this applies the
   * OCR confusion-pair swap to every low-confidence character that has
   * exactly one predicted alternative, then looks up the resulting plate
   * against the recurring-plates table by the same single-character-
   * difference rule as the direct table match. Enabled by default; set to
   * `false` to turn it off if it ever proves too aggressive.
   */
  confusionTableFallbackEnabled: boolean;
}

export function loadPlateNormalizationConfig(env: NodeJS.ProcessEnv = process.env): PlateNormalizationConfig {
  return {
    enabled: parseBoolean('PLATE_NORMALIZATION_ENABLED', env.PLATE_NORMALIZATION_ENABLED, true),
    confusionTableFallbackEnabled: parseBoolean(
      'PLATE_CONFUSION_TABLE_FALLBACK_ENABLED',
      env.PLATE_CONFUSION_TABLE_FALLBACK_ENABLED,
      true,
    ),
  };
}
