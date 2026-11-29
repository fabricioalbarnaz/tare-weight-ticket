import { describe, expect, it } from 'vitest';
import { loadPlateNormalizationConfig } from './plate-normalization-config.js';

describe('loadPlateNormalizationConfig', () => {
  it('enables the module and the confusion-table fallback by default', () => {
    expect(loadPlateNormalizationConfig({})).toEqual({ enabled: true, confusionTableFallbackEnabled: true });
  });

  it('reads both values from the env independently', () => {
    expect(loadPlateNormalizationConfig({ PLATE_NORMALIZATION_ENABLED: 'false' })).toEqual({
      enabled: false,
      confusionTableFallbackEnabled: true,
    });
    expect(loadPlateNormalizationConfig({ PLATE_CONFUSION_TABLE_FALLBACK_ENABLED: 'false' })).toEqual({
      enabled: true,
      confusionTableFallbackEnabled: false,
    });
  });

  it('throws when an env value is not "true" or "false"', () => {
    expect(() => loadPlateNormalizationConfig({ PLATE_NORMALIZATION_ENABLED: 'nope' })).toThrow(
      /PLATE_NORMALIZATION_ENABLED/,
    );
    expect(() => loadPlateNormalizationConfig({ PLATE_CONFUSION_TABLE_FALLBACK_ENABLED: 'nope' })).toThrow(
      /PLATE_CONFUSION_TABLE_FALLBACK_ENABLED/,
    );
  });
});
