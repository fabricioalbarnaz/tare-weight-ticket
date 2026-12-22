import { describe, it, expect, vi } from 'vitest';
import { verifyPlateWithAi, type AiImageClient, type AiPlateVerificationLogger } from './ai-plate-verification.js';

function createLogger(): AiPlateVerificationLogger & { logs: { level: 'info' | 'warn'; obj: unknown; msg?: string }[] } {
  const logs: { level: 'info' | 'warn'; obj: unknown; msg?: string }[] = [];
  return {
    logs,
    info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
    warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
  };
}

function createClaudeService(response: string | Error): AiImageClient {
  return {
    sendMessage: vi.fn().mockImplementation(() => {
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    }),
  };
}

const IMAGE = Buffer.from('fake-jpeg-bytes');

describe('verifyPlateWithAi', () => {
  it('does not call Claude when every character is at or above the threshold', async () => {
    const claudeService = createClaudeService('ABC1234');
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'ABC1234', charConfidence: [99, 99, 99, 99, 99, 99, 99] },
      IMAGE,
      logger,
    );

    expect(result).toEqual({ plate: 'ABC1234', corrected: false, attempted: false, aiResponse: null });
    expect(claudeService.sendMessage).not.toHaveBeenCalled();
  });

  it('calls Claude with the image and effort medium, and replaces only the low-confidence character it read differently', async () => {
    const claudeService = createClaudeService('IBL8C98');
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      logger,
    );

    expect(result).toEqual({ plate: 'IBL8C98', corrected: true, attempted: true, aiResponse: 'IBL8C98' });
    expect(claudeService.sendMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        effort: 'medium',
        image: { mediaType: 'image/jpeg', data: IMAGE.toString('base64') },
      }),
    );
  });

  it('does not change the low-confidence character when Claude agrees with the camera', async () => {
    const claudeService = createClaudeService('IBC8C98');

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      createLogger(),
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: true, aiResponse: 'IBC8C98' });
  });

  it('never touches a high-confidence character even if Claude reads it differently', async () => {
    // Index 0 ('I') is high confidence; Claude disagreeing there must be ignored.
    const claudeService = createClaudeService('XBL8C98');

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      createLogger(),
    );

    expect(result.plate).toBe('IBL8C98');
    expect(result.corrected).toBe(true);
  });

  it('ignores a response that is not a recognized plate format', async () => {
    const claudeService = createClaudeService('???????');
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      logger,
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: true, aiResponse: '???????' });
    expect(logger.logs.some((l) => l.level === 'warn')).toBe(true);
  });

  it('ignores a response with a different length than the camera read', async () => {
    const claudeService = createClaudeService('IBL8C9');

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      createLogger(),
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: true, aiResponse: 'IBL8C9' });
  });

  it('logs and continues without correction when the Claude API call fails', async () => {
    const claudeService = createClaudeService(new Error('network error'));
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      logger,
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: false, aiResponse: null });
    expect(logger.logs.some((l) => l.level === 'warn')).toBe(true);
  });

  it('skips without calling Claude when no Claude service is configured', async () => {
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      null,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      IMAGE,
      logger,
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: false, aiResponse: null });
    expect(logger.logs.some((l) => l.level === 'warn')).toBe(true);
  });

  it('skips without calling Claude when there is no license-plate image', async () => {
    const claudeService = createClaudeService('IBL8C98');
    const logger = createLogger();

    const result = await verifyPlateWithAi(
      claudeService,
      95,
      { plate: 'IBC8C98', charConfidence: [99, 99, 60, 99, 99, 99, 99] },
      undefined,
      logger,
    );

    expect(result).toEqual({ plate: 'IBC8C98', corrected: false, attempted: false, aiResponse: null });
    expect(claudeService.sendMessage).not.toHaveBeenCalled();
  });
});
