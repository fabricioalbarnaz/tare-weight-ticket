export interface AiPlateVerificationConfig {
  /**
   * Per-character confidence (0–100) below which `ai-plate-verification.ts`
   * sends the license-plate image to Claude. Always read from
   * `CONFIABILITY_CHARACTER_TO_ACTIVATE_AI`, with no business-meaningful
   * default — an unset or non-numeric value falls back to `0` only so the
   * app doesn't crash, which in practice means the check never triggers
   * until this is explicitly configured (no confidence value is negative).
   */
  characterConfidenceThreshold: number;
}

export function loadAiPlateVerificationConfig(env: NodeJS.ProcessEnv = process.env): AiPlateVerificationConfig {
  const raw = env.CONFIABILITY_CHARACTER_TO_ACTIVATE_AI;
  const parsed = raw === undefined ? NaN : Number(raw);
  return { characterConfidenceThreshold: Number.isFinite(parsed) ? parsed : 0 };
}
