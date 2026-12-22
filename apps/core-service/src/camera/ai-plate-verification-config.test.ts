import { describe, it, expect } from 'vitest';
import { loadAiPlateVerificationConfig } from './ai-plate-verification-config.js';

describe('loadAiPlateVerificationConfig', () => {
  it('falls back to 0 when CONFIABILITY_CHARACTER_TO_ACTIVATE_AI is unset', () => {
    expect(loadAiPlateVerificationConfig({})).toEqual({ characterConfidenceThreshold: 0 });
  });

  it('falls back to 0 when the value is not a number', () => {
    expect(
      loadAiPlateVerificationConfig({ CONFIABILITY_CHARACTER_TO_ACTIVATE_AI: 'not-a-number' }),
    ).toEqual({ characterConfidenceThreshold: 0 });
  });

  it('reads the configured threshold', () => {
    expect(loadAiPlateVerificationConfig({ CONFIABILITY_CHARACTER_TO_ACTIVATE_AI: '95' })).toEqual({
      characterConfidenceThreshold: 95,
    });
  });
});
